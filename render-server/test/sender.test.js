const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { db, gmail, message, reset, followup } = require('./fakes');
const { checkForReply } = require('../lib/gmail');
const { processEmailQueue, recoverOrphanedProcessing } = require('../cron/process');

console.error = () => {};
const mine = message('me@x.com', {}, ['SENT']);
const statuses = () => db.emails.map(e => e.status);

beforeEach(() => reset());

const REPLIES = {
  'plain reply': message('Bob <b@y.com>'),
  'reply with X-Auto-Response-Suppress': message('b@y.com', { 'X-Auto-Response-Suppress': 'All' }),
  'reply through a Google Group': message('b@y.com', { Precedence: 'list' }),
  'reply marked Auto-Submitted: no': message('b@y.com', { 'Auto-Submitted': 'no' }),
  'reply naming the sender in the display name': message('"me@x.com" <b@y.com>')
};
const NOT_REPLIES = {
  'Exchange out-of-office': message('b@y.com', { 'Auto-Submitted': 'auto-generated' }),
  'Gmail vacation responder': message('b@y.com', { 'Auto-Submitted': 'auto-replied', Precedence: 'bulk' }),
  'automatic reply subject': message('b@y.com', { Subject: 'Automatic reply: Hi' }),
  'bounce': message('Mail Delivery <mailer-daemon@googlemail.com>'),
  'own message from an alias': message('alias@x.com', {}, ['SENT'])
};
for (const [cases, expected] of [[REPLIES, true], [NOT_REPLIES, false]]) {
  for (const [name, msg] of Object.entries(cases)) {
    test(`${name} ${expected ? 'counts' : 'does not count'} as a reply`, async () => {
      gmail.threads.T = [mine, msg];
      assert.strictEqual(await checkForReply('token', 'T', 'me@x.com'), expected);
    });
  }
}

test('a follow-up is sent when nobody replied', async () => {
  reset({ emails: [followup(1)] });
  gmail.threads.T = [mine];
  await processEmailQueue();
  assert.deepStrictEqual(statuses(), ['sent']);
});

test('a reply stops every queued follow-up in that thread only', async () => {
  reset({ emails: [
    followup(1), followup(2),
    followup(3, { scheduled_at: '2999' }),
    followup(4, { scheduled_at: '2999', status: 'paused' }),
    followup(5, { scheduled_at: '2999', thread_id: 'other' }),
    followup(6, { status: 'sent' })
  ] });
  gmail.threads.T = [mine, message('b@y.com')];
  await processEmailQueue();
  assert.deepStrictEqual(statuses(), ['skipped_replied', 'skipped_replied', 'skipped_replied', 'skipped_replied', 'pending', 'sent']);
  assert.strictEqual(gmail.sent.length, 0);
});

test('a failed reply check holds the follow-up, then sends once Gmail answers', async () => {
  reset({ emails: [followup(1)] });
  gmail.threads.T = new Error('timeout');
  await processEmailQueue();
  assert.strictEqual(gmail.sent.length, 0);
  assert.strictEqual(db.emails[0].status, 'pending');
  assert.ok(new Date(db.emails[0].scheduled_at) > new Date());

  gmail.threads.T = [mine];
  db.emails[0].scheduled_at = '2020';
  await processEmailQueue();
  assert.strictEqual(db.emails[0].status, 'sent');
  assert.strictEqual(db.emails[0].error, null);
});

test('a follow-up that can never be checked fails without being sent', async () => {
  reset({ emails: [followup(1, { error: 'Reply check failed (19): timeout' }), followup(2, { thread_id: null })] });
  gmail.threads.T = new Error('timeout');
  await processEmailQueue();
  assert.deepStrictEqual(statuses(), ['failed', 'failed']);
  assert.strictEqual(gmail.sent.length, 0);
});

test('two overlapping pings send an email once', async () => {
  reset({ emails: [followup(1)] });
  gmail.threads.T = [mine];
  await Promise.all([processEmailQueue(), processEmailQueue()]);
  assert.strictEqual(gmail.sent.length, 1);
});

test('crash recovery leaves emails another instance is still sending', async () => {
  reset({ emails: [followup(1, { status: 'processing' }), followup(2, { status: 'processing' })] });
  const recovery = recoverOrphanedProcessing(50);
  setTimeout(() => { db.emails[0].status = 'sent'; }, 10);
  await recovery;
  assert.deepStrictEqual(statuses(), ['sent', 'pending']);
});
