// In-memory stand-ins for Supabase and Gmail. Load this before any backend module.
process.env.JWT_SECRET = 'test-secret';
process.env.SUPABASE_URL = 'http://127.0.0.1:1';
process.env.SUPABASE_KEY = 'test';

const { google } = require('googleapis');
const { supabase } = require('../lib/supabase');

const db = {};
const gmail = { threads: {}, sent: [], raw: [] };

let nextId = 1;

/** The Supabase query methods the backend uses, over plain arrays. */
function fakeClient(tables) {
  const from = name => {
    const filters = [];
    const sorts = [];
    let update = null;
    let insert = null;
    let remove = false;
    let single = false;
    let range = null;

    const run = () => {
      let rows;
      if (insert) {
        rows = insert.map(r => ({ id: `new-${nextId++}`, created_at: new Date().toISOString(), ...r }));
        (tables[name] ||= []).push(...rows);
      } else {
        rows = (tables[name] || []).filter(r => filters.every(f => f(r)));
      }
      if (update) rows.forEach(r => Object.assign(r, update));
      if (remove) tables[name] = tables[name].filter(r => !rows.includes(r));
      const copy = rows.map(r => ({ ...r }));
      const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
      copy.sort((a, b) => sorts.reduce((result, [k, sign]) => result || sign * compare(a[k], b[k]), 0));
      // Like Supabase, never more than 1,000 rows at once
      const page = range ? copy.slice(range[0], range[1] + 1) : copy.slice(0, 1000);
      return { data: single ? page[0] || null : page, error: null, count: rows.length };
    };

    const filter = f => { filters.push(f); return query; };
    const query = {
      select: () => query,
      order: (k, { ascending = true } = {}) => { sorts.push([k, ascending ? 1 : -1]); return query; },
      limit: n => { range = [0, n - 1]; return query; },
      range: (start, end) => { range = [start, end]; return query; },
      lt: (k, v) => filter(r => r[k] < v),
      lte: (k, v) => filter(r => r[k] <= v),
      eq: (k, v) => filter(r => r[k] === v),
      in: (k, v) => filter(r => v.includes(r[k])),
      not: (k, _is, v) => filter(r => (r[k] ?? null) !== v),
      update: v => { update = v; return query; },
      insert: v => { insert = [].concat(v); return query; },
      delete: () => { remove = true; return query; },
      single: () => { single = true; return query; },
      maybeSingle: () => { single = true; return query; },
      then: (ok, fail) => Promise.resolve().then(run).then(ok, fail)
    };
    return query;
  };
  return { from };
}
supabase.from = fakeClient(db).from;

google.auth.OAuth2 = class {
  setCredentials() {}
  async refreshAccessToken() { return { credentials: { access_token: 'token' } }; }
  generateAuthUrl() { return 'https://accounts.google.com/fake'; }
  async getToken() { throw new Error('secret internal detail'); }
};
google.gmail = () => ({
  users: {
    threads: {
      get: async ({ id }) => {
        const thread = gmail.threads[id];
        if (thread instanceof Error) throw thread;
        return { data: { messages: thread } };
      }
    },
    messages: {
      send: async ({ requestBody }) => {
        gmail.sent.push(requestBody.threadId || null);
        gmail.raw.push(Buffer.from(requestBody.raw, 'base64url').toString());
        return { data: { id: 'msg', threadId: requestBody.threadId || 'new-thread' } };
      },
      get: async () => ({ data: { payload: { headers: [] } } })
    }
  }
});

function message(from, headers = {}, labelIds = ['INBOX']) {
  const all = { From: from, ...headers };
  return { labelIds, payload: { headers: Object.entries(all).map(([name, value]) => ({ name, value })) } };
}

function reset({ emails = [], campaigns } = {}) {
  gmail.threads = {};
  gmail.sent = [];
  gmail.raw = [];
  Object.assign(db, {
    emails,
    users: [{ id: 'u1', refresh_token: 'r', email: 'me@x.com', name: 'Me' }],
    campaigns: campaigns || [{ id: 'c1', user_id: 'u1', status: 'pending' }]
  });
}

function followup(id, overrides = {}) {
  return {
    id, user_id: 'u1', campaign_id: 'c1', to_email: 'b@y.com', subject: 'Hi', body: 'Hello',
    thread_id: 'T', is_followup: true, status: 'pending', error: null, scheduled_at: '2020-01-01',
    ...overrides
  };
}

module.exports = { db, fakeClient, gmail, message, reset, followup };
