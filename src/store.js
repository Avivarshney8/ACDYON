// store.js — In-memory job store with file persistence
//
// WHY THIS DESIGN:
// We use a Map keyed by job slug for O(1) deduplication.
// On every write, we flush to a JSON file so data survives process restarts.
// On startup, we load from that file if it exists.
//
// WHY NOT A DATABASE:
// For a demo with a few hundred jobs, a JSON file is simpler to deploy
// (no database provisioning on Render's free tier) and easier to debug
// (you can just open the file). Trade-off: no indexing, no concurrent
// writes, no query language. Documented in DECISIONS.md.

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'jobs.json');

class JobStore {
  constructor() {
    // Map<slug, jobObject> — slug is a unique identifier from Arbeitnow
    this.jobs = new Map();
    this.lastUpdated = null;

    // Dead-letter log: jobs that failed schema validation.
    // Kept in memory for inspection via /api/status.
    // In production, you'd write these to a separate file or alerting system.
    this.deadLetters = [];

    // Track ingestion run metadata for the status endpoint
    this.lastRunResult = null;

    this._loadFromDisk();
  }

  // --- Public API ---

  /**
   * Upsert jobs by slug. Returns count of new vs updated.
   * This is the main write path — called after schema validation.
   */
  addJobs(validJobs) {
    let added = 0;
    let updated = 0;

    for (const job of validJobs) {
      if (this.jobs.has(job.slug)) {
        updated++;
      } else {
        added++;
      }
      this.jobs.set(job.slug, job);
    }

    this.lastUpdated = new Date().toISOString();
    this._flushToDisk();

    return { added, updated };
  }

  /**
   * Log jobs that failed validation. These are NOT silently dropped —
   * they're kept for debugging and exposed in /api/status.
   */
  addDeadLetters(invalidJobs) {
    for (const entry of invalidJobs) {
      this.deadLetters.push({
        ...entry,
        timestamp: new Date().toISOString(),
      });
    }

    // Cap dead-letter log at 100 entries to prevent memory bloat
    if (this.deadLetters.length > 100) {
      this.deadLetters = this.deadLetters.slice(-100);
    }
  }

  /**
   * Returns all jobs sorted by created_at descending (newest first).
   */
  getAllJobs() {
    const jobs = Array.from(this.jobs.values());
    // Sort newest first — created_at is a Unix timestamp (seconds)
    jobs.sort((a, b) => b.created_at - a.created_at);
    return jobs;
  }

  /**
   * Paginated job retrieval for the API endpoint.
   */
  getJobsPage(page = 1, limit = 20) {
    const allJobs = this.getAllJobs();
    const start = (page - 1) * limit;
    const end = start + limit;

    return {
      data: allJobs.slice(start, end),
      meta: {
        total: allJobs.length,
        page,
        limit,
        totalPages: Math.ceil(allJobs.length / limit),
      },
    };
  }

  /**
   * Status snapshot for the /api/status endpoint.
   */
  getStats() {
    return {
      jobCount: this.jobs.size,
      lastUpdated: this.lastUpdated,
      lastRunResult: this.lastRunResult,
      deadLetterCount: this.deadLetters.length,
      recentDeadLetters: this.deadLetters.slice(-5), // Show last 5 for quick inspection
    };
  }

  setLastRunResult(result) {
    this.lastRunResult = {
      ...result,
      timestamp: new Date().toISOString(),
    };
  }

  // --- Private ---

  /**
   * Load persisted data on startup. If the file doesn't exist or is
   * corrupt, we start fresh — this is intentional, not an error.
   */
  _loadFromDisk() {
    try {
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, 'utf-8');
        const parsed = JSON.parse(raw);

        if (Array.isArray(parsed.jobs)) {
          for (const job of parsed.jobs) {
            this.jobs.set(job.slug, job);
          }
          this.lastUpdated = parsed.lastUpdated || null;
          console.log(`[store] Loaded ${this.jobs.size} jobs from disk`);
        }
      }
    } catch (err) {
      // Corrupt file or parse error — start fresh, don't crash
      console.warn('[store] Could not load from disk, starting fresh:', err.message);
    }
  }

  /**
   * Write current state to disk. Called after every addJobs() call.
   * Uses writeFileSync for simplicity — acceptable for a demo with
   * infrequent writes (once per ingestion run, not per-request).
   */
  _flushToDisk() {
    try {
      // Ensure data directory exists
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }

      const payload = {
        lastUpdated: this.lastUpdated,
        jobs: Array.from(this.jobs.values()),
      };

      fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2), 'utf-8');
    } catch (err) {
      console.error('[store] Failed to flush to disk:', err.message);
    }
  }
}

// Singleton — one store instance shared across the app
module.exports = new JobStore();
