const { supabase } = require('../lib/supabase');
const { refreshAccessToken, sendEmail, checkForReply } = require('../lib/gmail');
const { getUTCFromTimezone } = require('../lib/timezone');

const REPLY_CHECK_RETRY_MINUTES = 15;
const REPLY_CHECK_MAX_ATTEMPTS = 20;

/**
 * Process the email queue.
 * On Render (no 10-second timeout), we can safely process up to 100 emails per batch.
 * HTML mailers have their own database; users are always read from the main one.
 */
async function processEmailQueue({ db = supabase, isHtmlMailer = false } = {}) {
  try {
    // 1. Fetch pending emails whose scheduled time has passed
    // Raised from 15 → 100 since Render has no execution timeout
    const { data: candidates, error } = await db
      .from('emails')
      .select('id')
      .lte('scheduled_at', new Date().toISOString())
      .eq('status', 'pending')
      .order('scheduled_at', { ascending: true })
      .limit(100);

    if (error) throw error;
    if (!candidates || candidates.length === 0) {
      return { processed: 0, message: 'No pending emails' };
    }

    // 2. ATOMIC CLAIM: Mark all candidates as 'processing' in one shot to prevent
    //    overlapping cron invocations from grabbing the same emails.
    const candidateIds = candidates.map(e => e.id);
    const { data: claimedRows, error: claimErr } = await db
      .from('emails')
      .update({ status: 'processing' })
      .in('id', candidateIds)
      .eq('status', 'pending')
      .select('id');

    if (claimErr) throw claimErr;

    const claimedIds = claimedRows ? claimedRows.map(r => r.id) : [];
    if (claimedIds.length === 0) {
      return { processed: 0, message: 'All candidates claimed by another worker' };
    }

    // 3. Re-fetch the full data for emails we successfully claimed.
    // If anything fails between the claim and the send loop, release the claim so the
    // emails return to 'pending' instead of being stranded in 'processing' forever.
    let pendingEmails, users;
    try {
      const { data, error: fetchErr } = await db
        .from('emails')
        .select('*, campaigns(id, followup_delay_hours, action)')
        .in('id', claimedIds);

      if (fetchErr) throw fetchErr;
      pendingEmails = data;

      if (pendingEmails && pendingEmails.length > 0) {
        // 4. Group by user_id to optimize token refreshes
        const userIds = [...new Set(pendingEmails.map(e => e.user_id))];
        const { data: userData, error: userErr } = await supabase
          .from('users')
          .select('id, refresh_token, email, name')
          .in('id', userIds);

        if (userErr) throw userErr;
        users = userData;
      }
    } catch (preLoopErr) {
      console.error('Pre-send query failed, releasing claimed emails back to pending:', preLoopErr.message);
      await db
        .from('emails')
        .update({ status: 'pending' })
        .in('id', claimedIds)
        .eq('status', 'processing');
      throw preLoopErr;
    }

    if (!pendingEmails || pendingEmails.length === 0) {
      return { processed: 0, message: 'All candidates claimed by another worker' };
    }

    // Build a map of user ID -> access token
    const accessTokenMap = {};
    for (const user of users) {
      if (!user.refresh_token) continue;
      try {
        accessTokenMap[user.id] = await refreshAccessToken(user.refresh_token);
      } catch (err) {
        console.error(`Failed to refresh token for user ${user.id}:`, err.message);
      }
    }

    // 5. Process each email sequentially to strictly obey Gmail API rate limits
    let successCount = 0;
    let failCount = 0;
    const repliedThreads = new Set();

    for (const email of pendingEmails) {
      const accessToken = accessTokenMap[email.user_id];
      const user = users.find(u => String(u.id) === String(email.user_id));

      if (!accessToken) {
        await markEmailFailed(db, email.id, 'No valid access token or refresh token expired');
        failCount++;
        continue;
      }

      try {
        // A follow-up is only sent once Gmail has confirmed there is no reply
        if (email.is_followup) {
          if (!email.thread_id) {
            await markEmailFailed(db, email.id, 'Not sent: no Gmail thread to check for a reply');
            failCount++;
            continue;
          }

          const threadKey = `${email.user_id}:${email.thread_id}`;
          let replied = repliedThreads.has(threadKey);
          if (!replied) {
            try {
              replied = await checkForReply(accessToken, email.thread_id, user.email);
            } catch (checkErr) {
              console.error(`Reply check failed for email ${email.id}, holding it:`, checkErr.message);
              if (await holdFollowup(db, email, checkErr)) failCount++;
              continue;
            }
          }

          if (replied) {
            repliedThreads.add(threadKey);
            await stopFollowups(db, email);
            continue;
          }
        }

        // Send the email via Gmail API
        const result = await sendEmail(
          accessToken,
          email.to_email,
          email.subject,
          email.body,
          email.thread_id,
          email.rfc_message_id,
          user.name,
          user.email,
          email.cc_email,
          { isHtmlMailer }
        );

        // Update email record as sent
        const { error: updateErr } = await db.from('emails').update({
          status: 'sent',
          sent_at: new Date().toISOString(),
          error: null,
          thread_id: result.threadId,
          rfc_message_id: result.rfcMessageId || result.id
        }).eq('id', email.id);
        
        if (updateErr) {
          console.error(`Failed to update email ${email.id} after sending:`, updateErr.message);
        }
        successCount++;

        // If this initial email has follow-up data, auto-create follow-up email records
        const hasFollowupData = email.followup_data && (Array.isArray(email.followup_data) || (typeof email.followup_data === 'object' && Array.isArray(email.followup_data.steps)));
        if (!email.is_followup && hasFollowupData) {
          const steps = Array.isArray(email.followup_data) 
            ? email.followup_data 
            : (email.followup_data.steps || []);
          const recipientTz = (typeof email.followup_data === 'object' && email.followup_data.timezone) 
            ? email.followup_data.timezone 
            : 'Asia/Kolkata';

          const followupsToInsert = [];
          for (const step of steps) {
            const stepTz = step.timezone || recipientTz;
            const sendAt = await getUTCFromTimezone(step.dayOffset, step.time, stepTz);

            followupsToInsert.push({
              campaign_id: email.campaign_id,
              user_id: email.user_id,
              to_email: email.to_email,
              cc_email: email.cc_email,
              subject: step.subject || email.subject,
              body: step.body || email.body,
              thread_id: result.threadId,
              rfc_message_id: result.rfcMessageId || result.id,
              scheduled_at: sendAt.toISOString(),
              status: 'pending',
              is_followup: true
            });
          }
          if (followupsToInsert.length > 0) {
            const { error: fuErr } = await db.from('emails').insert(followupsToInsert);
            if (fuErr) {
              console.error(`Failed to create follow-ups for email ${email.id}:`, fuErr.message);
            } else if (isHtmlMailer) {
              // The follow-ups now hold their own copy of these large bodies
              await db.from('emails').update({ followup_data: { timezone: recipientTz, steps: [] } }).eq('id', email.id);
            }
          }
        }

        // Rate-Limit padding: Force 500ms delay between consecutive requests matching ~2 sends/sec
        await new Promise(resolve => setTimeout(resolve, 500));

      } catch (sendErr) {
        console.error(`Failed to send email ${email.id}:`, sendErr.message);
        await markEmailFailed(db, email.id, sendErr.message);
        failCount++;
      }
    }

    // 6. Auto-complete campaigns that have no remaining pending/processing emails
    const processedCampaignIds = [...new Set(pendingEmails.map(e => e.campaign_id))];
    for (const campId of processedCampaignIds) {
      try {
        const { count, error: countErr } = await db
          .from('emails')
          .select('id', { count: 'exact', head: true })
          .eq('campaign_id', campId)
          .in('status', ['pending', 'processing']);

        if (!countErr && count === 0) {
          await db
            .from('campaigns')
            .update({ status: 'completed' })
            .eq('id', campId)
            .eq('status', 'pending');
        }
      } catch (e) {
        console.error(`Failed to check/complete campaign ${campId}:`, e.message);
      }
    }

    return { processed: pendingEmails.length, success: successCount, failed: failCount };
  } catch (err) {
    console.error('Process cron error:', err);
    throw err;
  }
}

