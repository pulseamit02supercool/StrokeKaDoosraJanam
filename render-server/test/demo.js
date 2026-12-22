/**
 * Try the HTML mail merge without any accounts: npm run demo
 * Nothing leaves this computer. Emails are saved as files in a temporary folder, data lives in
 * memory, and uploaded pictures are served from this computer.
 */
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
process.env.PORT ||= '3000';
const PICTURE_PORT = Number(process.env.PORT) + 1;

const { db, fakeClient, gmail, reset } = require('./fakes');
const { htmlStore } = require('../lib/htmlDb');
const { pictureHost } = require('../lib/pictures');
const { signToken } = require('../lib/auth');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stroke-demo-'));

reset({ campaigns: [] });
db.signatures = [{ id: 's1', user_id: 'u1', name: 'Demo signature', content: '<p>Demo Sender<br>Outreach team</p>' }];
htmlStore.db = fakeClient({});

pictureHost.isReady = () => true;
pictureHost.save = async (key, body) => {
  fs.writeFileSync(path.join(folder, key), body);
  return `http://localhost:${PICTURE_PORT}/${key}`;
};
pictureHost.remove = async key => fs.rmSync(path.join(folder, key), { force: true });

gmail.raw.push = raw => {
  const file = path.join(folder, `email-${gmail.sent.length}.eml`);
  fs.writeFileSync(file, raw);
  console.log(`"Sent" ${file}`);
};

http.createServer((req, res) => {
  const file = path.join(folder, path.basename(req.url));
  if (!fs.existsSync(file)) return res.writeHead(404).end();
  fs.createReadStream(file).pipe(res);
}).listen(PICTURE_PORT);

require('../server').on('listening', () => {
  const token = signToken({ id: 'u1', email: 'me@x.com', name: 'Demo' });
  console.log(`Open this link:\n  http://localhost:${process.env.PORT}/?token=${token}#html-mail-merge\n`);
  console.log('The "public https link" warning is normal here: demo pictures exist only on this computer.\n');
});
