/**
 * Video Downloader Backend Server (Node.js + Express + yt-dlp)
 * Uses JSON metadata inspection so formats from Pinterest, Instagram, etc.
 * are selected with safe fallbacks instead of failing on strict -f rules.
 */

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { execFile } = require('child_process');

const app = express();

// Required on Render so express-rate-limit reads the real client IP.
app.set('trust proxy', 1);

// Allowed browser origins (always lowercase, no trailing slash or repo path).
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

// Rate limit: max 15 resolve requests per minute per IP.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, 1 minute baad try karo.' },
});

app.use('/api/', apiLimiter);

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

function isAudioOnlyFormat(f) {
  return f.vcodec === 'none' && Boolean(f.acodec) && f.acodec !== 'none';
}

function isVideoFormat(f) {
  if (f.vcodec === 'none') return false;
  if (f.resolution === 'audio only') return false;
  const ext = String(f.ext || '').toLowerCase();
  const audioExts = new Set(['m4a', 'mp3', 'opus', 'ogg', 'aac', 'flac', 'wav']);
  if (audioExts.has(ext) && !f.height && !f.width) return false;
  return true;
}

// Use the shorter dimension so vertical videos (e.g. 720x1280) match 720p.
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
    const aM4a = String(a.ext || '').toLowerCase() === 'm4a' ? 1 : 0;
    const bM4a = String(b.ext || '').toLowerCase() === 'm4a' ? 1 : 0;
    if (bM4a !== aM4a) return bM4a - aM4a;
    return (Number(b.abr || b.tbr) || 0) - (Number(a.abr || a.tbr) || 0);
  });
}

/**
 * Pick the best playable direct media format from yt-dlp JSON info.
 *
 * @param {object} info - Parsed yt-dlp JSON metadata.
 * @param {string} quality - '1080p', '720p', or 'audio'.
 * @returns {{ format: object|null, hlsOnly: boolean, noAudio: boolean }}
 */
function pickBestFormat(info, quality) {
  const allFormats = (Array.isArray(info.formats) ? info.formats : []).filter((f) =>
    isHttpUrl(f && f.url)
  );

  // Some extractors populate top-level url instead of formats[].
  if (allFormats.length === 0 && isHttpUrl(info.url)) {
    const single = {
      url: info.url,
      ext: info.ext || 'mp4',
      protocol: info.protocol || '',
      format_id: info.format_id || 'direct',
      vcodec: info.vcodec,
      acodec: info.acodec,
      width: info.width,
      height: info.height,
    };
    return {
      format: single,
      hlsOnly: isHlsFormat(single),
      noAudio: quality === 'audio' && single.acodec === 'none',
    };
  }

  if (quality === 'audio') {
    const directAudioOnly = sortByBestAudio(
      allFormats.filter((f) => isDirectFormat(f) && isAudioOnlyFormat(f))
    );
    if (directAudioOnly.length) return { format: directAudioOnly[0], hlsOnly: false, noAudio: false };

    const directWithAudio = sortByBestAudio(
      allFormats.filter((f) => isDirectFormat(f) && f.acodec && f.acodec !== 'none')
    );
    if (directWithAudio.length) return { format: directWithAudio[0], hlsOnly: false, noAudio: false };

    // Fallback: combined direct video where audio codec metadata was omitted.
    const directUnknownAudio = sortByBestQuality(
      allFormats.filter((f) => isDirectFormat(f) && isVideoFormat(f) && f.acodec !== 'none')
    );
    if (directUnknownAudio.length) return { format: directUnknownAudio[0], hlsOnly: false, noAudio: false };

    const hasAnyHlsAudio = allFormats.some((f) => isHlsFormat(f) && f.acodec !== 'none');
    return { format: null, hlsOnly: hasAnyHlsAudio, noAudio: !hasAnyHlsAudio };
  }

  const maxSize = quality === '720p' ? 720 : 1080;
  const pickFromPool = (pool) => {
    const capped = pool.filter((f) => {
      const sz = getQualitySize(f);
      return sz === 0 || sz <= maxSize;
    });
    const sorted = sortByBestQuality(capped.length ? capped : pool);
    return sorted[0] || null;
  };

  const directVideos = allFormats.filter((f) => isDirectFormat(f) && isVideoFormat(f));
  const candidates = [
    directVideos.filter((f) => isMp4Format(f) && f.acodec !== 'none'),
    directVideos.filter((f) => f.acodec !== 'none'),
    directVideos.filter((f) => isMp4Format(f)),
    directVideos,
  ];

  for (const pool of candidates) {
    if (pool.length) {
      return { format: pickFromPool(pool), hlsOnly: false, noAudio: false };
    }
  }

  const hasHlsVideo = allFormats.some((f) => isHlsFormat(f) && isVideoFormat(f));
  return { format: null, hlsOnly: hasHlsVideo, noAudio: false };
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

// Health check & wake-up ping endpoint.
app.get('/', (_req, res) => {
  res.json({ ok: true, message: 'Video Downloader Backend is running!' });
});

// Main resolver endpoint.
app.post('/api/resolve', (req, res) => {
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
      { timeout: 30000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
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

        const { format, hlsOnly, noAudio } = pickBestFormat(info, reqQuality);
        if (!format || !isHttpUrl(format.url)) {
          console.error('Available formats:', summarizeFormats(info.formats));
          if (hlsOnly) {
            return res.status(422).json({
              error: 'This pin only provides HLS (.m3u8) streaming, not a direct MP4 file.',
            });
          }
          if (noAudio) {
            return res.status(422).json({
              error: 'This video has no audio track available.',
            });
          }
          return res.status(422).json({
            error: 'No direct playable video format found for this link.',
          });
        }

        const ext = format.ext || (reqQuality === 'audio' ? 'm4a' : 'mp4');
        const isSilent = format.acodec === 'none' && reqQuality !== 'audio';
        return res.json({
          downloadUrl: format.url,
          title: sanitizeTitle(info.title),
          type: 'video',
          formatId: format.format_id || null,
          hasAudio: !isSilent,
          filename: buildSafeFilename(format.format_id, ext, reqQuality),
        });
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