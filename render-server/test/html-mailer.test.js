const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const { db, fakeClient, gmail, message, reset } = require('./fakes');
const { signToken } = require('../lib/auth');
const { htmlStore } = require('../lib/htmlDb');
const { pictureHost } = require('../lib/pictures');
const { runCleanup } = require('../cron/cleanup');
const Mailer = require('../../mailer');

console.error = () => {};
console.log = () => {};
const token = id => signToken({ id, email: 'me@x.com', name: 'Me' });
const html = {};
const htmlClient = fakeClient(html);
const GIF = Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAACAkQBADs=', 'base64');
let server, base;

before(async () => {
  server = require('../server');
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); setImmediate(() => process.exit()); });
beforeEach(() => {
  reset();
  Object.assign(html, { campaigns: [], emails: [], email_assets: [] });
  htmlStore.db = htmlClient;
  pictureHost.isReady = () => true;
  pictureHost.save = async key => `https://img.example.com/${key}`;
  pictureHost.remove = async () => {};
});

const request = (method, url, body, user = 'u1') => fetch(base + url, {
  method,
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(user)}` },
  body: body && JSON.stringify(body)
});
const post = (url, body, user) => request('POST', url, body, user);
const upload = (body, name = 'a.gif') => fetch(`${base}/api/html-mailer/pictures?name=${name}`, {
  method: 'POST', headers: { 'Content-Type': 'image/gif', Authorization: `Bearer ${token('u1')}` }, body
});

const HEADERS = ['email', 'name'];
const BODY = '<p>Hi {{name}}</p>\r\n<img src="https://img.example.com/a.gif" alt="Hello">';
const campaign = overrides => ({
  action: 'bulkSend', subjectTemplate: 'For {{name}}', bodyTemplate: BODY, headers: HEADERS,
  csvData: [['A@y.com', 'Tom & <b>'], ['c@y.com', 'Ann']], scheduledAt: new Date().toISOString(),
  layout: { steps: [] }, ...overrides
});

function htmlPartOf(raw) {
  const part = raw.split(/--stroke_[\w-]+/).find(p => p.includes('text/html'));
  return Buffer.from(part.split('\r\n\r\n')[1], 'base64').toString();
}

test('an HTML campaign is stored only in its own database, with values escaped', async () => {
  const before = structuredClone(db);
  const res = await post('/api/html-campaigns/create', campaign());
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(db, before);
  assert.deepStrictEqual(html.emails.map(e => e.status), ['pending', 'pending']);
  assert.strictEqual(html.emails[0].subject, 'For Tom & <b>');
  assert.strictEqual(html.emails[0].body, BODY.replace('{{name}}', 'Tom &amp; &lt;b&gt;'));
});

test('the queue sends HTML mailers intact, and follow-ups as replies in the thread', async () => {
  await post('/api/html-campaigns/create', campaign({
    csvData: [['a@y.com', 'Ann']],
    followups: [{ dayOffset: 0, time: '00:00', bodyTemplate: '<b>Reminder {{name}}</b>' }]
  }));
  assert.strictEqual((await request('GET', '/api/cron/process')).status, 200);
  assert.strictEqual(htmlPartOf(gmail.raw[0]), BODY.replace('{{name}}', 'Ann'));
  assert.match(gmail.raw[0], /text\/plain/);
  assert.ok(gmail.raw[0].split('\r\n').every(line => line.length <= 200));

  const followup = html.emails[1];
  assert.strictEqual(followup.body, '<b>Reminder Ann</b>');
  assert.deepStrictEqual(html.emails[0].followup_data.steps, []);
  followup.scheduled_at = '2020-01-01';
  gmail.threads['new-thread'] = [message('me@x.com', { Subject: 'For Ann', 'Message-ID': '<m1>' }, ['SENT'])];
  await request('GET', '/api/cron/process');
  assert.deepStrictEqual(gmail.sent, [null, 'new-thread']);
  assert.match(gmail.raw[1], /In-Reply-To: <m1>/);
  assert.strictEqual(html.campaigns[0].status, 'completed');
});

test('the log of a merge can be used to send HTML replies with the original tags', async () => {
  reset({
    campaigns: [{ id: 'c1', user_id: 'u1', headers: HEADERS, csv_data: [['b@y.com', 'Bob, Jr']] }],
    emails: [{ id: 'e1', campaign_id: 'c1', user_id: 'u1', to_email: 'b@y.com', subject: 'Old', status: 'sent', thread_id: 'T', scheduled_at: '2020' }]
  });
  const [head, row] = (await (await request('GET', '/api/campaigns/export?campaignId=c1')).text()).split('\n');
  const parse = line => [...line.matchAll(/"((?:[^"]|"")*)"|([^,]+)/g)].map(m => m[1] ?? m[2]);

  const res = await post('/api/html-campaigns/create', campaign({
    action: 'threadedFollowup', headers: parse(head), csvData: [parse(row)],
    followups: [{ isImplicit: true, bodyTemplate: BODY }]
  }));
  assert.strictEqual(res.status, 200);
  gmail.threads.T = [message('me@x.com', { Subject: 'Old', 'Message-ID': '<m1>' }, ['SENT'])];
  await request('GET', '/api/cron/process');
  assert.deepStrictEqual(gmail.sent, ['T']);
  assert.match(htmlPartOf(gmail.raw[0]), /Hi Bob, Jr/);
});

test('campaigns over 1,000 people are queued, listed, exported and edited in full', async () => {
  const csvData = Array.from({ length: 2300 }, (_, i) => [`P${i}@y.com`, `N${i}`]);
  const scheduledAt = new Date(Date.now() + 3600e3).toISOString();
  const { campaignId, count } = await (await post('/api/html-campaigns/create', campaign({ csvData, scheduledAt }))).json();
  assert.strictEqual(count, 2300);
  assert.strictEqual((await (await request('GET', '/api/html-campaigns/list')).json())[0].pending, 2300);
  const log = await (await request('GET', `/api/html-campaigns/export?campaignId=${campaignId}`)).text();
  assert.strictEqual(log.split('\n').length, 2301);

  const res = await post('/api/html-campaigns/update', { campaignId, subjectTemplate: 'New', bodyTemplate: '<i>{{name}}</i>', layout: { edited: true } });
  assert.strictEqual((await res.json()).updatedEmails, 2300);
  assert.ok(html.emails.every((e, i) => e.body === `<i>N${i}</i>` && e.subject === 'New'));
  assert.deepStrictEqual((await (await request('GET', `/api/html-campaigns/details?campaignId=${campaignId}`)).json()).layout, { edited: true });
});

test('editing replies keeps their days counted from the launch', async () => {
  const { campaignId } = await (await post('/api/html-campaigns/create', campaign({
    action: 'threadedFollowup', headers: ['email', 'threadId'], csvData: [['a@y.com', 'T']],
    followups: [{ dayOffset: 3, time: '10:00', bodyTemplate: 'x' }]
  }))).json();
  html.campaigns[0].created_at = new Date(Date.now() - 24 * 3600e3).toISOString();
  await post('/api/html-campaigns/update', { campaignId, bodyTemplate: 'y', followups: [{ dayOffset: 3, time: '10:00', bodyTemplate: 'y' }] });
  const days = (new Date(html.emails[0].scheduled_at) - Date.now()) / (24 * 3600e3);
  assert.ok(days > 1 && days < 3.01, `${days} days`);
  assert.strictEqual(html.emails[0].body, 'y');
});

test('nothing is left to send when queueing fails halfway', async () => {
  let batches = 0;
  htmlStore.db = { from: name => {
    const query = htmlClient.from(name);
    if (name !== 'emails') return query;
    const { insert } = query;
    query.insert = rows => (++batches === 2 ? Promise.resolve({ error: new Error('down') }) : insert(rows));
    return query;
  } };
  const csvData = Array.from({ length: 150 }, (_, i) => [`p${i}@y.com`, 'N']);
  assert.strictEqual((await post('/api/html-campaigns/create', campaign({ csvData }))).status, 500);
  assert.strictEqual(html.emails.length, 0);
  assert.strictEqual(html.campaigns.length, 0);
});

test('a broken HTML database does not stop the regular queue', async () => {
  htmlStore.db = { from() { throw new Error('down'); } };
  assert.strictEqual((await request('GET', '/api/cron/process')).status, 200);
});

test('without its own database, HTML campaigns are refused and regular ones still work', async () => {
  htmlStore.db = null;
  assert.strictEqual((await post('/api/html-campaigns/create', campaign())).status, 503);
  assert.strictEqual((await request('GET', '/api/campaigns/list')).status, 200);
  assert.deepStrictEqual(await (await request('GET', '/api/html-mailer/setup')).json(), { database: false, pictures: true });
});

test('a regular campaign still sends its HTML unescaped and as a single part', async () => {
  await post('/api/campaigns/create', campaign({ bodyTemplate: '<p>Hi <span class="email-var">{{name}}</span></p>', csvData: [['a@y.com', '<b>Ann</b>']] }));
  assert.strictEqual(html.emails.length, 0);
  await request('GET', '/api/cron/process');
  assert.match(gmail.raw[0], /Content-Type: text\/html; charset=utf-8\r\n\r\n<p>Hi <b>Ann<\/b><\/p>$/);
});

test('only real pictures up to 5 MB can be uploaded, and only their owner can delete them', async () => {
  assert.strictEqual((await upload('<script>')).status, 400);
  assert.strictEqual((await upload(Buffer.concat([GIF, Buffer.alloc(5 * 1024 * 1024)]))).status, 413);
  const picture = await (await upload(GIF, 'party.gif')).json();
  assert.match(picture.url, /^https:\/\/img\.example\.com\/[\w-]+\.gif$/);
  assert.strictEqual((await request('DELETE', '/api/html-mailer/pictures', { id: picture.id }, 'u2')).status, 404);
  assert.strictEqual((await request('DELETE', '/api/html-mailer/pictures', { id: picture.id })).status, 200);
  assert.strictEqual(html.email_assets.length, 0);
});

test('a test email goes only to the signed-in person', async () => {
  const res = await post('/api/html-mailer/test', { subjectTemplate: 'S {{name}}', bodyTemplate: BODY, headers: HEADERS, row: ['x@y.com', 'Ann'] });
  assert.deepStrictEqual(await res.json(), { success: true, sentTo: 'me@x.com' });
  assert.match(gmail.raw[0], /^To: me@x\.com\r\n/);
  assert.match(gmail.raw[0], new RegExp(Buffer.from('[Test] S Ann').toString('base64')));
});

test('cleanup clears HTML bodies a day after sending', async () => {
  const sent = days => new Date(Date.now() - days * 24 * 3600e3).toISOString();
  html.emails = [2, 0.5].map(days => ({ status: 'sent', body: 'x', sent_at: sent(days), scheduled_at: sent(days) }));
  await runCleanup({ db: htmlClient, isHtmlMailer: true });
  assert.deepStrictEqual(html.emails.map(e => e.body), [null, 'x']);
});

test('tags fill in one pass, whatever the header or value contains', () => {
  const fill = (template, headers, row, options) => Mailer.fillTags(template, headers, row, options);
  assert.strictEqual(fill('{{ NAME (first) }} {{x}} {{no}}', ['name (first)', 'x'], ['$& {{x}}', 'y']), '$& {{x}} y {{no}}');
  assert.strictEqual(fill('{{R&amp;D}}', ['R&D'], ['<'], { html: true }), '&lt;');
  assert.deepStrictEqual(Mailer.unknownTags('{{a}} {{b}}', ['A']), ['b']);
});

test('every suggested palette stays readable in light and dark mode', () => {
  for (const { id, background, text, button, buttonText } of Mailer.SAFE_COLOURS) {
    assert.deepStrictEqual(Mailer.unreadableIn(text, background), [], id);
    assert.deepStrictEqual(Mailer.unreadableIn(buttonText, button), [], id);
  }
});

test('unsafe links never reach the email', () => {
  assert.strictEqual(Mailer.cleanLink('javascript:alert(1)'), '');
  assert.strictEqual(Mailer.cleanLink('chat.whatsapp.com/abc'), 'https://chat.whatsapp.com/abc');
  assert.strictEqual(Mailer.cleanLink('{{link}}'), '{{link}}');
});
