const { AwsClient } = require('aws4fetch');

globalThis.crypto ??= require('node:crypto').webcrypto; // aws4fetch needs it, and Node 18 has no global

/** Public picture hosting on Cloudflare R2. */
const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_URL } = process.env;
const TIMEOUT_MS = 30000;

const client = R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET && R2_PUBLIC_URL
  ? new AwsClient({ accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' })
  : null;

async function request(method, key, options = {}) {
  const url = `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET}/${key}`;
  const res = await client.fetch(url, { method, signal: AbortSignal.timeout(TIMEOUT_MS), ...options });
  if (!res.ok) throw new Error(`Cloudflare R2 ${method} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
}

const pictureHost = {
  isReady: () => client !== null,

  /** Store a file and return its public link. Names are never reused, so apps may cache them for good. */
  async save(key, body, contentType) {
    await request('PUT', key, {
      body,
      headers: { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=31536000, immutable' }
    });
    return `${R2_PUBLIC_URL.replace(/\/+$/, '')}/${key}`;
  },

  remove: key => request('DELETE', key)
};

const SIGNATURES = [
  { type: 'image/gif', extension: 'gif', matches: b => /^GIF8[79]a$/.test(b.toString('latin1', 0, 6)) },
  { type: 'image/png', extension: 'png', matches: b => b.toString('hex', 0, 8) === '89504e470d0a1a0a' },
  { type: 'image/jpeg', extension: 'jpg', matches: b => b.toString('hex', 0, 3) === 'ffd8ff' }
];

/** The picture type read from the file itself, or undefined if it is not a GIF, PNG or JPG. */
const detectPicture = buffer => SIGNATURES.find(s => s.matches(buffer));

module.exports = { pictureHost, detectPicture };
