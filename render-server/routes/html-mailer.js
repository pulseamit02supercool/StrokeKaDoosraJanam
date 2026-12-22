const express = require('express');
const crypto = require('node:crypto');
const { supabase } = require('../lib/supabase');
const { htmlStore, requireHtmlDb } = require('../lib/htmlDb');
const { pictureHost, detectPicture } = require('../lib/pictures');
const { requireAuth } = require('../lib/auth');
const { refreshAccessToken, sendEmail } = require('../lib/gmail');
const { fillTags } = require('../../mailer');

const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

const router = express.Router();
router.use(requireAuth);

// ── GET /api/html-mailer/setup ── which outside services are connected
router.get('/setup', (req, res) => {
  res.json({ database: htmlStore.db !== null, pictures: pictureHost.isReady() });
});

// ── GET /api/html-mailer/pictures ──
router.get('/pictures', requireHtmlDb, async (req, res) => {
  try {
    const { data, error } = await req.db
      .from('email_assets')
      .select('id, name, url, content_type, size, created_at')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('List pictures error:', err);
    res.status(500).json({ error: 'Failed to load your pictures' });
  }
});

// ── POST /api/html-mailer/pictures?name= ── the request body is the file itself
router.post('/pictures', requireHtmlDb, express.raw({ type: () => true, limit: MAX_PICTURE_BYTES }), async (req, res) => {
  if (!pictureHost.isReady()) {
    return res.status(503).json({ error: 'Picture hosting is not set up yet: add the R2 settings to the server, or use picture links.' });
  }
  const picture = Buffer.isBuffer(req.body) && detectPicture(req.body);
  if (!picture) return res.status(400).json({ error: 'Only GIF, PNG and JPG files can be uploaded.' });

  try {
    const key = `${crypto.randomUUID()}.${picture.extension}`;
    const url = await pictureHost.save(key, req.body, picture.type);
    const { data, error } = await req.db
      .from('email_assets')
      .insert([{
        user_id: req.user.id,
        name: String(req.query.name || key).slice(0, 200),
        key,
        url,
        content_type: picture.type,
        size: req.body.length
      }])
      .select()
      .single();
    if (error) {
      await pictureHost.remove(key).catch(() => {});
      throw error;
    }
    res.json(data);
  } catch (err) {
    console.error('Upload picture error:', err);
    res.status(500).json({ error: 'Failed to upload the picture' });
  }
});

// ── DELETE /api/html-mailer/pictures ──
router.delete('/pictures', requireHtmlDb, async (req, res) => {
  try {
    const { data: picture } = await req.db
      .from('email_assets')
      .select('id, key')
      .eq('id', req.body.id)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (!picture) return res.status(404).json({ error: 'Picture not found' });

    await pictureHost.remove(picture.key);
    const { error } = await req.db.from('email_assets').delete().eq('id', picture.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    console.error('Delete picture error:', err);
    res.status(500).json({ error: 'Failed to delete the picture' });
  }
});

// ── POST /api/html-mailer/test ── send one filled-in copy to the signed-in user
router.post('/test', async (req, res) => {
  const { subjectTemplate, bodyTemplate, headers = [], row = [] } = req.body;
  if (!bodyTemplate) return res.status(400).json({ error: 'The mailer is empty.' });

  try {
    const { data: user, error } = await supabase
      .from('users')
      .select('refresh_token, email, name')
      .eq('id', req.user.id)
      .single();
    if (error || !user?.refresh_token) {
      return res.status(400).json({ error: 'Gmail is not connected. Please sign out and sign in again.' });
    }

    const accessToken = await refreshAccessToken(user.refresh_token);
    const subject = `[Test] ${fillTags(subjectTemplate, headers, row) || '(no subject)'}`;
    const body = fillTags(bodyTemplate, headers, row, { html: true });
    await sendEmail(accessToken, user.email, subject, body, null, null, user.name, user.email, null, { isHtmlMailer: true });
    res.json({ success: true, sentTo: user.email });
  } catch (err) {
    console.error('Test send error:', err);
    res.status(500).json({ error: 'Gmail could not send the test email. Please try again.' });
  }
});

// express.raw rejects an oversized upload before the route runs
router.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Pictures can be up to 5 MB.' });
  next(err);
});

module.exports = router;
