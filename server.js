/**
 * Video Downloader Backend Server (Node.js + Express + yt-dlp + ffmpeg)
 * - Returns direct CDN links immediately when available.
 * - Falls back to merging split/HLS (.m3u8) video + audio via yt-dlp + ffmpeg
 *   into a short-lived temp file served over /api/file/:id.
 */

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const app = express();

// Required on Render so express-rate-limit and req.protocol reflect the proxy.
app.set('trust proxy', 1);

// Allowed browser origins (lowercase, no trailing slash or repo path).
const ALLOWED_ORIGINS = new Set([
  'https://pikapipikachuu.github.io',
]);

const corsOptions = {
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.has(origin.trim().toLowerCase())) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type'],
  maxAge: 86400,
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '16kb' }));

app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body' });
  }
  return next(err);
});

// Rate limits (stricter on resolve/merge jobs; softer on media range requests).
const resolveLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, 1 minute baad try karo.' },
});

const fileLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many file requests, please wait a moment.' },
});

// Temporary cache settings sized for Render free-tier memory/disk.
const CACHE_DIR = path.join(os.tmpdir(), 'video-dl-cache');
const FILE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHED_FILES = 8;
const MAX_FILE_BYTES = 80 * 1024 * 1024;
const MAX_TOTAL_CACHE_BYTES = 200 * 1024 * 1024;
const MAX_CONCURRENT_MERGES = 2;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_FORMAT_ID = /^[a-zA-Z0-9._-]+$/;

const fileCache = new Map();
let activeMerges = 0;

fs.mkdirSync(CACHE_DIR, { recursive: true });
clearOrphanedTempFiles();

function clearOrphanedTempFiles() {
  try {
    for (const name of fs.readdirSync(CACHE_DIR)) {
      fs.rmSync(path.join(CACHE_DIR, name), { force: true });
    }
  } catch (_err) {
    // Ignore startup cleanup errors.
  }
}

function cleanupJobFiles(id) {
  try {
    for (const name of fs.readdirSync(CACHE_DIR)) {
      if (name.startsWith(`${id}.`)) {
        fs.rmSync(path.join(CACHE_DIR, name), { force: true });
      }
    }
  } catch (_err) {
    // Ignore cleanup errors.
  }
}

function deleteCacheEntry(id) {
  const entry = fileCache.get(id);
  fileCache.delete(id);
  if (entry && entry.filePath) {
    try {
      fs.rmSync(entry.filePath, { force: true });
    } catch (_err) {
      // Ignore unlink errors.
    }
  }
}

function cleanupExpiredCache() {
  const now = Date.now();
  for (const [id, entry] of fileCache.entries()) {
    if (now - entry.createdAt > FILE_TTL_MS || !fs.existsSync(entry.filePath)) {
      deleteCacheEntry(id);
    }
  }
}

function enforceCacheLimit() {
  cleanupExpiredCache();
  let totalBytes = 0;
  for (const entry of fileCache.values()) totalBytes += entry.size;

  while (fileCache.size >= MAX_CACHED_FILES || totalBytes > MAX_TOTAL_CACHE_BYTES) {
    const oldestKey = fileCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = fileCache.get(oldestKey);
    totalBytes -= oldest ? oldest.size : 0;
    deleteCacheEntry(oldestKey);
  }
}

setInterval(cleanupExpiredCache, 60 * 1000).unref();

function getPublicBaseUrl(req) {
  if (process.env.RENDER_EXTERNAL_URL) {
    return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, '');
  }
  const proto = req.protocol === 'https' ? 'https' : 'http';
  return `${proto}://${req.get('host')}`;
}

