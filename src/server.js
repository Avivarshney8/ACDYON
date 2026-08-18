// server.js — Express app: API routes + plain HTML display page
//
// ROUTES:
//   GET  /           — Plain HTML table of jobs (internal-tool aesthetic)
//   GET  /api/jobs   — JSON endpoint, paginated
//   GET  /api/status — Ingestion status, circuit breaker state, dead letters
//   POST /api/ingest — Trigger on-demand ingestion

const express = require('express');
const store = require('./store');
const { startScheduler, runNow } = require('./scheduler');
const { getCircuitBreakerStatus } = require('./ingestion');

const app = express();
const PORT = process.env.PORT || 3000;

// --- JSON API Routes ---

/**
 * GET /api/jobs — Return stored jobs as paginated JSON.
 * Query params: ?page=1&limit=20
 */
app.get('/api/jobs', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));

  const result = store.getJobsPage(page, limit);
  res.json(result);
});

/**
 * GET /api/status — System status for monitoring.
 * Shows: job count, last run result, circuit breaker state, recent dead letters.
 */
app.get('/api/status', (req, res) => {
  const stats = store.getStats();
  const circuitBreaker = getCircuitBreakerStatus();

  res.json({
    ...stats,
    circuitBreaker,
    uptime: process.uptime(),
  });
});

/**
 * POST /api/ingest — Trigger an on-demand ingestion run.
 * Returns the run result when complete.
 * Useful for demos and testing — you don't have to wait for the cron.
 */
app.post('/api/ingest', async (req, res) => {
  try {
    const result = await runNow();
    res.json(result);
  } catch (err) {
    console.error('[server] On-demand ingestion failed:', err.message);
    res.status(500).json({ error: 'Ingestion failed', message: err.message });
  }
});

// --- HTML Display Page ---

/**
 * GET / — Plain HTML table listing all jobs.
 *
 * DESIGN INTENT: This is deliberately plain. Per the brief:
 * "It should look like an internal tool a real engineer threw together"
 * — no gradients, no glassmorphism, no animations.
 * System fonts, basic spacing, alternating row colors.
 */
app.get('/', (req, res) => {
  const jobs = store.getAllJobs();
  const stats = store.getStats();

  // Format a Unix timestamp (seconds) into a readable date
  const formatDate = (ts) => {
    if (!ts) return '—';
    return new Date(ts * 1000).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };

  // Escape HTML to prevent XSS from job data
  const esc = (str) => {
    if (typeof str !== 'string') return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  };

  const jobRows = jobs.map((job, i) => `
    <tr${i % 2 === 1 ? ' class="alt"' : ''}>
      <td><a href="${esc(job.url)}" target="_blank" rel="noopener">${esc(job.title)}</a></td>
      <td>${esc(job.company_name)}</td>
      <td>${esc(job.location) || '—'}</td>
      <td>${job.remote ? '✓' : ''}</td>
      <td>${job.tags.map(t => esc(t)).join(', ') || '—'}</td>
      <td>${formatDate(job.created_at)}</td>
    </tr>
  `).join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Job Ingestion Pipeline — Status</title>
  <style>
    /* Internal-tool aesthetic: system fonts, no framework, no decoration */
    * { margin: 0; padding: 0; box-sizing: border-box; }

    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      font-size: 14px;
      line-height: 1.5;
      color: #1a1a1a;
      background: #fafafa;
      padding: 24px;
      max-width: 1100px;
      margin: 0 auto;
    }

    h1 {
      font-size: 18px;
      font-weight: 600;
      margin-bottom: 4px;
    }

    .meta {
      font-size: 13px;
      color: #666;
      margin-bottom: 16px;
    }

    .meta span { margin-right: 16px; }

    table {
      width: 100%;
      border-collapse: collapse;
      background: #fff;
      border: 1px solid #e0e0e0;
    }

    th, td {
      padding: 8px 12px;
      text-align: left;
      border-bottom: 1px solid #eee;
    }

    th {
      background: #f5f5f5;
      font-weight: 600;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: #555;
      border-bottom: 2px solid #ddd;
    }

    tr.alt { background: #fafafa; }

    a { color: #0066cc; text-decoration: none; }
    a:hover { text-decoration: underline; }

    .empty {
      padding: 40px;
      text-align: center;
      color: #999;
    }

    .actions {
      margin-bottom: 16px;
    }

    button {
      font-family: inherit;
      font-size: 13px;
      padding: 6px 14px;
      border: 1px solid #ccc;
      background: #fff;
      border-radius: 4px;
      cursor: pointer;
    }

    button:hover { background: #f0f0f0; }

    #ingest-result {
      font-size: 13px;
      color: #666;
      margin-left: 12px;
    }
  </style>
</head>
<body>
  <h1>Job Ingestion Pipeline</h1>
  <div class="meta">
    <span>${stats.jobCount} jobs</span>
    <span>Last updated: ${stats.lastUpdated || 'never'}</span>
    <span>Dead letters: ${stats.deadLetterCount}</span>
  </div>

  <div class="actions">
    <button onclick="triggerIngest()">Trigger Ingestion</button>
    <span id="ingest-result"></span>
  </div>

  ${jobs.length === 0
    ? '<div class="empty">No jobs ingested yet. Click "Trigger Ingestion" or wait for the scheduled run.</div>'
    : `<table>
      <thead>
        <tr>
          <th>Title</th>
          <th>Company</th>
          <th>Location</th>
          <th>Remote</th>
          <th>Tags</th>
          <th>Posted</th>
        </tr>
      </thead>
      <tbody>${jobRows}</tbody>
    </table>`
  }

  <script>
    async function triggerIngest() {
      const el = document.getElementById('ingest-result');
      el.textContent = 'Running...';
      try {
        const res = await fetch('/api/ingest', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          el.textContent = 'Done — ' + data.totalAdded + ' new, ' + data.totalUpdated + ' updated. Refreshing...';
          setTimeout(() => location.reload(), 1000);
        } else {
          el.textContent = 'Failed: ' + (data.reason || 'unknown error');
        }
      } catch (err) {
        el.textContent = 'Error: ' + err.message;
      }
    }
  </script>
</body>
</html>`;

  res.send(html);
});

// --- Start ---

app.listen(PORT, () => {
  console.log(`[server] Listening on port ${PORT}`);
  console.log(`[server] Open http://localhost:${PORT} for the job listing`);
  console.log(`[server] API: GET /api/jobs, GET /api/status, POST /api/ingest`);

  // Start the cron scheduler after the server is listening
  startScheduler();
});
