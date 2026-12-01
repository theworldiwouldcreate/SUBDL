const express = require('express');
const AdmZip = require('adm-zip');

const app = express();
const PORT = process.env.PORT || 3000;
const SUBDL_API_KEY = process.env.SUBDL_API_KEY;
const LANGUAGES = (process.env.LANGUAGES || 'EN').toUpperCase(); // e.g., EN,HI,TE

// CORS headers required by Stremio
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  next();
});

const manifest = {
  id: 'org.private.subdl',
  version: '1.0.0',
  name: 'SubDL Private',
  description: 'Self-hosted SubDL subtitle addon',
  resources: ['subtitles'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: []
};

app.get('/', (req, res) => {
  res.send('SubDL Private Addon is running. Install /manifest.json in Stremio.');
});

app.get('/manifest.json', (req, res) => {
  res.json(manifest);
});

// Handle both /subtitles/:type/:id.json and /subtitles/:type/:id/:extra.json
app.get(['/subtitles/:type/:id.json', '/subtitles/:type/:id/:extra.json'], async (req, res) => {
  if (!SUBDL_API_KEY) {
    return res.json({ subtitles: [] });
  }

  try {
    const { type, id } = req.params;
    const parts = id.split(':');
    const imdbId = parts[0];

    const params = new URLSearchParams({
      api_key: SUBDL_API_KEY,
      imdb_id: imdbId,
      type: type === 'series' ? 'tv' : 'movie',
      languages: LANGUAGES,
      subs_per_page: '20'
    });

    if (type === 'series' && parts.length >= 3) {
      params.set('season_number', parts[1]);
      params.set('episode_number', parts[2]);
    }

    const apiRes = await fetch(`https://api.subdl.com/api/v1/subtitles?${params.toString()}`);
    const data = await apiRes.json();

    if (!data.status || !Array.isArray(data.subtitles)) {
      return res.json({ subtitles: [] });
    }

    const baseUrl = `${req.protocol}://${req.get('host')}`;

    const subtitles = data.subtitles.map((sub, idx) => {
      const encodedPath = encodeURIComponent(sub.url);
      return {
        id: `subdl-${idx}-${sub.sd_id || Date.now()}`,
        url: `${baseUrl}/download?path=${encodedPath}`,
        lang: sub.lang || 'eng'
      };
    });

    res.json({ subtitles });
  } catch (err) {
    console.error('SubDL search error:', err.message);
    res.json({ subtitles: [] });
  }
});

// Proxy endpoint: downloads the SubDL zip and returns the extracted .srt text
app.get('/download', async (req, res) => {
  const subPath = req.query.path;
  if (!subPath) return res.status(400).send('Missing path');

  try {
    const cleanPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
    const zipUrl = `https://dl.subdl.com${cleanPath}`;

    const response = await fetch(zipUrl);
    if (!response.ok) return res.status(502).send('Failed to fetch subtitle');

    const buffer = Buffer.from(await response.arrayBuffer());
    const zip = new AdmZip(buffer);
    const srtEntry = zip.getEntries().find(e => e.entryName.toLowerCase().endsWith('.srt'));

    if (!srtEntry) return res.status(404).send('No .srt file found in archive');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(srtEntry.getData());
  } catch (err) {
    console.error('Download/unzip error:', err.message);
    res.status(500).send('Error processing subtitle');
  }
});

app.listen(PORT, () => {
  console.log(`SubDL addon listening on port ${PORT}`);
});
