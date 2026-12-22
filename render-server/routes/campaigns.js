const express = require('express');
const { google } = require('googleapis');
const { getOAuthClient } = require('../lib/gmail');
const { supabase, fetchAll } = require('../lib/supabase');
const { requireAuth } = require('../lib/auth');
const { getUTCFromTimezone, resolveTimezoneOffset } = require('../lib/timezone');
const { fillTags } = require('../../mailer');

const DEFAULT_TIMEZONE = 'Asia/Kolkata';
const INSERT_BATCH = 100;
const UPDATE_BATCH = 10;
const MAX_MAILER_CHARS = 150000;

// These routes serve regular campaigns at /api/campaigns and HTML mailers at
// /api/html-campaigns, where requireHtmlDb has already set req.db and req.isHtmlMailer.
const router = express.Router();
router.use(requireAuth);
router.use((req, res, next) => {
  req.db ||= supabase;
  next();
});

/** The editor wraps tags in spans for display; keep only the tag. */
function stripTagSpans(html) {
  return html
    .replace(/<span[^>]*class=["']email-var["'][^>]*>(.*?)<\/span>/gi, '$1')
    .replace(/<span[^>]*>\s*(\{\{[^{}]*\}\})\s*<\/span>/gi, '$1');
}

/** Regular emails may be typed as plain text with [label](link) markup. */
function normalizeBody(body) {
  if (!body) return '';
  if (/<\/?[a-z][\s\S]*>/i.test(body)) return body.replace(/\r\n/g, '\n');
  return body
    .replace(/\n/g, '<br/>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank">$1</a>');
}

/** Functions that fill a template for one CSV row. HTML mailers are sent exactly as designed. */
function createFillers(headers, isHtmlMailer) {
  const fillText = (template, row) => fillTags(stripTagSpans(template || ''), headers, row);
  const fillBody = isHtmlMailer
    ? (template, row) => fillTags(template, headers, row, { html: true })
    : (template, row) => normalizeBody(fillText(template, row));
  return { fillText, fillBody };
}

function mailerTooLong(bodyTemplate, followups) {
  const bodies = [bodyTemplate, ...(Array.isArray(followups) ? followups.map(step => step.bodyTemplate) : [])];
  return bodies.some(body => (body || '').length > MAX_MAILER_CHARS);
}

/**
 * Queue the emails of an HTML mailer in batches, because their bodies are too large for one insert.
 * They stay paused until every batch is in, so a failure halfway never sends part of a campaign.
 */
async function queueInBatches(db, campaignId, emails) {
  try {
    for (let i = 0; i < emails.length; i += INSERT_BATCH) {
      const batch = emails.slice(i, i + INSERT_BATCH).map(email => ({ ...email, status: 'paused' }));
      const { error } = await db.from('emails').insert(batch);
      if (error) throw error;
    }
    const { error } = await db.from('emails').update({ status: 'pending' }).eq('campaign_id', campaignId).eq('status', 'paused');
    if (error) throw error;
  } catch (err) {
    await db.from('emails').delete().eq('campaign_id', campaignId);
    await db.from('campaigns').delete().eq('id', campaignId);
    throw err;
  }
}

// ── POST /api/campaigns/create ──
router.post('/create', async (req, res) => {
  try {
    // 1. Authenticate user via Stroke JWT cookie
    const user = req.user;

    const { action, subjectTemplate, bodyTemplate, ccTemplate, csvData, headers, scheduledAt, followupDelayHours, followups, timezoneMode, timezoneColumn, timezoneMappings, layout } = req.body;

    // 2. Validate input
    if (!csvData || !Array.isArray(csvData) || csvData.length === 0) {
      return res.status(400).json({ error: 'No CSV data provided' });
    }
    if (req.isHtmlMailer && mailerTooLong(bodyTemplate, followups)) {
      return res.status(400).json({ error: 'This mailer has too much HTML. Gmail cuts emails off after about 100 KB.' });
    }

    // 2.a Validate scheduled time is not in the past
    if (scheduledAt) {
      if (timezoneMode === 'recipient') {
        const dateMatch = scheduledAt.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (dateMatch) {
          const y = Number(dateMatch[1]);
          const m = Number(dateMatch[2]) - 1;
          const d = Number(dateMatch[3]);
          
          const nowServer = new Date();
          const todayServer = new Date(nowServer.getFullYear(), nowServer.getMonth(), nowServer.getDate());
          const scheduledDay = new Date(y, m, d);
          
          if (scheduledDay < todayServer) {
            return res.status(400).json({ error: 'Scheduled date cannot be in the past. Please pick today or a future date.' });
          }
        }
      } else {
        const schedDate = new Date(scheduledAt);
        const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000);
        if (schedDate < twoMinAgo) {
          return res.status(400).json({ error: 'Scheduled time is in the past. Please pick a future date/time.' });
        }
      }
    }

    // 2.b Validate total 7-day duration rule
    const maxFollowupDayOffset = Array.isArray(followups) && followups.length > 0
      ? Math.max(...followups.map(step => Number(step.dayOffset || 0)))
      : 0;

    const startMs = scheduledAt ? new Date(scheduledAt).getTime() : Date.now();
    const endMs = startMs + (maxFollowupDayOffset * 24 * 60 * 60 * 1000);
    const maxAllowedEndMs = Date.now() + (7 * 24 * 60 * 60 * 1000);

    if (endMs > maxAllowedEndMs) {
      return res.status(400).json({ error: 'Campaign total timeframe (schedule delay + max follow-up day offset) cannot exceed 7 days from today.' });
    }

    const emailHeaderIdx = headers.findIndex(h => h.toLowerCase().includes('email'));
    if (emailHeaderIdx === -1) return res.status(400).json({ error: 'No Email column found' });
    if (action === 'threadedFollowup') {
      const hasThreadCol = headers.some(h => String(h).toLowerCase().includes('threadid'));
      if (!hasThreadCol) return res.status(400).json({ error: "Follow-up CSV must include 'threadId' column from send log." });
    }

    // 3. Create Campaign Record
    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .insert([{
        user_id: user.id,
        action,
        subject_template: subjectTemplate,
        body_template: bodyTemplate,
        cc_template: ccTemplate || null,
        csv_data: csvData,
        headers,
        scheduled_at: scheduledAt || new Date().toISOString(),
        followup_delay_hours: followupDelayHours || null,
        followup_config: (Array.isArray(followups) && followups.length > 0) ? followups : null,
        status: 'pending', // we will mark it done once processed
        ...(req.isHtmlMailer && { layout: layout || null })
      }])
      .select()
      .single();

    if (campErr) throw campErr;

    const { fillText, fillBody } = createFillers(headers, req.isHtmlMailer);

    // 4. Create Individual Email Records (Batched insert)
    const emailsToInsert = [];
    const seenEmails = new Set(); // Deduplicate: prevent same address from being queued twice
    const threadIdx = headers.findIndex(h => String(h).toLowerCase().includes('threadid'));
    const rfcIdx = headers.findIndex(h => String(h).toLowerCase().includes('rfcmessageid'));
    const now = new Date();

    const locationColIdx = (timezoneMode === 'recipient' && timezoneColumn) ? headers.indexOf(timezoneColumn) : -1;

    for (const row of csvData) {
      const toEmail = (row[emailHeaderIdx] || '').trim().toLowerCase();
      if (!toEmail) continue;
      if (seenEmails.has(toEmail)) continue; // Skip duplicate addresses within same campaign
      seenEmails.add(toEmail);

      const resolvedCc = ccTemplate ? fillText(ccTemplate, row).trim() : '';

      // Extract raw location and resolve recipient timezone
      const rawLocation = locationColIdx !== -1 ? (row[locationColIdx] || '').trim() : '';
      let recipientTz = DEFAULT_TIMEZONE; // Fallback standard IST route
      if (timezoneMode === 'recipient' && rawLocation) {
        if (timezoneMappings && timezoneMappings[rawLocation] && timezoneMappings[rawLocation] !== 'Google Maps API Resolution') {
          recipientTz = timezoneMappings[rawLocation];
        } else {
          recipientTz = rawLocation;
        }
      }

      // Threaded follow-up mode: create multiple follow-ups with custom templates.
      if (action === 'threadedFollowup') {
        let threadId = threadIdx !== -1 ? (row[threadIdx] || '').trim() : '';
        let rfcMessageId = rfcIdx !== -1 ? (row[rfcIdx] || '').trim() : '';
        
        // Defensively strip quotes if any remain
        threadId = threadId.replace(/^["']|["']$/g, '');
        rfcMessageId = rfcMessageId.replace(/^["']|["']$/g, '');
        
        // If user accidentally pasted a full Gmail URL, extract just the ID
        if (threadId.includes('mail.google.com') || threadId.includes('/')) {
          threadId = threadId.split('/').pop().split('?')[0].split('#').pop().trim();
        }

        if (!threadId) continue;

        const followupSteps = Array.isArray(followups) && followups.length ? followups : [{
          dayOffset: 0,
          time: null,
          subjectTemplate: subjectTemplate || 'Follow up',
          bodyTemplate: bodyTemplate || ''
        }];

        for (let stepIdx = 0; stepIdx < followupSteps.length; stepIdx++) {
          const step = followupSteps[stepIdx] || {};
          const stepBodyTemplate = step.bodyTemplate || bodyTemplate || '';
          const resolvedSubject = fillText(subjectTemplate || 'Follow up', row);
          const resolvedBody = fillBody(stepBodyTemplate, row);

          let sendAt;
          if (step.isImplicit) {
            // Initial email in recipient local timezone
            if (timezoneMode === 'recipient' && scheduledAt) {
              const match = scheduledAt.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
              if (match) {
                const y = Number(match[1]);
                const m = Number(match[2]) - 1;
                const d = Number(match[3]);
                const hh = Number(match[4]);
                const mm = Number(match[5]);
                
                const wallClockUTC = new Date(Date.UTC(y, m, d, hh, mm, 0, 0));
                const offsetMinutes = await resolveTimezoneOffset(recipientTz, wallClockUTC);

                sendAt = new Date(wallClockUTC.getTime() - offsetMinutes * 60000);
                
                if (sendAt <= now) {
                  sendAt = new Date(now.getTime() + 60 * 1000);
                }
              } else {
                sendAt = new Date(scheduledAt);
              }
            } else {
              sendAt = scheduledAt ? new Date(scheduledAt) : new Date();
            }
          } else {
            // Follow-up step calculated dynamically in recipient local timezone
            sendAt = await getUTCFromTimezone(step.dayOffset, step.time, recipientTz);
          }

          emailsToInsert.push({
            campaign_id: campaign.id,
            user_id: user.id,
            to_email: toEmail,
            cc_email: resolvedCc || null,
            subject: resolvedSubject,
            body: resolvedBody,
            thread_id: threadId,
            rfc_message_id: rfcMessageId,
            scheduled_at: sendAt.toISOString(),
            status: 'pending',
            is_followup: true,
            followup_data: { timezone: recipientTz, steps: [] }
          });
        }
        continue;
      }

      // Bulk send mode: one immediate/scheduled email per row.
      const resolvedSubject = fillText(subjectTemplate, row);
      const resolvedBody = fillBody(bodyTemplate, row);

      // Pre-resolve follow-up templates per row if followups are configured
      let followupData = null;
      if (Array.isArray(followups) && followups.length > 0) {
        followupData = followups.map(step => ({
          dayOffset: Number(step.dayOffset || 0),
          time: step.time || '10:00',
          timezone: recipientTz, // Store resolved timezone on each step
          body: fillBody(step.bodyTemplate || bodyTemplate || '', row)
        }));
      }

      let sendAt;
      if (timezoneMode === 'recipient' && scheduledAt) {
        const match = scheduledAt.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
        if (match) {
          const y = Number(match[1]);
          const m = Number(match[2]) - 1;
          const d = Number(match[3]);
          const hh = Number(match[4]);
          const mm = Number(match[5]);
          
          const wallClockUTC = new Date(Date.UTC(y, m, d, hh, mm, 0, 0));
          const offsetMinutes = await resolveTimezoneOffset(recipientTz, wallClockUTC);

          sendAt = new Date(wallClockUTC.getTime() - offsetMinutes * 60000);
          
          if (sendAt <= now) {
            sendAt = new Date(now.getTime() + 60 * 1000);
          }
        } else {
          sendAt = new Date(scheduledAt);
        }
      } else {
        sendAt = new Date(campaign.scheduled_at);
      }

      // Safe metadata wrapper to hold resolved timezone and steps array in existing JSON column
      const finalFollowupData = {
        timezone: recipientTz,
        steps: followupData || []
      };

      emailsToInsert.push({
        campaign_id: campaign.id,
        user_id: user.id,
        to_email: toEmail,
        cc_email: resolvedCc || null,
        subject: resolvedSubject,
        body: resolvedBody,
        scheduled_at: sendAt.toISOString(),
        status: 'pending',
        is_followup: false,
        followup_data: finalFollowupData
      });
    }

    if (req.isHtmlMailer) {
      await queueInBatches(req.db, campaign.id, emailsToInsert);
    } else {
      const { error: emailsErr } = await req.db
        .from('emails')
        .insert(emailsToInsert);

      if (emailsErr) throw emailsErr;
    }

    res.status(200).json({ success: true, campaignId: campaign.id, count: emailsToInsert.length });

  } catch (err) {
    console.error('Create campaign error:', err);
    res.status(500).json({ error: 'Failed to schedule campaign' });
  }
});

// ── GET /api/campaigns/list ──
router.get('/list', async (req, res) => {
  try {
    const user = req.user;

    // Fetch campaigns
    const { data: campaigns, error } = await req.db
      .from('campaigns')
      .select(req.isHtmlMailer
        ? 'id, action, scheduled_at, status, created_at, subject_template'
        : 'id, action, scheduled_at, status, created_at, followup_delay_hours, subject_template, body_template, followup_config')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false });

    if (error) throw error;
    if (!campaigns || campaigns.length === 0) {
      return res.status(200).json([]);
    }

    // Fetch email stats for these campaigns
    const statsQuery = () => req.db
      .from('emails')
      .select('campaign_id, status')
      .in('campaign_id', campaigns.map(c => c.id));
    let emails;
    if (req.isHtmlMailer) {
      emails = await fetchAll(statsQuery);
    } else {
      const { data, error: emailsErr } = await statsQuery();
      if (emailsErr) throw emailsErr;
      emails = data;
    }

    // Attach stats to campaigns
    const enriched = campaigns.map(c => {
      const campEmails = (emails || []).filter(e => e.campaign_id === c.id);
      return {
        ...c,
        total_emails: campEmails.length,
        sent: campEmails.filter(e => e.status === 'sent').length,
        pending: campEmails.filter(e => e.status === 'pending' || e.status === 'processing').length,
        paused: campEmails.filter(e => e.status === 'paused').length,
        failed: campEmails.filter(e => e.status === 'failed').length,
        skipped: campEmails.filter(e => e.status === 'skipped_replied').length,
        cancelled: campEmails.filter(e => e.status === 'cancelled').length
      };
    });

    res.status(200).json(enriched);

  } catch (err) {
    console.error('List campaigns error:', err);
    res.status(500).json({ error: 'Failed to fetch campaigns' });
  }
});

// ── POST /api/campaigns/update ──
router.post('/update', async (req, res) => {
  try {
    const user = req.user;

    const { campaignId, subjectTemplate, bodyTemplate, ccTemplate, layout } = req.body;
    if (!campaignId) return res.status(400).json({ error: 'Missing campaignId' });
    if (req.isHtmlMailer && mailerTooLong(bodyTemplate, req.body.followups)) {
      return res.status(400).json({ error: 'This mailer has too much HTML. Gmail cuts emails off after about 100 KB.' });
    }

    // 1. Fetch Campaign to verify ownership and get csv_data
    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .eq('user_id', user.id)
      .single();

    if (campErr || !campaign) {
      return res.status(404).json({ error: 'Campaign not found or unauthorized' });
    }

    if (!campaign.csv_data || !campaign.headers) {
      return res.status(400).json({ error: 'Cannot edit this campaign. The original data might have been cleaned up.' });
    }

    // 2. Fetch all emails for this campaign to get parent sent_at dates
    const allEmails = await fetchAll(() => req.db
      .from('emails')
      .select('id, to_email, is_followup, scheduled_at, status, sent_at, followup_data')
      .eq('campaign_id', campaignId));

    const { fillText, fillBody } = createFillers(campaign.headers, req.isHtmlMailer);
    const emailHeaderIdx = campaign.headers.findIndex(h => h.toLowerCase().includes('email'));
    const followupsArr = req.body.followups || [];

    // Group all emails by to_email to safely remap already-spawned follow-ups
    const emailsByUser = {};
    for (const email of allEmails) {
       if (!emailsByUser[email.to_email]) emailsByUser[email.to_email] = { main: null, fup: [] };
       if (!email.is_followup) {
           emailsByUser[email.to_email].main = email;
       } else if (email.status === 'pending') {
           emailsByUser[email.to_email].fup.push(email);
       }
    }

    // 3. Prepare updates for pending main emails
    const emailUpdates = [];
    for (const to_email of Object.keys(emailsByUser)) {
      const row = campaign.csv_data.find(r => (r[emailHeaderIdx] || '').trim().toLowerCase() === to_email);
      if (!row) continue;

      const group = emailsByUser[to_email];

      // Update the main email (if it is still pending)
      if (group.main && group.main.status === 'pending') {
         const resolvedSubject = fillText(subjectTemplate, row);
         const resolvedBody = fillBody(bodyTemplate, row);
         const resolvedCc = ccTemplate ? fillText(ccTemplate, row).trim() : '';
         
         let newFollowupData = null;
         if (followupsArr.length > 0) {
            const recipientTz = group.main.followup_data?.timezone || DEFAULT_TIMEZONE;

            newFollowupData = {
               timezone: recipientTz,
               steps: followupsArr.map(step => ({
                 dayOffset: Number(step.dayOffset || 0),
                 time: step.time || '10:00',
                 timezone: recipientTz,
                 body: fillBody(step.bodyTemplate || '', row)
               }))
            };
         }
         
         emailUpdates.push({
            id: group.main.id,
            subject: resolvedSubject,
            body: resolvedBody,
            cc_email: resolvedCc || null,
            followup_data: newFollowupData
         });
      }

      // Update already-spawned follow-up emails (if they are pending)
      if (group.fup.length > 0 && followupsArr.length > 0) {
         // Sort pending followups functionally by their scheduled time
         group.fup.sort((a,b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
         
         // The number of pending followups corresponds strictly to the last N items in the config array
         const numPending = group.fup.length;
         const templatesToApply = followupsArr.slice(-numPending); 
         
         for (let i = 0; i < group.fup.length; i++) {
            const fuEmail = group.fup[i];
            const tpl = templatesToApply[i] || followupsArr[0]; // fallback
            
            const resolvedBody = fillBody(tpl.bodyTemplate || bodyTemplate, row);
            const subTpl = tpl.subjectTemplate || subjectTemplate || 'Follow up';
            const resolvedSubject = fillText(subTpl, row);
            const resolvedCc = ccTemplate ? fillText(ccTemplate, row).trim() : '';
            
            // Recalculate scheduled_at using parent's sent_at (if parent was sent) or current time
            let newScheduledAt = fuEmail.scheduled_at;
            if (tpl.dayOffset !== undefined && tpl.time !== undefined) {
               // Follow-up days count from the first email, or from the launch for replies to an older thread
               const baseDate = group.main?.sent_at || campaign.created_at;
               const recipientTz = fuEmail.followup_data?.timezone || group.main?.followup_data?.timezone || DEFAULT_TIMEZONE;
               const sendAt = await getUTCFromTimezone(tpl.dayOffset, tpl.time, recipientTz, baseDate);
               newScheduledAt = sendAt.toISOString();
            }

            emailUpdates.push({
               id: fuEmail.id,
               subject: resolvedSubject,
               body: resolvedBody,
               cc_email: resolvedCc || null,
               scheduled_at: newScheduledAt
            });
         }
      }
    }

    for (let i = 0; i < emailUpdates.length; i += UPDATE_BATCH) {
      const results = await Promise.all(emailUpdates.slice(i, i + UPDATE_BATCH).map(({ id, ...changes }) =>
        req.db.from('emails').update(changes).eq('id', id).eq('status', 'pending')));
      const failed = results.find(result => result.error);
      if (failed) throw failed.error;
    }

    // 4. Update Campaign Record
    const campUpdateObj = {
       subject_template: subjectTemplate,
       body_template: bodyTemplate,
       cc_template: ccTemplate || null
    };
    if (followupsArr.length > 0) campUpdateObj.followup_config = followupsArr;
    if (req.isHtmlMailer) campUpdateObj.layout = layout || null;

    const { error: saveErr } = await req.db.from('campaigns').update(campUpdateObj).eq('id', campaignId);
    if (saveErr) throw saveErr;

    res.status(200).json({ success: true, updatedEmails: emailUpdates.length });

  } catch (err) {
    console.error('Update campaign error:', err);
    res.status(500).json({ error: 'Failed to update campaign' });
  }
});

// ── GET /api/campaigns/diagnostic ──
// Queue health for the signed-in user only.
router.get('/diagnostic', async (req, res) => {
  const user = req.user;

  try {
    const { data: unsent, error } = await req.db
      .from('emails')
      .select('id, campaign_id, to_email, status, is_followup, scheduled_at, error')
      .eq('user_id', user.id)
      .in('status', ['pending', 'processing', 'failed'])
      .order('scheduled_at', { ascending: true })
      .limit(100);
    if (error) throw error;

    res.status(200).json({
      server_time_utc: new Date().toISOString(),
      last_cron_run: global.lastCronRun || null,
      unsent_emails: unsent || []
    });
  } catch (err) {
    console.error('Diagnostic error:', err);
    res.status(500).json({ error: 'Failed to load diagnostics' });
  }
});

// ── POST /api/campaigns/delete ──
router.post('/delete', async (req, res) => {
  try {
    const user = req.user;

    const { campaignId } = req.body;
    if (!campaignId) return res.status(400).json({ error: 'Missing campaignId' });

    // 1. Fetch Campaign to verify ownership
    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .select('id')
      .eq('id', campaignId)
      .eq('user_id', user.id)
      .single();

    if (campErr || !campaign) {
      return res.status(404).json({ error: 'Campaign not found or unauthorized' });
    }

    // 2. Delete all unsent emails for this campaign, paused ones included
    const { error: emailsErr } = await req.db
      .from('emails')
      .delete()
      .eq('campaign_id', campaignId)
      .in('status', ['pending', 'paused']);

    if (emailsErr) throw emailsErr;

    // 3. Mark Campaign Record as cancelled
    await req.db.from('campaigns').update({
       status: 'cancelled'
    }).eq('id', campaignId);

    res.status(200).json({ success: true });

  } catch (err) {
    console.error('Delete campaign error:', err);
    res.status(500).json({ error: 'Failed to cancel campaign' });
  }
});

// ── GET /api/campaigns/export ──
router.get('/export', async (req, res) => {
  try {
    const user = req.user;

    const campaignId = req.query.campaignId;
    if (!campaignId) return res.status(400).json({ error: 'Missing campaignId' });

    // Fetch the campaign to make sure it belongs to the user
    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .select('id, action, csv_data, headers')
      .eq('id', campaignId)
      .eq('user_id', user.id)
      .single();

    if (campErr || !campaign) return res.status(404).json({ error: 'Campaign not found' });

    // Fetch emails for this campaign
    const emails = await fetchAll(() => req.db
      .from('emails')
      .select('to_email, subject, status, scheduled_at, sent_at, thread_id, rfc_message_id, is_followup, error')
      .eq('campaign_id', campaign.id)
      .order('scheduled_at', { ascending: true }));

    // Find headers index
    const headersArr = campaign.headers || [];
    const emailHeaderIdx = headersArr.findIndex(h => h.toLowerCase().includes('email'));
    const locationColIdx = headersArr.findIndex(h => {
      const clean = h.trim().toLowerCase();
      return clean.includes('location') || clean.includes('timezone') || clean.includes('tz') || clean.includes('country') || clean.includes('city');
    });

    const { resolveTimezoneOffset } = require('../lib/timezone');

    // Build CSV
    const keys = ['toEmail', 'subject', 'status', 'scheduledAt', 'sentAt', 'threadId', 'rfcMessageId', 'isFollowup', 'resolvedTimezone', 'error'];
    
    // The original CSV columns follow, so replies sent from this log can use the same tags.
    const quote = cell => `"${String(cell || '').replace(/"/g, '""')}"`;
    const csvRows = [[...keys, ...headersArr.map(quote)].join(',')]; // Header
    const rowByEmail = new Map((campaign.csv_data || []).map(r => [(r[emailHeaderIdx] || '').trim().toLowerCase(), r]));

    for (const email of emails) {
      let resolvedTz = 'Asia/Kolkata (IST standard)';
      const matchingRow = rowByEmail.get(email.to_email.trim().toLowerCase());
      if (matchingRow) {
        if (locationColIdx !== -1) {
          const rawLoc = (matchingRow[locationColIdx] || '').trim();
          if (rawLoc) {
            const offsetMins = await resolveTimezoneOffset(rawLoc);
            const sign = offsetMins >= 0 ? '+' : '-';
            const abs = Math.abs(offsetMins);
            const hh = String(Math.floor(abs / 60)).padStart(2, '0');
            const mm = String(abs % 60).padStart(2, '0');
            resolvedTz = `${rawLoc} (UTC${sign}${hh}:${mm})`;
          }
        }
      }

      const row = [
        email.to_email,
        email.subject,
        email.status,
        email.scheduled_at || '',
        email.sent_at || '',
        email.thread_id || '',
        email.rfc_message_id || '',
        email.is_followup ? 'Yes' : 'No',
        resolvedTz,
        email.error || '',
        ...headersArr.map((_, i) => matchingRow?.[i])
      ];

      csvRows.push(row.map(quote).join(','));
    }

    const csvContent = csvRows.join('\n');
    
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="campaign_${campaignId}_log.csv"`);
    res.status(200).send(csvContent);

  } catch (err) {
    console.error('Export campaign error:', err);
    res.status(500).json({ error: 'Failed to export campaign' });
  }
});

// ── GET /api/campaigns/preview ──
router.get('/preview', async (req, res) => {
  try {
    const user = req.user;

    const campaignId = req.query.campaignId;
    if (!campaignId) return res.status(400).json({ error: 'Missing campaignId' });

    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .select('csv_data, headers')
      .eq('id', campaignId)
      .eq('user_id', user.id)
      .single();

    if (campErr || !campaign) return res.status(404).json({ error: 'Campaign not found' });

    if (!campaign.csv_data || campaign.csv_data.length === 0) {
       return res.status(200).json({ headers: campaign.headers || [], row: [] });
    }

    res.status(200).json({ headers: campaign.headers || [], row: campaign.csv_data[0] || [] });
  } catch (err) {
    console.error('Preview campaign error:', err);
    res.status(500).json({ error: 'Failed to fetch preview data' });
  }
});

// ── GET /api/campaigns/details ── everything needed to reopen a campaign in the editor
router.get('/details', async (req, res) => {
  try {
    const { data: campaign, error } = await req.db
      .from('campaigns')
      .select('*')
      .eq('id', req.query.campaignId)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    res.json(campaign);
  } catch (err) {
    console.error('Campaign details error:', err);
    res.status(500).json({ error: 'Failed to open the campaign' });
  }
});

// ── GET /api/campaigns/emails ──
router.get('/emails', async (req, res) => {
  try {
    const user = req.user;

    const campaignId = req.query.campaignId;
    if (!campaignId) return res.status(400).json({ error: 'Missing campaignId' });

    // Verify campaign belongs to the user
    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .select('id')
      .eq('id', campaignId)
      .eq('user_id', user.id)
      .single();

    if (campErr || !campaign) {
      return res.status(404).json({ error: 'Campaign not found or unauthorized' });
    }

    // Fetch individual emails
    const emails = await fetchAll(() => req.db
      .from('emails')
      .select('id, to_email, subject, status, scheduled_at, sent_at, is_followup, error')
      .eq('campaign_id', campaignId)
      .order('scheduled_at', { ascending: true }));

    res.status(200).json(emails);
  } catch (err) {
    console.error('Fetch campaign emails error:', err);
    res.status(500).json({ error: 'Failed to fetch campaign emails' });
  }
});

// ── POST /api/campaigns/emails/update-status ──
router.post('/emails/update-status', async (req, res) => {
  try {
    const user = req.user;

    const { emailId, status } = req.body;
    if (!emailId || !status) return res.status(400).json({ error: 'Missing emailId or status' });

    const allowedStatuses = ['pending', 'paused', 'cancelled'];
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Must be pending, paused, or cancelled.' });
    }

    // Fetch the email first to get the campaign_id
    const { data: email, error: emailErr } = await req.db
      .from('emails')
      .select('id, campaign_id, status')
      .eq('id', emailId)
      .single();

    if (emailErr || !email) {
      return res.status(404).json({ error: 'Email not found' });
    }

    // Verify campaign belongs to the user
    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .select('id')
      .eq('id', email.campaign_id)
      .eq('user_id', user.id)
      .single();

    if (campErr || !campaign) {
      return res.status(403).json({ error: 'Unauthorized access to this email' });
    }

    // Perform status update
    const { data: updatedEmail, error: updateErr } = await req.db
      .from('emails')
      .update({ status })
      .eq('id', emailId)
      .in('status', ['pending', 'paused'])
      .select()
      .maybeSingle();

    if (updateErr) throw updateErr;
    if (!updatedEmail) {
      return res.status(409).json({ error: 'This email has already been sent, skipped or cancelled.' });
    }

    res.status(200).json({ success: true, email: updatedEmail });
  } catch (err) {
    console.error('Update email status error:', err);
    res.status(500).json({ error: 'Failed to update email status' });
  }
});

// ── POST /api/campaigns/emails/update-content ──
router.post('/emails/update-content', async (req, res) => {
  try {
    const user = req.user;

    const { emailId, subject, body } = req.body;
    if (!emailId || subject === undefined || body === undefined) {
      return res.status(400).json({ error: 'Missing emailId, subject, or body' });
    }

    // Fetch the email first to get the campaign_id
    const { data: email, error: emailErr } = await req.db
      .from('emails')
      .select('id, campaign_id, status')
      .eq('id', emailId)
      .single();

    if (emailErr || !email) {
      return res.status(404).json({ error: 'Email not found' });
    }

    if (email.status !== 'pending' && email.status !== 'paused') {
      return res.status(400).json({ error: 'Cannot edit an email that is already sent or cancelled.' });
    }

    // Verify campaign belongs to the user
    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .select('id')
      .eq('id', email.campaign_id)
      .eq('user_id', user.id)
      .single();

    if (campErr || !campaign) {
      return res.status(403).json({ error: 'Unauthorized access to this email' });
    }

    // Perform content update
    const cleanBody = body && !req.isHtmlMailer ? stripTagSpans(body) : body;
    const { data: updatedEmail, error: updateErr } = await req.db
      .from('emails')
      .update({ subject, body: cleanBody })
      .eq('id', emailId)
      .select()
      .single();

    if (updateErr) throw updateErr;

    res.status(200).json({ success: true, email: updatedEmail });
  } catch (err) {
    console.error('Update email content error:', err);
    res.status(500).json({ error: 'Failed to update email content' });
  }
});

// ── POST /api/campaigns/backup ──
router.post('/backup', async (req, res) => {
  try {
    const tokenPayload = req.user;

    const { campaignId } = req.body;
    if (!campaignId) return res.status(400).json({ error: 'Missing campaignId' });

    // Verify campaign ownership and fetch
    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .eq('user_id', tokenPayload.id)
      .single();

    if (campErr || !campaign) return res.status(404).json({ error: 'Campaign not found' });

    // Fetch associated emails
    const { data: emails, error: emailErr } = await req.db
      .from('emails')
      .select('*')
      .eq('campaign_id', campaignId)
      .order('scheduled_at', { ascending: true });

    if (emailErr) throw emailErr;

    // Fetch user refresh token
    const { data: user, error: userErr } = await supabase
      .from('users')
      .select('refresh_token')
      .eq('id', tokenPayload.id)
      .single();

    if (userErr || !user || !user.refresh_token) {
      return res.status(400).json({ error: 'OAuth credentials not found. Please log in again.' });
    }

    // Connect to Google Sheets API
    const oAuth2Client = getOAuthClient(req);
    oAuth2Client.setCredentials({ refresh_token: user.refresh_token });
    const sheets = google.sheets({ version: 'v4', auth: oAuth2Client });

    // Create Spreadsheet
    const dateStr = new Date(campaign.created_at).toLocaleDateString();
    const spreadsheet = await sheets.spreadsheets.create({
      resource: {
        properties: {
          title: `Stroke Backup: ${campaign.subject_template || 'Campaign'} (${dateStr})`
        }
      }
    });

    const spreadsheetId = spreadsheet.data.spreadsheetId;
    const spreadsheetUrl = spreadsheet.data.spreadsheetUrl;

    // Build data rows
    const headerRow = ['To Email', 'Subject', 'Status', 'Is Followup', 'Scheduled At', 'Sent At', 'Thread ID', 'Error Logs'];
    const emailRows = (emails || []).map(e => [
      e.to_email || '',
      e.subject || '',
      e.status || '',
      e.is_followup ? 'Yes' : 'No',
      e.scheduled_at ? new Date(e.scheduled_at).toLocaleString() : '',
      e.sent_at ? new Date(e.sent_at).toLocaleString() : '',
      e.thread_id || '',
      e.error || ''
    ]);

    const values = [
      ['STROKE CRM CAMPAIGN BACKUP SUMMARY'],
      ['Campaign ID', campaign.id],
      ['Subject Template', campaign.subject_template || 'N/A'],
      ['Created At', new Date(campaign.created_at).toLocaleString()],
      [],
      ['RECIPIENT SEND LOGS'],
      headerRow,
      ...emailRows
    ];

    // Append to sheet
    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: 'Sheet1!A1',
      valueInputOption: 'RAW',
      resource: { values }
    });

    res.status(200).json({ success: true, url: spreadsheetUrl, id: spreadsheetId });

  } catch (err) {
    console.error('Google Sheet backup error:', err);
    res.status(500).json({ error: 'Failed to create Google Sheet backup', details: err.message });
  }
});

// ── POST /api/campaigns/backup-doc ──
router.post('/backup-doc', async (req, res) => {
  try {
    const tokenPayload = req.user;

    const { campaignId } = req.body;
    if (!campaignId) return res.status(400).json({ error: 'Missing campaignId' });

    // Verify campaign ownership and fetch
    const { data: campaign, error: campErr } = await req.db
      .from('campaigns')
      .select('*')
      .eq('id', campaignId)
      .eq('user_id', tokenPayload.id)
      .single();

    if (campErr || !campaign) return res.status(404).json({ error: 'Campaign not found' });

    // Fetch associated emails
    const { data: emails, error: emailErr } = await req.db
      .from('emails')
      .select('*')
      .eq('campaign_id', campaignId)
      .order('scheduled_at', { ascending: true });

    if (emailErr) throw emailErr;

    // Fetch user refresh token
    const { data: user, error: userErr } = await supabase
      .from('users')
      .select('refresh_token')
      .eq('id', tokenPayload.id)
      .single();

    if (userErr || !user || !user.refresh_token) {
      return res.status(400).json({ error: 'OAuth credentials not found. Please log in again.' });
    }

    // Connect to Google Docs API
    const oAuth2Client = getOAuthClient(req);
    oAuth2Client.setCredentials({ refresh_token: user.refresh_token });
    const docs = google.docs({ version: 'v1', auth: oAuth2Client });

    // Create Document
    const dateStr = new Date(campaign.created_at).toLocaleDateString();
    const docTitle = `Stroke Campaign Outline: ${campaign.subject_template || 'Campaign'} (${dateStr})`;
    const document = await docs.documents.create({
      requestBody: {
        title: docTitle
      }
    });

    const documentId = document.data.documentId;
    const docUrl = `https://docs.google.com/document/d/${documentId}/edit`;

    // Construct text outline
    let bodyText = `STROKE CRM CAMPAIGN OUTLINE & HISTORY\n` +
                   `===================================\n` +
                   `Campaign ID: ${campaign.id}\n` +
                   `Subject Template: ${campaign.subject_template || 'N/A'}\n` +
                   `Created At: ${new Date(campaign.created_at).toLocaleString()}\n` +
                   `Status: ${campaign.status}\n\n` +
                   `CAMPAIGN BODY TEMPLATE\n` +
                   `----------------------\n` +
                   `${campaign.body_template || 'N/A'}\n\n`;

    if (campaign.followup_config && Array.isArray(campaign.followup_config) && campaign.followup_config.length > 0) {
      bodyText += `FOLLOW-UP SEQUENCE CONFIGURATION\n` +
                  `-------------------------------\n`;
      campaign.followup_config.forEach((step, idx) => {
        bodyText += `Step ${idx + 1}: Send after ${step.dayOffset || 1} day(s) at ${step.time || '10:00'}\n` +
                    `Body:\n${step.bodyTemplate || ''}\n` +
                    `-------------------------------\n`;
      });
      bodyText += `\n`;
    }

    bodyText += `RECIPIENT SEND LOGS & OUTLINE\n` +
                `-----------------------------\n`;

    if (!emails || emails.length === 0) {
      bodyText += `No emails sent or scheduled for this campaign.\n`;
    } else {
      emails.forEach((e, idx) => {
        bodyText += `[${idx + 1}] Recipient: ${e.to_email}\n` +
                    `    Subject: ${e.subject || 'N/A'}\n` +
                    `    Status: ${e.status || 'pending'}\n` +
                    `    Is Follow-up: ${e.is_followup ? 'Yes' : 'No'}\n` +
                    `    Scheduled At: ${e.scheduled_at ? new Date(e.scheduled_at).toLocaleString() : 'N/A'}\n` +
                    `    Sent At: ${e.sent_at ? new Date(e.sent_at).toLocaleString() : 'N/A'}\n` +
                    `    Thread ID: ${e.thread_id || 'N/A'}\n`;
        if (e.error) {
          bodyText += `    Error Logs: ${e.error}\n`;
        }
        bodyText += `\n`;
      });
    }

    // Insert text into the Google Doc
    await docs.documents.batchUpdate({
      documentId,
      requestBody: {
        requests: [
          {
            insertText: {
              location: { index: 1 },
              text: bodyText
            }
          }
        ]
      }
    });

    res.status(200).json({ success: true, url: docUrl, id: documentId });

  } catch (err) {
    console.error('Google Doc backup error:', err);
    res.status(500).json({ error: 'Failed to create Google Doc backup', details: err.message });
  }
});

module.exports = router;
