const { createClient } = require('@supabase/supabase-js');

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) {
  console.warn('Missing Supabase environment variables');
}

const supabase = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_KEY || ''
);

const PAGE_SIZE = 1000;

/** Every row of a query. Supabase returns at most 1,000 rows per request. */
async function fetchAll(buildQuery) {
  const rows = [];
  for (;;) {
    const { data, error } = await buildQuery().order('id').range(rows.length, rows.length + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < PAGE_SIZE) return rows;
  }
}

module.exports = { supabase, fetchAll };
