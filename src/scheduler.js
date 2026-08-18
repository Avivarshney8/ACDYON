// scheduler.js — Cron-based scheduled ingestion
//
// WHY node-cron:
// It's the most widely-used Node.js cron library (~2M weekly downloads),
// has zero transitive dependencies, and does exactly one thing.
// No config files, no daemon — just a function that runs on a schedule.
//
// WHY EVERY 6 HOURS:
// Job listings don't change by the minute. 6 hours (4 runs/day) is
// frequent enough to stay current without hammering the API.
// This is a self-imposed rate limit to be a good citizen.

const cron = require('node-cron');
const { runIngestion } = require('./ingestion');

// Lock to prevent overlapping runs.
// If a cron tick fires while a previous run is still in progress,
// we skip it rather than starting a second concurrent run.
// WHY: Concurrent runs would double our request rate and could
// confuse the circuit breaker's failure counting.
let isRunning = false;

/**
 * Start the cron scheduler.
 * Schedule: every 6 hours at minute 0 (00:00, 06:00, 12:00, 18:00)
 */
function startScheduler() {
  console.log('[scheduler] Starting cron schedule: every 6 hours');

  cron.schedule('0 */6 * * *', async () => {
    if (isRunning) {
      console.log('[scheduler] Skipping scheduled run — previous run still in progress');
      return;
    }

    console.log('[scheduler] Cron triggered — starting ingestion');
    isRunning = true;

    try {
      await runIngestion();
    } catch (err) {
      // Catch-all so a crash in ingestion doesn't kill the cron loop
      console.error('[scheduler] Ingestion run crashed:', err.message);
    } finally {
      isRunning = false;
    }
  });

  // Also run once on startup, after a short delay to let the server finish binding.
  // This way the demo has data immediately instead of waiting up to 6 hours.
  setTimeout(async () => {
    if (isRunning) return;
    console.log('[scheduler] Initial startup ingestion');
    isRunning = true;
    try {
      await runIngestion();
    } catch (err) {
      console.error('[scheduler] Initial ingestion crashed:', err.message);
    } finally {
      isRunning = false;
    }
  }, 2000); // 2 second delay to let Express bind its port first
}

/**
 * Run ingestion on demand (for the POST /api/ingest endpoint).
 * Returns the run result, or a "busy" message if already running.
 */
async function runNow() {
  if (isRunning) {
    return { success: false, reason: 'Ingestion already in progress' };
  }

  isRunning = true;
  try {
    return await runIngestion();
  } finally {
    isRunning = false;
  }
}

module.exports = { startScheduler, runNow };