/**
 * Validate a public http/https URL and block local/private hosts.
 *
 * @param {string} rawUrl
 * @returns {string|null}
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

function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

function isHlsFormat(f) {
  const proto = String(f.protocol || '').toLowerCase();
  const url = String(f.url || '').toLowerCase();
  return proto.includes('m3u8') || /\.m3u8(\?|$)/i.test(url);
}

function isDirectFormat(f) {
  if (!isHttpUrl(f.url) || isHlsFormat(f)) return false;
  const proto = String(f.protocol || '').toLowerCase();
  return !proto || proto === 'https' || proto === 'http';
}

function isMp4Format(f) {
  const ext = String(f.ext || '').toLowerCase();
  return ext === 'mp4' || /\.mp4(\?|$)/i.test(String(f.url || ''));
}

// Pinterest HLS audio streams sometimes omit acodec metadata (shown as '?').
function isAudioOnlyFormat(f) {
  return f.vcodec === 'none' && f.acodec !== 'none';
}

function isVideoFormat(f) {
  if (f.vcodec === 'none') return false;
  if (f.resolution === 'audio only') return false;
  const ext = String(f.ext || '').toLowerCase();
  const audioExts = new Set(['m4a', 'mp3', 'opus', 'ogg', 'aac', 'flac', 'wav']);
  if (audioExts.has(ext) && !f.height && !f.width) return false;
  return true;
}

// Use shorter side so vertical videos (e.g. 720x1280) match 720p.
function getQualitySize(f) {
  const w = Number(f.width) || 0;
  const h = Number(f.height) || 0;
  if (w > 0 && h > 0) return Math.min(w, h);
  return h || w || 0;
}

function sortByBestQuality(list) {
  return [...list].sort((a, b) => {
    const qDiff = getQualitySize(b) - getQualitySize(a);
    if (qDiff !== 0) return qDiff;
    return (Number(b.tbr) || 0) - (Number(a.tbr) || 0);
  });
}

function sortByBestAudio(list) {
  return [...list].sort((a, b) => {
    const aKnown = a.acodec && a.acodec !== 'none' ? 1 : 0;
    const bKnown = b.acodec && b.acodec !== 'none' ? 1 : 0;
    if (bKnown !== aKnown) return bKnown - aKnown;

    const aM4a = String(a.ext || '').toLowerCase() === 'm4a' ? 1 : 0;
    const bM4a = String(b.ext || '').toLowerCase() === 'm4a' ? 1 : 0;
    if (bM4a !== aM4a) return bM4a - aM4a;

    return (Number(b.abr || b.tbr) || 0) - (Number(a.abr || a.tbr) || 0);
  });
}

function pickWithinQuality(pool, quality) {
  const maxSize = quality === '720p' ? 720 : 1080;
  const capped = pool.filter((f) => {
    const sz = getQualitySize(f);
    return sz === 0 || sz <= maxSize;
  });
  return sortByBestQuality(capped.length ? capped : pool)[0] || null;
}

function getAllHttpFormats(info) {
  const list = (Array.isArray(info.formats) ? info.formats : []).filter((f) =>
    isHttpUrl(f && f.url)
  );
  if (list.length === 0 && isHttpUrl(info.url)) {
    list.push({
      url: info.url,
      ext: info.ext || 'mp4',
      protocol: info.protocol || '',
      format_id: info.format_id || 'direct',
      vcodec: info.vcodec,
      acodec: info.acodec,
      width: info.width,
      height: info.height,
    });
  }
  return list;
}

/**
 * Step 1: Return a direct progressive URL when audio+video are already combined.
 */
function pickDirectFormat(info, quality) {
  const allFormats = getAllHttpFormats(info);

  if (quality === 'audio') {
    const directAudioOnly = sortByBestAudio(
      allFormats.filter((f) => isDirectFormat(f) && isAudioOnlyFormat(f))
    );
    if (directAudioOnly.length) return directAudioOnly[0];

    const directWithAudio = sortByBestAudio(
      allFormats.filter((f) => isDirectFormat(f) && f.acodec && f.acodec !== 'none')
    );
    return directWithAudio[0] || null;
  }

  const directVideos = allFormats.filter((f) => isDirectFormat(f) && isVideoFormat(f));
  const combinedMp4 = directVideos.filter((f) => isMp4Format(f) && f.acodec && f.acodec !== 'none');
  if (combinedMp4.length) return pickWithinQuality(combinedMp4, quality);

  const combinedAny = directVideos.filter((f) => f.acodec && f.acodec !== 'none');
  if (combinedAny.length) return pickWithinQuality(combinedAny, quality);

  return null;
}

/**
 * Step 2: Build a yt-dlp merge/remux plan for HLS (.m3u8) or split video+audio streams.
 */
function pickMergePlan(info, quality) {
  const allFormats = getAllHttpFormats(info);
  const safeFormats = allFormats.filter((f) => SAFE_FORMAT_ID.test(String(f.format_id || '')));

  if (quality === 'audio') {
    const audioOnly = sortByBestAudio(safeFormats.filter((f) => isAudioOnlyFormat(f)));
    if (audioOnly.length) {
      return { formatExpr: audioOnly[0].format_id, formatId: audioOnly[0].format_id, hasAudio: true, isAudio: true };
    }
    const withAudio = sortByBestAudio(safeFormats.filter((f) => f.acodec && f.acodec !== 'none'));
    if (withAudio.length) {
      return { formatExpr: withAudio[0].format_id, formatId: withAudio[0].format_id, hasAudio: true, isAudio: true };
    }
    return null;
  }

  const videos = safeFormats.filter((f) => isVideoFormat(f));
  if (!videos.length) return null;

  const mp4Videos = videos.filter((f) => isMp4Format(f));
  const bestVideo = pickWithinQuality(mp4Videos.length ? mp4Videos : videos, quality);
  if (!bestVideo) return null;

  if (bestVideo.acodec === 'none') {
    const audios = sortByBestAudio(safeFormats.filter((f) => isAudioOnlyFormat(f)));
    if (audios.length) {
      return {
        formatExpr: `${bestVideo.format_id}+${audios[0].format_id}`,
        formatId: `${bestVideo.format_id}+${audios[0].format_id}`,
        hasAudio: true,
        isAudio: false,
      };
    }
  }

  return {
    formatExpr: bestVideo.format_id,
    formatId: bestVideo.format_id,
    hasAudio: bestVideo.acodec !== 'none',
    isAudio: false,
  };
}

