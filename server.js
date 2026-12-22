const express = require('express');
const cors = require('cors');
const { execFile } = require('child_process');

const app = express();
app.use(cors());
app.use(express.json());

app.get('/', (_req, res) => {
  res.json({ ok: true, message: 'CozyDrop Backend is running!' });
});

app.post('/api/resolve', (req, res) => {
  const { url, quality } = req.body || {};
  if (!url || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: 'Valid URL is required' });
  }

  const format =
    quality === 'audio'
      ? 'bestaudio[ext=m4a]/bestaudio'
      : quality === '720p'
      ? 'best[height<=720][ext=mp4]/best[ext=mp4]/best'
      : 'best[ext=mp4]/best';

  const args = ['-f', format, '-g', '--no-playlist', url];

  execFile('yt-dlp', args, { timeout: 25000 }, (err, stdout, stderr) => {
    if (err || !stdout.trim()) {
      return res.status(500).json({
        error: 'Could not extract video link',
        details: (stderr || err?.message || '').slice(0, 300),
      });
    }

    const downloadUrl = stdout.trim().split('\n')[0];
    res.json({
      downloadUrl,
      title: 'Downloaded Video',
      type: 'video',
    });
  });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

