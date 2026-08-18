// ingestion.js — Core ingestion logic with anti-detection patterns
//
// WHAT THIS MODULE DOES:
// 1. Fetches job listings from the Arbeitnow API, page by page
// 2. Adds realistic headers (User-Agent rotation) to look like a browser
// 3. Adds random delays between requests (jitter) to avoid timing patterns
// 4. Retries failed requests with exponential backoff
// 5. Respects the circuit breaker — stops if the API is consistently failing
// 6. Validates every job against our schema before storing
// 7. Logs everything — no silent failures
//
// KEY DESIGN CHOICES:
// - We use native fetch() (Node 18+) instead of axios/node-fetch to
//   minimize dependencies.
// - We fetch a limited number of pages per run (default: 3) to stay
//   well within any reasonable rate limit. This is a self-imposed
//   restraint, not a technical limitation.
// - Jitter is truly random (not just a fixed delay with ±10%) because
//   sophisticated bot detectors look for gaussian-distributed timings
//   that betray programmatic control.

const { validateJobs } = require('./schema');
const store = require('./store');
const { CircuitBreaker } = require('./circuit-breaker');

// --- Configuration ---

const API_BASE = 'https://www.arbeitnow.com/api/job-board-api';

// Self-imposed limit: don't fetch more than this many pages per run.
// Arbeitnow returns ~20 jobs per page, so 3 pages = ~60 jobs.
// This keeps us well under any reasonable rate limit.
const MAX_PAGES_PER_RUN = 3;

// Retry configuration
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1000;  // 1 second base
const MAX_RETRY_DELAY_MS = 60000;  // Cap at 60 seconds

// Delay between page fetches (jitter range in ms)
const MIN_PAGE_DELAY_MS = 1000;  // 1 second minimum
const MAX_PAGE_DELAY_MS = 3000;  // 3 second maximum

// --- User-Agent rotation pool ---
// WHY: A single static User-Agent across all requests is a trivial
// detection signal. We rotate through realistic browser strings.
// These are real UA strings from common browsers — not made up.
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:126.0) Gecko/20100101 Firefox/126.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
];

// Singleton circuit breaker for the Arbeitnow API
const circuitBreaker = new CircuitBreaker({
  failureThreshold: 5,     // Trip after 5 consecutive failures
  cooldownMs: 5 * 60 * 1000, // 5 minute cooldown
});

// --- Utility functions ---

/**
 * Sleep for a random duration between min and max milliseconds.
 * WHY RANDOM: Fixed delays create a detectable timing pattern.
 * Math.random() gives uniform distribution, which is actually
 * harder to fingerprint than gaussian jitter.
 */
function randomDelay(minMs, maxMs) {
  const delay = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise(resolve => setTimeout(resolve, delay));
}

/**
 * Calculate exponential backoff delay with jitter.
 * Formula: min(base * 2^attempt + random_jitter, max_delay)
 *
 * WHY EXPONENTIAL BACKOFF: Linear backoff doesn't back off fast
 * enough under sustained failures. Exponential gives the upstream
 * system time to recover.
 *
 * WHY JITTER ON TOP: Without jitter, multiple clients that started
 * failing at the same time would all retry at the exact same moment
 * (thundering herd problem).
 */
function calculateBackoff(attempt) {
  const exponentialDelay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * 1000); // 0-1000ms random jitter
  return Math.min(exponentialDelay + jitter, MAX_RETRY_DELAY_MS);
}

/**
 * Pick a random User-Agent from the pool.
 */
function getRandomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

/**
 * Build request headers that mimic a real browser.
 *
 * WHY THESE SPECIFIC HEADERS:
 * - Accept: tells the server we want JSON (standard for API calls)
 * - Accept-Language: missing on most bot requests; its presence signals
 *   a real browser
 * - Accept-Encoding: standard browser header
 * - Connection: keep-alive is what browsers send
 * - User-Agent: rotated per request from our pool
 *
 * WHAT WE DON'T DO:
 * - No Cookie/session headers (Arbeitnow's API doesn't require them)
 * - No Referer (would be suspicious for an API call)
 * - No custom fingerprinting (JA3 is determined by Node's TLS stack,
 *   which we can't control without significant complexity)
 */
function buildHeaders() {
  return {
    'User-Agent': getRandomUserAgent(),
    'Accept': 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Connection': 'keep-alive',
  };
}

// --- Core fetch with retry ---

/**
 * Fetch a single API page with retries and exponential backoff.
 * Returns the parsed JSON data array, or null if all retries fail.
 */
