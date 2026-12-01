const express = require('express');
const AdmZip = require('adm-zip');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

const ENV_KEYS = (process.env.SUBDL_API_KEY || '')
  .split(',')
  .map(k => k.trim())
  .filter(Boolean);
const ENV_LANGS = (process.env.LANGUAGES || 'EN').toUpperCase();

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  next();
});

function decodeConfig(encoded) {
  try {
    const json = Buffer.from(encoded, 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    const keys = (parsed.k || '')
      .split(',')
      .map(k => k.trim())
      .filter(Boolean);
    const langs = (parsed.l || 'EN').toUpperCase().replace(/\s+/g, '');
    const name = (parsed.n || '').trim();
    return { keys, langs, name };
  } catch {
    return null;
  }
}

function buildManifest(customName = '', idSuffix = '') {
  return {
    id: idSuffix ? `org.private.subdl.${idSuffix}` : 'org.private.subdl',
    version: '1.2.1',
    name: customName || (idSuffix ? `SubDL (${idSuffix})` : 'SubDL Private'),
    description: 'Self-hosted SubDL subtitle addon with multi-key fallback',
    resources: ['subtitles'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: [],
    behaviorHints: {
      configurable: true
    }
  };
}

// Live key validation endpoint
app.post('/validate-keys', async (req, res) => {
  const keys = Array.isArray(req.body.keys) ? req.body.keys : [];
  if (!keys.length) return res.status(400).json({ results: [] });

  const results = await Promise.all(
    keys.map(async (key, idx) => {
      const masked = key.length > 8 ? `${key.slice(0, 4)}...${key.slice(-4)}` : key;
      try {
        const testUrl = `https://api.subdl.com/api/v1/subtitles?api_key=${encodeURIComponent(key)}&imdb_id=tt0133093&type=movie&languages=EN&subs_per_page=1`;
        const apiRes = await fetch(testUrl);
        const data = await apiRes.json().catch(() => ({}));

        if (apiRes.ok && data.status) {
          return { index: idx + 1, masked, valid: true, reason: 'Valid' };
        }
        return {
          index: idx + 1,
          masked,
          valid: false,
          reason: data.error || `Error (${apiRes.status})`
        };
      } catch {
        return { index: idx + 1, masked, valid: false, reason: 'Network error' };
      }
    })
  );

  res.json({ results });
});

// Configuration Web Page
app.get(['/', '/configure', '/:config/configure'], (req, res) => {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>SubDL Addon Generator</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
    body {
      margin: 0; padding: 20px; min-height: 100vh;
      background: #0f1117; color: #e6e8ef;
      display: flex; align-items: center; justify-content: center;
    }
    .card {
      width: 100%; max-width: 440px; background: #181b24;
      border: 1px solid #2a2f3d; border-radius: 14px; padding: 22px;
    }
    h2 { margin: 0 0 6px; font-size: 20px; color: #facc15; }
    p.sub { margin: 0 0 18px; font-size: 13px; color: #9ca3af; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 14px 0 6px; }
    input {
      width: 100%; padding: 11px 12px; border-radius: 8px;
      border: 1px solid #32384a; background: #0f1117; color: #fff;
      font-size: 14px; outline: none;
    }
    input:focus { border-color: #facc15; }
    .hint { font-size: 12px; color: #8b93a7; margin-top: 4px; }
    .btn {
      width: 100%; padding: 12px; margin-top: 16px; border: none;
      border-radius: 8px; font-size: 14px; font-weight: 700; cursor: pointer;
    }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-primary { background: #facc15; color: #111; }
    .btn-secondary { background: #262b38; color: #fff; margin-top: 10px; }
    .status-list { margin-top: 14px; display: none; }
    .status-row {
      display: flex; justify-content: space-between; align-items: center;
      padding: 8px 10px; margin-bottom: 6px; border-radius: 8px;
      background: #0f1117; border: 1px solid #2a2f3d; font-size: 13px;
    }
    .badge {
      padding: 3px 8px; border-radius: 6px; font-size: 11px; font-weight: 700;
    }
    .badge-ok { background: #14532d; color: #4ade80; }
    .badge-err { background: #7f1d1d; color: #fca5a5; }
    .output {
      display: none; margin-top: 16px; padding-top: 16px;
      border-top: 1px solid #2a2f3d;
    }
    .url-box {
      width: 100%; padding: 10px; border-radius: 8px; font-size: 12px;
      background: #0b0d12; color: #93c5fd; border: 1px solid #2a2f3d;
      word-break: break-all; margin-bottom: 10px;
    }
    .copied { color: #4ade80; font-size: 12px; text-align: center; margin-top: 6px; display: none; }
  </style>
</head>
<body>
  <div class="card">
    <h2>SubDL Private Addon</h2>
    <p class="sub">Generate a Stremio addon with 1 key or multiple comma-separated backup keys.</p>

    <label for="keys">SubDL API Key(s)</label>
    <input id="keys" type="text" placeholder="key1 or key1,key2" autocomplete="off" />
    <div class="hint">Separate multiple keys with a comma for automatic fallback.</div>

    <label for="langs">Languages</label>
    <input id="langs" type="text" value="EN" placeholder="EN,HI,TE" />
    <div class="hint">Comma-separated 2-letter codes (e.g. EN, HI, TE).</div>

    <label for="name">Addon Name (Optional)</label>
    <input id="name" type="text" placeholder="e.g. SubDL Key 1" />

    <button id="genBtn" class="btn btn-primary" onclick="generate()">Check Keys & Generate</button>

    <div id="statusList" class="status-list"></div>

    <div id="output" class="output">
      <div id="manifestUrl" class="url-box"></div>
      <button class="btn btn-primary" onclick="installStremio()">Install in Stremio</button>
      <button class="btn btn-secondary" onclick="copyUrl()">Copy Manifest URL</button>
      <div id="copiedMsg" class="copied">Copied to clipboard!</div>
    </div>
  </div>

  <script>
    let currentHttpsUrl = '';

    function toBase64Url(str) {
      return btoa(unescape(encodeURIComponent(str)))
        .replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    }

    async function generate() {
      const rawKeys = document.getElementById('keys').value.trim();
      const l = document.getElementById('langs').value.trim() || 'EN';
      const n = document.getElementById('name').value.trim();
      const keyArr = rawKeys.split(',').map(k => k.trim()).filter(Boolean);

      if (!keyArr.length) {
        alert('Please enter at least one SubDL API key.');
        return;
      }

      const btn = document.getElementById('genBtn');
      const statusList = document.getElementById('statusList');
      const output = document.getElementById('output');

      btn.disabled = true;
      btn.textContent = 'Checking keys...';
      statusList.style.display = 'none';
      statusList.innerHTML = '';
      output.style.display = 'none';
      document.getElementById('copiedMsg').style.display = 'none';

      try {
        const res = await fetch('/validate-keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys: keyArr })
        });
        const data = await res.json();

        let allValid = true;
        data.results.forEach(item => {
          if (!item.valid) allValid = false;
          const row = document.createElement('div');
          row.className = 'status-row';
          row.innerHTML =
            '<span>Key ' + item.index + ' (' + item.masked + ')</span>' +
            '<span class="badge ' + (item.valid ? 'badge-ok' : 'badge-err') + '">' +
            (item.valid ? 'Valid' : item.reason) + '</span>';
          statusList.appendChild(row);
        });

        statusList.style.display = 'block';

        if (allValid) {
          const payload = toBase64Url(JSON.stringify({ k: keyArr.join(','), l, n }));
          currentHttpsUrl = window.location.origin + '/' + payload + '/manifest.json';
          document.getElementById('manifestUrl').textContent = currentHttpsUrl;
          output.style.display = 'block';
        }
      } catch {
        alert('Could not reach server to validate keys. Try again.');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Check Keys & Generate';
      }
    }

    function installStremio() {
      if (!currentHttpsUrl) return;
      const stremioUrl = currentHttpsUrl.replace(/^https?:\\/\\//, 'stremio://');
      window.location.href = stremioUrl;
    }

    async function copyUrl() {
      if (!currentHttpsUrl) return;
      try {
        await navigator.clipboard.writeText(currentHttpsUrl);
        document.getElementById('copiedMsg').style.display = 'block';
      } catch {
        prompt('Copy this manifest URL:', currentHttpsUrl);
      }
    }
  </script>
</body>
</html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// Default manifest (Render Environment Variables)
app.get('/manifest.json', (req, res) => {
  res.json(buildManifest());
});

// Generated config manifest
app.get('/:config/manifest.json', (req, res) => {
  const cfg = decodeConfig(req.params.config);
  if (!cfg || !cfg.keys.length) return res.status(400).json({ error: 'Invalid config' });

  const hash = crypto.createHash('md5').update(req.params.config).digest('hex').slice(0, 6);
  res.json(buildManifest(cfg.name, hash));
});

// Shared subtitle fetcher with multi-key fallback
async function handleSubtitles(req, res, keys, languages) {
  if (!keys.length) return res.json({ subtitles: [] });

  const { type, id } = req.params;
  const parts = id.split(':');
  const imdbId = parts[0];

  for (const apiKey of keys) {
    try {
      const params = new URLSearchParams({
        api_key: apiKey,
        imdb_id: imdbId,
        type: type === 'series' ? 'tv' : 'movie',
        languages: languages.toUpperCase(),
        subs_per_page: '20'
      });

      if (type === 'series' && parts.length >= 3) {
        params.set('season_number', parts[1]);
        params.set('episode_number', parts[2]);
      }

      const apiRes = await fetch(`https://api.subdl.com/api/v1/subtitles?${params.toString()}`);
      if (!apiRes.ok) continue;

      const data = await apiRes.json();
      if (!data.status || !Array.isArray(data.subtitles)) continue;

      const baseUrl = `${req.protocol}://${req.get('host')}`;
      const subtitles = data.subtitles.map((sub, idx) => ({
        id: `subdl-${idx}-${sub.sd_id || Date.now()}`,
        url: `${baseUrl}/download?path=${encodeURIComponent(sub.url)}`,
        lang: sub.lang || 'eng'
      }));

      return res.json({ subtitles });
    } catch (err) {
      console.error('SubDL key failed, trying next:', err.message);
    }
  }

  res.json({ subtitles: [] });
}

// Default subtitle routes
app.get(['/subtitles/:type/:id.json', '/subtitles/:type/:id/:extra.json'], (req, res) => {
  handleSubtitles(req, res, ENV_KEYS, ENV_LANGS);
});

// Generated config subtitle routes
app.get(
  ['/:config/subtitles/:type/:id.json', '/:config/subtitles/:type/:id/:extra.json'],
  (req, res) => {
    const cfg = decodeConfig(req.params.config);
    if (!cfg || !cfg.keys.length) return res.json({ subtitles: [] });
    handleSubtitles(req, res, cfg.keys, cfg.langs);
  }
);

// Proxy endpoint to unzip .srt
app.get('/download', async (req, res) => {
  const subPath = req.query.path;
  if (!subPath) return res.status(400).send('Missing path');

  try {
    const cleanPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
    const response = await fetch(`https://dl.subdl.com${cleanPath}`);
    if (!response.ok) return res.status(502).send('Failed to fetch subtitle');

    const buffer = Buffer.from(await response.arrayBuffer());
    const zip = new AdmZip(buffer);
    const srtEntry = zip.getEntries().find(e => e.entryName.toLowerCase().endsWith('.srt'));

    if (!srtEntry) return res.status(404).send('No .srt file found');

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
