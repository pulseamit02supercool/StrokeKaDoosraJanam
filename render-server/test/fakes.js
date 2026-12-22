// In-memory stand-ins for Supabase and Gmail. Load this before any backend module.
process.env.JWT_SECRET = 'test-secret';
process.env.SUPABASE_URL = 'http://127.0.0.1:1';
process.env.SUPABASE_KEY = 'test';

const { google } = require('googleapis');
const { supabase } = require('../lib/supabase');

const db = {};
const gmail = { threads: {}, sent: [] };

function table(name) {
  const filters = [];
  let update = null;
  let insert = null;
  let remove = false;
  let single = false;

  const run = () => {
    const rows = (db[name] || []).filter(r => filters.every(f => f(r)));
    if (update) rows.forEach(r => Object.assign(r, update));
    if (insert) (db[name] ||= []).push(...insert);
    if (remove) db[name] = db[name].filter(r => !rows.includes(r));
    const copy = rows.map(r => ({ ...r }));
    return { data: single ? copy[0] || null : copy, error: null, count: rows.length };
  };

  const query = {
    select: () => query,
    order: () => query,
    limit: () => query,
    lt: (k, v) => { filters.push(r => r[k] < v); return query; },
    lte: (k, v) => { filters.push(r => r[k] <= v); return query; },
    eq: (k, v) => { filters.push(r => r[k] === v); return query; },
    in: (k, v) => { filters.push(r => v.includes(r[k])); return query; },
    update: v => { update = v; return query; },
    insert: v => { insert = [].concat(v); return query; },
    delete: () => { remove = true; return query; },
    single: () => { single = true; return query; },
    maybeSingle: () => { single = true; return query; },
    then: (ok, fail) => Promise.resolve().then(run).then(ok, fail)
  };
  return query;
}
supabase.from = table;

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

module.exports = { db, gmail, message, reset, followup };