function summarizeFormats(formats) {
  return (Array.isArray(formats) ? formats : [])
    .slice(0, 12)
    .map(
      (f) =>
        `${f.format_id || '?'}:${f.ext || '?'}:${f.width || '?'}x${f.height || '?'}:v=${f.vcodec || '?'}:a=${f.acodec || '?'}:p=${f.protocol || '?'}`
    )
    .join(' | ');
}

function sanitizeTitle(title) {
  const clean = String(title || '').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 120) : 'Downloaded Video';
}

function buildSafeFilename(formatId, ext, quality) {
  const safeExt = /^[a-z0-9]{2,5}$/i.test(String(ext || ''))
    ? String(ext).toLowerCase()
    : 'mp4';
  const safeTag = String(quality || 'video').replace(/[^a-z0-9]/gi, '').slice(0, 10) || 'video';
  const safeId = String(formatId || 'dl').replace(/[^a-z0-9_-]/gi, '').slice(0, 16) || 'dl';
  return `video-${safeTag}-${safeId}-${Date.now()}.${safeExt}`;
}

function findCompletedOutput(id) {
  const ignoredExts = new Set(['.part', '.ytdl', '.temp', '.tmp']);
  const candidates = fs
    .readdirSync(CACHE_DIR)
    .filter((name) => name.startsWith(`${id}.`))
    .filter((name) => !ignoredExts.has(path.extname(name).toLowerCase()))
    .map((name) => path.join(CACHE_DIR, name))
    .filter((fullPath) => {
      try {
        return fs.statSync(fullPath).isFile();
      } catch (_err) {
        return false;
      }
    });
  return candidates[0] || null;
}

function downloadAndMergeMedia({ safeUrl, plan, quality }) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const outputTemplate = path.join(CACHE_DIR, `${id}.%(ext)s`);

    const args = plan.isAudio
      ? [
          '-f', plan.formatExpr,
          '-x',
          '--audio-format', 'mp3',
          '--concurrent-fragments', '4',
          '--no-playlist',
          '--no-warnings',
          '--max-filesize', '80M',
          '-o', outputTemplate,
          '--', safeUrl,
        ]
      : [
          '-f', plan.formatExpr,
          '--merge-output-format', 'mp4',
          '--remux-video', 'mp4',
          '--concurrent-fragments', '4',
          '--no-playlist',
          '--no-warnings',
          '--max-filesize', '80M',
          '-o', outputTemplate,
          '--', safeUrl,
        ];

    execFile(
      'yt-dlp',
      args,
      { timeout: 40000, maxBuffer: 4 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (err) {
          cleanupJobFiles(id);
          return reject(new Error((stderr || err.message || 'Merge failed').slice(0, 300)));
        }

        const outputPath = findCompletedOutput(id);
        if (!outputPath) {
          cleanupJobFiles(id);
          return reject(new Error('Output file was not created'));
        }

        let stat;
        try {
          stat = fs.statSync(outputPath);
        } catch (_statErr) {
          cleanupJobFiles(id);
          return reject(new Error('Output file missing'));
        }

        if (!stat.size || stat.size > MAX_FILE_BYTES) {
          cleanupJobFiles(id);
          return reject(new Error('Video file is empty or larger than 80 MB limit'));
        }

        // Remove any leftover sidecar/fragment files for this job.
        try {
          for (const name of fs.readdirSync(CACHE_DIR)) {
            const full = path.join(CACHE_DIR, name);
            if (name.startsWith(`${id}.`) && full !== outputPath) {
              fs.rmSync(full, { force: true });
            }
          }
        } catch (_err) {
          // Ignore leftover cleanup errors.
        }

        const ext = path.extname(outputPath).replace('.', '').toLowerCase() || (plan.isAudio ? 'mp3' : 'mp4');
        const mimeType =
          ext === 'mp3'
            ? 'audio/mpeg'
            : ext === 'm4a'
            ? 'audio/mp4'
            : ext === 'webm'
            ? 'video/webm'
            : 'video/mp4';

        enforceCacheLimit();
        const filename = buildSafeFilename(plan.formatId, ext, quality);
        fileCache.set(id, {
          filePath: outputPath,
          filename,
          mimeType,
          size: stat.size,
          createdAt: Date.now(),
        });

        return resolve({ id, filename, ext });
      }
    );
  });
}

