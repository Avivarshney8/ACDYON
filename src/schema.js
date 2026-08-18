// schema.js — Hand-written schema validation for Arbeitnow job objects
//
// WHY HAND-WRITTEN (no Joi, Zod, or ajv):
// 1. Three fewer dependencies to explain in an interview
// 2. The schema is small (6 fields) — a library would be overkill
// 3. You can read every validation rule in 30 seconds
//
// WHAT THIS DOES:
// Takes an array of raw job objects from the API response and splits them
// into { valid: [...], invalid: [...] }. Invalid entries include the
// reason they failed, so we can log them (dead-letter pattern).
//
// WHY VALIDATION MATTERS:
// If the upstream API changes its response shape overnight (renames a
// field, changes a type), we catch it here instead of silently storing
// garbage. The dead-letter log makes the breakage visible.

/**
 * Validate a single job object against our expected schema.
 * Returns { ok: true, job } or { ok: false, reason, raw }.
 */
function validateJob(raw) {
  // --- Required string fields ---
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: 'Not an object', raw };
  }

  if (typeof raw.slug !== 'string' || raw.slug.length === 0) {
    return { ok: false, reason: 'Missing or invalid "slug" (expected non-empty string)', raw };
  }

  if (typeof raw.title !== 'string' || raw.title.length === 0) {
    return { ok: false, reason: 'Missing or invalid "title" (expected non-empty string)', raw };
  }

  if (typeof raw.company_name !== 'string' || raw.company_name.length === 0) {
    return { ok: false, reason: 'Missing or invalid "company_name" (expected non-empty string)', raw };
  }

  // --- Required numeric field ---
  // created_at is a Unix timestamp in seconds
  if (typeof raw.created_at !== 'number' || raw.created_at <= 0) {
    return { ok: false, reason: 'Missing or invalid "created_at" (expected positive number)', raw };
  }

  // --- Build a clean job object with only the fields we care about ---
  // This is intentional: we don't store the full API response.
  // Stripping unknown fields means upstream additions won't bloat our store.
  const job = {
    slug: raw.slug,
    title: raw.title,
    company_name: raw.company_name,
    location: typeof raw.location === 'string' ? raw.location : '',
    remote: typeof raw.remote === 'boolean' ? raw.remote : false,
    url: typeof raw.url === 'string' ? raw.url : '',
    tags: Array.isArray(raw.tags) ? raw.tags.filter(t => typeof t === 'string') : [],
    job_types: Array.isArray(raw.job_types) ? raw.job_types.filter(t => typeof t === 'string') : [],
    created_at: raw.created_at,
  };

  return { ok: true, job };
}

/**
 * Validate an array of raw job objects.
 * Returns { valid: [cleanJob, ...], invalid: [{ reason, raw }, ...] }
 */
function validateJobs(rawJobs) {
  const valid = [];
  const invalid = [];

  if (!Array.isArray(rawJobs)) {
    // Entire response is malformed — nothing is valid
    invalid.push({ reason: 'Response data is not an array', raw: rawJobs });
    return { valid, invalid };
  }

  for (const raw of rawJobs) {
    const result = validateJob(raw);
    if (result.ok) {
      valid.push(result.job);
    } else {
      invalid.push({ reason: result.reason, raw: result.raw });
    }
  }

  return { valid, invalid };
}

module.exports = { validateJobs, validateJob };
