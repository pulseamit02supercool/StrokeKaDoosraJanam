const { createClient } = require('@supabase/supabase-js');

/**
 * The HTML mail merge keeps its campaigns, emails and pictures in a second Supabase
 * account, so it adds nothing to the main one. `db` is null until that is set up.
 */
const { HTML_SUPABASE_URL, HTML_SUPABASE_KEY } = process.env;

const htmlStore = {
  db: HTML_SUPABASE_URL && HTML_SUPABASE_KEY ? createClient(HTML_SUPABASE_URL, HTML_SUPABASE_KEY) : null
};

function requireHtmlDb(req, res, next) {
  if (!htmlStore.db) {
    return res.status(503).json({ error: 'HTML mail merge is not set up yet: add HTML_SUPABASE_URL and HTML_SUPABASE_KEY to the server.' });
  }
  req.db = htmlStore.db;
  req.isHtmlMailer = true;
  next();
}

module.exports = { htmlStore, requireHtmlDb };