// Health check & wake-up ping endpoint.
app.get('/', (_req, res) => {
  res.json({ ok: true, message: 'Video Downloader Backend is running!' });
});

// Serves short-lived merged media files (supports HTTP Range for video preview).
app.get('/api/file/:id', fileLimiter, (req, res) => {
  const id = String(req.params.id || '');
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid file id' });
  }

  const entry = fileCache.get(id);
  if (!entry || Date.now() - entry.createdAt > FILE_TTL_MS || !fs.existsSync(entry.filePath)) {
    if (entry) deleteCacheEntry(id);
    return res.status(404).json({ error: 'File expired — please fetch the link again.' });
  }

  res.setHeader('Content-Type', entry.mimeType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('Content-Disposition', `inline; filename="${entry.filename}"`);

  return res.sendFile(entry.filePath, (err) => {
    if (err && !res.headersSent) {
      res.status(500).json({ error: 'Could not send file' });
    }
  });
});

// Main resolver endpoint.
app.post('/api/resolve', resolveLimiter, (req, res) => {
  try {
    const { url, quality } = req.body || {};
    const safeUrl = sanitizePublicUrl(url);

    if (!safeUrl) {
      return res.status(400).json({ error: 'Valid public http/https URL is required' });
    }

    const reqQuality = ['audio', '720p', '1080p'].includes(quality) ? quality : '1080p';
    const args = ['--dump-single-json', '--no-playlist', '--no-warnings', '--', safeUrl];

    execFile(
      'yt-dlp',
      args,
      { timeout: 22000, maxBuffer: 10 * 1024 * 1024 },
      async (err, stdout, stderr) => {
        const output = (stdout || '').trim();
        if (err || !output) {
          console.error('yt-dlp error:', (stderr || err?.message || '').slice(0, 400));
          return res.status(500).json({
            error: 'Could not extract video link (may be private, image-only, or unsupported)',
            details: (stderr || err?.message || '').slice(0, 200),
          });
        }

        let info;
        try {
          info = JSON.parse(output);
        } catch (_parseErr) {
          console.error('yt-dlp JSON parse error');
          return res.status(500).json({ error: 'Could not parse video metadata' });
        }

        // Fast path: combined direct MP4/audio URL (no server disk/CPU used).
        const direct = pickDirectFormat(info, reqQuality);
        if (direct && isHttpUrl(direct.url)) {
          const ext = direct.ext || (reqQuality === 'audio' ? 'm4a' : 'mp4');
          return res.json({
            downloadUrl: direct.url,
            title: sanitizeTitle(info.title),
            type: 'video',
            formatId: direct.format_id || null,
            hasAudio: true,
            filename: buildSafeFilename(direct.format_id, ext, reqQuality),
          });
        }

        // Fallback: merge HLS (.m3u8) or split video+audio streams into a temp file.
        const plan = pickMergePlan(info, reqQuality);
        if (!plan) {
          console.error('Available formats:', summarizeFormats(info.formats));
          return res.status(422).json({
            error:
              reqQuality === 'audio'
                ? 'This video has no audio track available.'
                : 'No playable video format found for this link.',
          });
        }

        if (activeMerges >= MAX_CONCURRENT_MERGES) {
          return res.status(503).json({
            error: 'Server is busy processing another video — try again in a few seconds.',
          });
        }

        activeMerges += 1;
        try {
          const saved = await downloadAndMergeMedia({ safeUrl, plan, quality: reqQuality });
          const baseUrl = getPublicBaseUrl(req);
          return res.json({
            downloadUrl: `${baseUrl}/api/file/${saved.id}`,
            title: sanitizeTitle(info.title),
            type: 'video',
            formatId: plan.formatId,
            hasAudio: plan.hasAudio,
            filename: saved.filename,
          });
        } catch (mergeErr) {
          console.error('yt-dlp merge error:', mergeErr.message);
          console.error('Available formats:', summarizeFormats(info.formats));
          const isSizeErr = /larger than 80 MB|max-filesize/i.test(mergeErr.message);
          return res.status(isSizeErr ? 413 : 500).json({
            error: isSizeErr
              ? 'Video is larger than the 80 MB limit.'
              : 'Could not merge video and audio for this link.',
          });
        } finally {
          activeMerges = Math.max(0, activeMerges - 1);
        }
      }
    );
  } catch (err) {
    console.error('Resolve route error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Video Downloader server running on port ${PORT}`);
});