async function fetchPageWithRetry(pageNum) {
  const url = `${API_BASE}?page=${pageNum}`;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      if (attempt > 0) {
        const backoff = calculateBackoff(attempt - 1);
        console.log(`[ingestion] Retry ${attempt}/${MAX_RETRIES} for page ${pageNum}, waiting ${backoff}ms`);
        await new Promise(resolve => setTimeout(resolve, backoff));
      }

      console.log(`[ingestion] Fetching page ${pageNum} (attempt ${attempt + 1}/${MAX_RETRIES + 1})`);

      const response = await fetch(url, {
        method: 'GET',
        headers: buildHeaders(),
        // Timeout: abort if the server doesn't respond in 15 seconds.
        // Without this, a hanging connection could block the entire run.
        signal: AbortSignal.timeout(15000),
      });

      // --- Handle HTTP error responses ---

      if (response.status === 429) {
        // Rate limited — this is the most important signal to handle.
        // Log it loudly, backoff, and retry.
        console.warn(`[ingestion] Rate limited (429) on page ${pageNum}`);
        circuitBreaker.onFailure();
        continue; // Will retry with exponential backoff
      }

      if (!response.ok) {
        console.warn(`[ingestion] HTTP ${response.status} on page ${pageNum}`);
        circuitBreaker.onFailure();
        continue;
      }

      // --- Parse response ---

      const json = await response.json();

      // Defensive check: API might return valid JSON but unexpected shape
      if (!json || !Array.isArray(json.data)) {
        console.warn(`[ingestion] Unexpected response shape on page ${pageNum}:`, typeof json);
        circuitBreaker.onFailure();
        continue;
      }

      // Success — reset circuit breaker failure tracking
      circuitBreaker.onSuccess();

      return json.data;

    } catch (err) {
      // Network errors, timeouts, JSON parse failures all land here
      console.error(`[ingestion] Error fetching page ${pageNum}:`, err.message);
      circuitBreaker.onFailure();

      if (attempt === MAX_RETRIES) {
        console.error(`[ingestion] All ${MAX_RETRIES + 1} attempts failed for page ${pageNum}`);
        return null;
      }
    }
  }

  return null;
}

// --- Main ingestion run ---

/**
 * Run a full ingestion cycle:
 * 1. Check circuit breaker
 * 2. Fetch pages sequentially with jitter between them
 * 3. Validate each page's data
 * 4. Store valid jobs, dead-letter invalid ones
 * 5. Return a summary of what happened
 */
async function runIngestion() {
  console.log('[ingestion] Starting ingestion run...');
  const startTime = Date.now();

  // --- Circuit breaker check ---
  if (!circuitBreaker.canRequest()) {
    const msg = 'Circuit breaker is OPEN — skipping ingestion run. Serving cached data.';
    console.warn(`[ingestion] ${msg}`);

    const result = {
      success: false,
      reason: msg,
      circuitBreaker: circuitBreaker.getStatus(),
      jobsInStore: store.getAllJobs().length,
    };
    store.setLastRunResult(result);
    return result;
  }

  let totalValid = 0;
  let totalInvalid = 0;
  let totalAdded = 0;
  let totalUpdated = 0;
  let pagesAttempted = 0;
  let pagesFailed = 0;

  for (let page = 1; page <= MAX_PAGES_PER_RUN; page++) {
    pagesAttempted++;

    // Check circuit breaker before each page (it might have tripped
    // during this run due to failures on earlier pages)
    if (!circuitBreaker.canRequest()) {
      console.warn('[ingestion] Circuit breaker tripped mid-run, stopping');
      break;
    }

    // Fetch with retry
    const rawJobs = await fetchPageWithRetry(page);

    if (rawJobs === null) {
      pagesFailed++;
      continue; // Move to next page — partial data is better than none
    }

    if (rawJobs.length === 0) {
      console.log(`[ingestion] Page ${page} returned 0 jobs — no more pages`);
      break; // No more data to fetch
    }

    // Validate
    const { valid, invalid } = validateJobs(rawJobs);
    totalValid += valid.length;
    totalInvalid += invalid.length;

    if (invalid.length > 0) {
      console.warn(`[ingestion] Page ${page}: ${invalid.length} jobs failed validation`);
      store.addDeadLetters(invalid);
    }

    // Store
    if (valid.length > 0) {
      const { added, updated } = store.addJobs(valid);
      totalAdded += added;
      totalUpdated += updated;
      console.log(`[ingestion] Page ${page}: ${added} new, ${updated} updated, ${invalid.length} invalid`);
    }

    // --- Jitter delay between pages ---
    // Don't delay after the last page (no next request to space out)
    if (page < MAX_PAGES_PER_RUN) {
      await randomDelay(MIN_PAGE_DELAY_MS, MAX_PAGE_DELAY_MS);
    }
  }

  const elapsed = Date.now() - startTime;

  const result = {
    success: pagesFailed < pagesAttempted, // At least one page succeeded
    durationMs: elapsed,
    pagesAttempted,
    pagesFailed,
    totalValid,
    totalInvalid,
    totalAdded,
    totalUpdated,
    jobsInStore: store.getAllJobs().length,
    circuitBreaker: circuitBreaker.getStatus(),
  };

  store.setLastRunResult(result);

  console.log(`[ingestion] Run complete in ${elapsed}ms:`, {
    pages: `${pagesAttempted - pagesFailed}/${pagesAttempted} succeeded`,
    jobs: `${totalAdded} new, ${totalUpdated} updated, ${totalInvalid} invalid`,
  });

  return result;
}

/**
 * Expose circuit breaker status for the server module.
 */
function getCircuitBreakerStatus() {
  return circuitBreaker.getStatus();
}

module.exports = { runIngestion, getCircuitBreakerStatus };
