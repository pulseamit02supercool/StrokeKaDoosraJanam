/**
 * Stroke CRM — Render Express Backend
 * 
 * A persistent Express server that replaces the Vercel serverless setup.
 * Serves the frontend static files and all API routes.
 * 
 * On Render free tier, Apps Script pings /api/cron/process every minute
 * to keep the server awake AND trigger queue processing.
 */

const express = require('express');
const path = require('path');
const cron = require('node-cron');
const { processEmailQueue, recoverOrphanedProcessing } = require('./cron/process');
const { runCleanup } = require('./cron/cleanup');
const { requireCron } = require('./lib/auth');
const { htmlStore, requireHtmlDb } = require('./lib/htmlDb');

const app = express();
const PORT = process.env.PORT ?? 3000;

// ── Middleware ──
const cors = require('cors');
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ── API Routes ──
const authRoutes = require('./routes/auth');
const campaignRoutes = require('./routes/campaigns');
const userRoutes = require('./routes/users');
const htmlMailerRoutes = require('./routes/html-mailer');

app.use('/api/auth', authRoutes);
app.use('/api/campaigns', campaignRoutes);
app.use('/api/users', userRoutes);
app.use('/api/html-campaigns', requireHtmlDb, campaignRoutes);
app.use('/api/html-mailer', htmlMailerRoutes);

/** Run a job on the HTML mailer database. A problem there must never stop the regular merge. */
async function forHtmlMailers(job) {
  if (!htmlStore.db) return null;
  try {
    return await job({ db: htmlStore.db, isHtmlMailer: true });
  } catch (err) {
    console.error('HTML mailer job failed:', err.message);
    return { error: err.message };
  }
}

// ── Cron: Process email queue (GET endpoint for Apps Script to ping) ──
app.get('/api/cron/process', requireCron, async (req, res) => {
  try {
    let result, htmlMailers;
    try {
      result = await processEmailQueue();
    } finally {
      htmlMailers = await forHtmlMailers(processEmailQueue);
    }
    if (htmlMailers) result = { ...result, htmlMailers };
    global.lastCronRun = {
      timestamp: new Date().toISOString(),
      status: 'success',
      result
    };
    res.status(200).json(result);
  } catch (err) {
    console.error('Cron process error:', err);
    global.lastCronRun = {
      timestamp: new Date().toISOString(),
      status: 'error',
      error: err.message
    };
    res.status(500).send('Cron processing failed');
  }
});

// ── Cron: Cleanup old records ──
app.get('/api/cron/cleanup', requireCron, async (req, res) => {
  try {
    const result = await runCleanup();
    await forHtmlMailers(runCleanup);
    res.status(200).json(result);
  } catch (err) {
    console.error('Cleanup error:', err);
    res.status(500).send('Cleanup processing failed');
  }
});

// ── Serve the frontend ──
// The repo root also holds the backend source and .git, so only these files are public.
const frontendDir = path.join(__dirname, '..');
const FRONTEND_FILES = ['index.html', 'style.css', 'config.js', 'landing.js', 'script.js', 'mailer.js', 'html-merge.js'];
for (const file of FRONTEND_FILES) {
  app.get(`/${file}`, (req, res) => res.sendFile(path.join(frontendDir, file)));
}
app.get('/', (req, res) => res.sendFile(path.join(frontendDir, 'index.html')));

// ── Internal scheduled jobs (Disabled to prevent concurrent execution with Apps Script) ──
// We rely solely on the external Apps Script cron trigger to avoid overlapping executions and duplicate emails.
// cron.schedule('* * * * *', async () => {
//   console.log(`[${new Date().toISOString()}] Internal cron: processing email queue...`);
//   try {
//     const result = await processEmailQueue();
//     if (result.processed > 0) {
//       console.log(`[${new Date().toISOString()}] Processed ${result.processed} emails (${result.success} sent, ${result.failed} failed)`);
//     }
//   } catch (err) {
//     console.error('Internal cron error:', err.message);
//   }
// });

// Cleanup old records daily at 3:00 AM UTC
cron.schedule('0 3 * * *', async () => {
  console.log(`[${new Date().toISOString()}] Internal cron: running cleanup...`);
  try {
    await runCleanup();
  } catch (err) {
    console.error('Internal cleanup cron error:', err.message);
  }
  await forHtmlMailers(runCleanup);
});

// ── Start server ──
// Requeue any emails stranded in 'processing' by a crash/restart mid-batch
recoverOrphanedProcessing().catch(err => console.error('Startup recovery error:', err.message));
forHtmlMailers(({ db }) => recoverOrphanedProcessing(undefined, db));

if (!process.env.CRON_SECRET) {
  console.warn('CRON_SECRET is not set: anyone can trigger the email queue.');
}

const server = app.listen(PORT, () => {
  console.log(`\n🚀 Stroke CRM server running on port ${PORT}`);
  console.log(`   Frontend: http://localhost:${PORT}`);
  console.log(`   API:      http://localhost:${PORT}/api`);
  console.log(`   Cron:     External Apps Script trigger active (Internal cleanup at 3 AM daily)\n`);
});

module.exports = server;
