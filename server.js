/**
 * Video Downloader Backend Server (Node.js + Express + yt-dlp)
 * Configured with strict CORS allowlist for Pikapipikachuu GitHub Pages
 * and per-IP rate limiting for safe free-tier hosting on Render.
 */

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { execFile } = require('child_process');

const app = express();

// Required on Render (and similar hosts) so rate-limit reads the real client IP
// from the X-Forwarded-For header without throwing proxy warnings.
app.set('trust proxy', 1);

/**
 * Allowed browser origins (always lowercase, because browsers normalize
 * the hostname inside the Origin header to lowercase per the URL spec).
 * Do NOT include the repository name or trailing slash here.
 */
const ALLOWED_ORIGINS = new Set([
  'https://pikapipikachuu.github.io',
]);

// CORS configuration: allow requests from your live GitHub Pages site
// and allow non-browser checks (such as Render health pings without an Origin header).
const corsOptions = {
  origin(origin, callback) {
    if (!origin) {
      return callback(null, true);
    }
    const normalizedOrigin = origin.trim().toLowerCase();
    if (ALLOWED_ORIGINS.has(normalizedOrigin)) {
      return callback(null, true);
    }
    // Reject disallowed browser origins cleanly without throwing a 500 error.
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type'],
  maxAge: 86400, // Cache preflight response for 24 hours
};

// Apply CORS and a small JSON body limit to avoid oversized payload abuse.
app.use(cors(corsOptions));
app.use(express.json({ limit: '16kb' }));

// Handle invalid JSON bodies gracefully instead of exposing stack traces.
app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body' });
  }
  return next(err);
});

// Rate limiter for /api/ routes: max 15 video resolve requests per minute per IP.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, 1 minute baad try karo.' },
});

app.use('/api/', apiLimiter);

/**
 * Validate that a user-provided URL is a well-formed public http/https link
 * (blocks local/internal addresses to prevent basic SSRF misuse).
 *
 * @param {string} rawUrl - The URL submitted by the client.
 * @returns {string|null} Normalized URL string, or null if invalid/unsafe.
 */
function sanitizePublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return null;
    }

    return parsed.href;
  } catch (_err) {
    return null;
  }
}

/**
 * Map requested quality option to a yt-dlp format selector string.
 *
 * @param {string} quality - Requested quality ('audio', '720p', or '1080p').
 * @returns {string} yt-dlp format expression.
 */
function getFormatSelector(quality) {
  if (quality === 'audio') {
    return 'bestaudio[ext=m4a]/bestaudio';
  }
  if (quality === '720p') {
    return 'best[height<=720][ext=mp4]/best[ext=mp4]/best';
  }
  return 'best[ext=mp4]/best';
}

// Health check & silent wake-up endpoint (used by the frontend on page load).
app.get('/', (_req, res) => {
  res.json({ ok: true, message: 'Video Downloader Backend is running!' });
});

// Main resolver endpoint: extracts a direct media URL using yt-dlp.
app.post('/api/resolve', (req, res) => {
  try {
    const { url, quality } = req.body || {};
    const safeUrl = sanitizePublicUrl(url);

    if (!safeUrl) {
      return res.status(400).json({ error: 'Valid public http/https URL is required' });
    }

    const format = getFormatSelector(quality);
    // '--' prevents yt-dlp from interpreting any URL characters as CLI flags.
    const args = ['-f', format, '-g', '--no-playlist', '--', safeUrl];

    execFile(
      'yt-dlp',
      args,
      { timeout: 25000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const output = (stdout || '').trim();
        if (err || !output) {
          console.error('yt-dlp error:', (stderr || err?.message || '').slice(0, 300));
          return res.status(500).json({
            error: 'Could not extract video link',
            details: (stderr || err?.message || '').slice(0, 200),
          });
        }

        const downloadUrl = output.split('\n')[0].trim();
        if (!/^https?:\/\//i.test(downloadUrl)) {
          return res.status(500).json({ error: 'Resolved link is invalid' });
        }

        return res.json({
          downloadUrl,
          title: 'Downloaded Video',
          type: 'video',
        });
      }
    );
  } catch (err) {
    console.error('Resolve route error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Fallback handler for unknown routes.
app.use((_req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// Start server on Render's assigned PORT (or 4000 locally).
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Video Downloader server running on port ${PORT}`);
});