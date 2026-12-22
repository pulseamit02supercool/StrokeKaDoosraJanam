const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { db, reset, followup } = require('./fakes');
const { signToken } = require('../lib/auth');

console.error = () => {};
const token = id => signToken({ id, email: 'me@x.com', name: 'Me' });
let server, base;

before(async () => {
  server = require('../server');
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); setImmediate(() => process.exit()); });
beforeEach(() => { reset(); delete process.env.CRON_SECRET; });

const get = (url, headers) => fetch(base + url, { headers });
const post = (url, body, user = 'u1') => fetch(base + url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(user)}` },
  body: JSON.stringify(body)
});

test('bug 1: only pending and paused emails can change status', async () => {
  for (const status of ['sent', 'processing', 'skipped_replied', 'cancelled']) {
    reset({ emails: [followup('e1', { status })] });
    const res = await post('/api/campaigns/emails/update-status', { emailId: 'e1', status: 'pending' });
    assert.strictEqual(res.status, 409, status);
    assert.strictEqual(db.emails[0].status, status);
  }
  reset({ emails: [followup('e1')] });
  assert.strictEqual((await post('/api/campaigns/emails/update-status', { emailId: 'e1', status: 'paused' })).status, 200);
  assert.strictEqual((await post('/api/campaigns/emails/update-status', { emailId: 'e1', status: 'pending' })).status, 200);
  assert.strictEqual(db.emails[0].status, 'pending');
});

test('bug 2: cancelling a campaign removes paused emails and keeps sent ones', async () => {
  reset({ emails: [followup(1), followup(2, { status: 'paused' }), followup(3, { status: 'sent' })] });
  assert.strictEqual((await post('/api/campaigns/delete', { campaignId: 'c1' })).status, 200);
  assert.deepStrictEqual(db.emails.map(e => e.status), ['sent']);
});

test('bug 3: the server refuses to start without JWT_SECRET', () => {
  const env = { ...process.env, JWT_SECRET: '' };
  const run = spawnSync(process.execPath, [path.join(__dirname, '../server.js')], { env, encoding: 'utf8', timeout: 20000 });
  assert.notStrictEqual(run.status, 0);
  assert.match(run.stderr, /JWT_SECRET is not set/);
});

test('bug 4: the queue needs the secret or a login once CRON_SECRET is set', async () => {
  assert.strictEqual((await get('/api/cron/process')).status, 200);
  process.env.CRON_SECRET = 'shh';
  assert.strictEqual((await get('/api/cron/process')).status, 401);
  assert.strictEqual((await get('/api/cron/process', { Authorization: 'Bearer wrong' })).status, 401);
  assert.strictEqual((await get('/api/cron/process', { Authorization: 'Bearer shh' })).status, 200);
  assert.strictEqual((await get('/api/cron/process', { Authorization: `Bearer ${token('u1')}` })).status, 200);
});

test('bug 5: a failed sign-in shows no internal details', async () => {
  const res = await get('/api/auth/callback?code=bad');
  const text = await res.text();
  assert.strictEqual(res.status, 500);
  assert.doesNotMatch(text, /secret internal detail|\.js|stack/);
});

test('every campaign and user route needs a login', async () => {
  for (const url of ['/api/campaigns/list', '/api/campaigns/emails', '/api/campaigns/export', '/api/campaigns/diagnostic', '/api/users/signatures', '/api/users/templates']) {
    assert.strictEqual((await get(url)).status, 401, url);
    assert.strictEqual((await get(url, { Authorization: 'Bearer junk' })).status, 401, url);
  }
  assert.strictEqual((await get('/api/campaigns/list', { Cookie: `stroke_token=${token('u1')}` })).status, 200);
});

test("one user cannot touch another user's campaign", async () => {
  reset({ emails: [followup('e1')] });
  assert.strictEqual((await post('/api/campaigns/delete', { campaignId: 'c1' }, 'u2')).status, 404);
  assert.strictEqual((await post('/api/campaigns/emails/update-status', { emailId: 'e1', status: 'paused' }, 'u2')).status, 403);
  assert.strictEqual(db.emails[0].status, 'pending');
});

test('changing the sender name returns a working session', async () => {
  const res = await post('/api/users/update', { name: 'New Name' });
  assert.strictEqual(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  assert.strictEqual((await get('/api/campaigns/list', { Cookie: cookie })).status, 200);
});

test('only the frontend files are public', async () => {
  for (const url of ['/', '/script.js', '/style.css', '/landing.js', '/config.js']) assert.strictEqual((await get(url)).status, 200, url);
  for (const url of ['/.git/HEAD', '/render-server/server.js', '/package.json']) assert.strictEqual((await get(url)).status, 404, url);
});