async function markEmailFailed(db, id, errorMsg) {
  await db.from('emails').update({ status: 'failed', error: errorMsg }).eq('id', id);
}

/**
 * Put a follow-up back in the queue because its reply check failed.
 * Returns true if it was given up on instead. The attempt count lives in `error`.
 */
async function holdFollowup(db, email, checkErr) {
  const attempt = Number((email.error || '').match(/^Reply check failed \((\d+)\)/)?.[1] || 0) + 1;
  const threadGone = Number(checkErr.code || checkErr.status) === 404;

  if (threadGone || attempt >= REPLY_CHECK_MAX_ATTEMPTS) {
    await markEmailFailed(db, email.id, `Not sent: could not check for a reply (${checkErr.message})`);
    return true;
  }

  await db.from('emails').update({
    status: 'pending',
    scheduled_at: new Date(Date.now() + REPLY_CHECK_RETRY_MINUTES * 60 * 1000).toISOString(),
    error: `Reply check failed (${attempt}): ${checkErr.message}`
  }).eq('id', email.id);
  return false;
}

/** Skip this follow-up and every other one still queued for the same thread. */
async function stopFollowups(db, email) {
  await db.from('emails')
    .update({ status: 'skipped_replied', error: null })
    .eq('id', email.id);

  const { error } = await db.from('emails')
    .update({ status: 'skipped_replied', error: null })
    .eq('user_id', email.user_id)
    .eq('thread_id', email.thread_id)
    .eq('is_followup', true)
    .in('status', ['pending', 'paused']);
  if (error) console.error(`Failed to stop remaining follow-ups for thread ${email.thread_id}:`, error.message);
}

const ORPHAN_GRACE_MS = 15 * 60 * 1000;

/**
 * Requeue emails stranded in 'processing' by a crash.
 * During a deploy the previous instance can still be sending when this one boots, so
 * only rows that were 'processing' at boot and still are after the grace period qualify.
 */
async function recoverOrphanedProcessing(graceMs = ORPHAN_GRACE_MS, db = supabase) {
  const { data: atBoot, error: readErr } = await db
    .from('emails')
    .select('id')
    .eq('status', 'processing');
  if (readErr) throw readErr;
  if (!atBoot || atBoot.length === 0) return { recovered: 0 };

  await new Promise(resolve => setTimeout(resolve, graceMs));

  const { data, error } = await db
    .from('emails')
    .update({ status: 'pending' })
    .in('id', atBoot.map(e => e.id))
    .eq('status', 'processing')
    .select('id');
  if (error) throw error;

  const recovered = data ? data.length : 0;
  if (recovered > 0) console.log(`Recovered ${recovered} emails stuck in 'processing' back to 'pending'`);
  return { recovered };
}

module.exports = { processEmailQueue, recoverOrphanedProcessing };
