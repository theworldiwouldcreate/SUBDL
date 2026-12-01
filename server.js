const express = require('express');
const AdmZip = require('adm-zip');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

app.use(express.json());

const ENV_KEYS = (process.env.SUBDL_API_KEY || '')
  .split(',')
  .map(k => k.trim())
  .filter(Boolean);
const ENV_LANGS = (process.env.LANGUAGES || 'EN').toUpperCase();
const ADDON_LOGO = 'https://raw.githubusercontent.com/theworldiwouldcreate/SUBDL/main/Gemini_Generated_Image_9ctb789ctb789ctb.png';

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
    const hi = ['include', 'exclude', 'only'].includes(parsed.hi) ? parsed.hi : 'include';
    const max = Math.min(Math.max(parseInt(parsed.m, 10) || 20, 1), 30);
    return { keys, langs, name, hi, max };
  } catch {
    return null;
  }
}

function buildManifest(customName = '', idSuffix = '') {
  return {
    id: idSuffix ? `org.private.subdl.${idSuffix}` : 'org.private.subdl',
    version: '1.3.3',
    name: customName || (idSuffix ? `SubDL (${idSuffix})` : 'SubDL Private'),
    description: 'Self-hosted SubDL subtitle addon with multi-key fallback & SDH filter',
    logo: ADDON_LOGO,
    resources: ['subtitles'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: [],
    behaviorHints: {
      configurable: true
    }
  };
}

function scoreMatch(releaseName, filename) {
  if (!filename || !releaseName) return 0;
  const tokenize = str =>
    str
      .toLowerCase()
      .replace(/\.[a-z0-9]{2,4}$/i, '')
      .split(/[\s._\-\[\]()]+/)
      .filter(t => t.length >= 2);

  const fileTokens = new Set(tokenize(filename));
  const subTokens = tokenize(releaseName);
  let score = 0;

  for (const token of subTokens) {
    if (fileTokens.has(token)) {
      if (/^(web|webrip|webdl|bluray|bdrip|remux|hdr|dv|h264|h265|x264|x265|hevc|1080p|2160p|4k|720p)$/.test(token)) {
        score += 3;
      } else {
        score += 1;
      }
    }
  }
  return score;
}

// Pick the right .srt inside a zip (handles TV season packs)
function findBestSrtEntry(entries, season, episode) {
  const srtEntries = entries.filter(
    e => !e.isDirectory && e.entryName.toLowerCase().endsWith('.srt')
  );
  if (!srtEntries.length) return null;
  if (srtEntries.length === 1 || !episode) return srtEntries[0];

  const s = parseInt(season, 10);
  const e = parseInt(episode, 10);
  const sPad = String(s).padStart(2, '0');
  const ePad = String(e).padStart(2, '0');

  const patterns = [
    new RegExp(`s0?${s}[\\s._-]*e0?${e}(?!\\d)`, 'i'),       // S01E03, S1E3
    new RegExp(`(?<!\\d)0?${s}x0?${e}(?!\\d)`, 'i'),         // 1x03, 01x03
    new RegExp(`season\\s*0?${s}.*episode\\s*0?${e}(?!\\d)`, 'i'),
    new RegExp(`(?:^|[\\s._-])e0?${e}(?!\\d)`, 'i'),         // E03
    new RegExp(`(?:^|[\\s._-])${s}${ePad}(?!\\d)`, 'i'),     // 103
    new RegExp(`(?:^|[\\s._-])${ePad}(?!\\d)`, 'i')          // 03
  ];

  for (const regex of patterns) {
    const match = srtEntries.find(entry => regex.test(entry.entryName));
    if (match) return match;
  }

  return srtEntries[0];
}

// Download & search limits checker endpoint (does not use search quota)
app.post('/check-limits', async (req, res) => {
  const keys = Array.isArray(req.body.keys) ? req.body.keys : [];
  if (!keys.length) return res.status(400).json({ results: [] });

  const results = await Promise.all(
    keys.map(async (key, idx) => {
      const masked = key.length > 8 ? `${key.slice(0, 4)}...${key.slice(-4)}` : key;
      try {
        const apiRes = await fetch('https://api.subdl.com/api/v2/me', {
          headers: {
            Authorization: `Bearer ${key}`,
            Accept: 'application/json'
          }
        });
        const data = await apiRes.json().catch(() => ({}));

        if (!apiRes.ok) {
          return {
            index: idx + 1,
            masked,
            ok: false,
            error: data.message || data.error || `Invalid key (${apiRes.status})`
          };
        }

        const plan = data.plan?.name || data.plan || data.user?.plan || 'Free';
        const dl = data.downloads || data.limits?.downloads || data.usage?.downloads || {};
        const sr = data.searches || data.limits?.searches || data.usage?.searches || {};

        const dlLimit = dl.limit ?? data.download_limit ?? '?';
        const dlRemaining = dl.remaining ?? (typeof dlLimit === 'number' && typeof dl.used === 'number' ? dlLimit - dl.used : '?');

        const srLimit = sr.limit ?? data.search_limit ?? '?';
        const srRemaining = sr.remaining ?? (typeof srLimit === 'number' && typeof sr.used === 'number' ? srLimit - sr.used : '?');

        return {
          index: idx + 1,
          masked,
          ok: true,
          plan,
          downloads: `${dlRemaining}/${dlLimit} left`,
          searches: `${srRemaining}/${srLimit} left`
        };
      } catch {
        return { index: idx + 1, masked, ok: false, error: 'Network error' };
      }
    })
  );

  res.json({ results });
});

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
    input, select {
      width: 100%; padding: 11px 12px; border-radius: 8px;
      border: 1px solid #32384a; background: #0f1117; color: #fff;
      font-size: 14px; outline: none;
    }
    input:focus, select:focus { border-color: #facc15; }
    .row { display: flex; gap: 10px; }
    .row > div { flex: 1; }
    .hint { font-size: 12px; color: #8b93a7; margin-top: 4px; }
    .btn {
      width: 100%; padding: 12px; margin-top: 16px; border: none;
      border-radius: 8px; font-size: 14px; font-weight: 700; cursor: pointer;
    }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-primary { background: #facc15; color: #111; }
    .btn-secondary { background: #262b38; color: #fff; margin-top: 10px; }
    .btn-small { padding: 9px; margin-top: 8px; font-size: 13px; }
    .status-list { margin-top: 12px; display: none; }
    .status-row {
      display: flex; justify-content: space-between; align-items: center;
      padding: 8px 10px; margin-bottom: 6px; border-radius: 8px;
      background: #0f1117; border: 1px solid #2a2f3d; font-size: 13px;
    }
    .limit-row {
      padding: 9px 10px; margin-bottom: 6px; border-radius: 8px;
      background: #0f1117; border: 1px solid #2a2f3d; font-size: 12px;
      line-height: 1.5;
    }
    .limit-top {
      display: flex; justify-content: space-between; align-items: center;
      margin-bottom: 4px; font-size: 13px;
    }
    .limit-meta { color: #9ca3af; }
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

    <button id="limitBtn" class="btn btn-secondary btn-small" onclick="checkLimits()">Check Download Limits</button>
    <div id="limitsList" class="status-list"></div>

    <label for="langs">Languages</label>
    <input id="langs" type="text" value="EN" placeholder="EN,HI,TE" />
    <div class="hint">Comma-separated 2-letter codes (e.g. EN, HI, TE).</div>

    <div class="row">
      <div>
        <label for="hi">SDH / Hearing Impaired</label>
        <select id="hi">
          <option value="include" selected>Include SDH</option>
          <option value="exclude">Exclude SDH</option>
          <option value="only">Only SDH</option>
        </select>
      </div>
      <div>
        <label for="max">Max Results</label>
        <select id="max">
          <option value="5">Top 5</option>
          <option value="10" selected>Top 10</option>
          <option value="15">Top 15</option>
          <option value="20">Top 20</option>
        </select>
      </div>
    </div>

    <label for="name">Addon Name (Optional)</label>
    <input id="name" type="text" placeholder="e.g. SubDL English" />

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

    async function checkLimits() {
      const rawKeys = document.getElementById('keys').value.trim();
      const keyArr = rawKeys.split(',').map(k => k.trim()).filter(Boolean);

      if (!keyArr.length) {
        alert('Please enter at least one SubDL API key first.');
        return;
      }

      const btn = document.getElementById('limitBtn');
      const limitsList = document.getElementById('limitsList');

      btn.disabled = true;
      btn.textContent = 'Checking limits...';
      limitsList.style.display = 'none';
      limitsList.innerHTML = '';

      try {
        const res = await fetch('/check-limits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys: keyArr })
        });
        const data = await res.json();

        data.results.forEach(item => {
          const row = document.createElement('div');
          row.className = 'limit-row';
          if (item.ok) {
            row.innerHTML =
              '<div class="limit-top">' +
                '<span>Key ' + item.index + ' (' + item.masked + ')</span>' +
                '<span class="badge badge-ok">' + item.plan + '</span>' +
              '</div>' +
              '<div class="limit-meta">Downloads: ' + item.downloads + ' &bull; Searches: ' + item.searches + '</div>';
          } else {
            row.innerHTML =
              '<div class="limit-top">' +
                '<span>Key ' + item.index + ' (' + item.masked + ')</span>' +
                '<span class="badge badge-err">' + item.error + '</span>' +
              '</div>';
          }
          limitsList.appendChild(row);
        });

        limitsList.style.display = 'block';
      } catch {
        alert('Could not reach server to check limits. Try again.');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Check Download Limits';
      }
    }

    async function generate() {
      const rawKeys = document.getElementById('keys').value.trim();
      const l = document.getElementById('langs').value.trim() || 'EN';
      const n = document.getElementById('name').value.trim();
      const hi = document.getElementById('hi').value;
      const m = parseInt(document.getElementById('max').value, 10) || 10;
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
          const payload = toBase64Url(JSON.stringify({ k: keyArr.join(','), l, n, hi, m }));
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

// Shared subtitle fetcher with multi-key fallback, SDH filter & filename sorting
async function handleSubtitles(req, res, keys, languages, hiMode = 'include', maxResults = 20) {
  if (!keys.length) return res.json({ subtitles: [] });

  const { type, id, extra } = req.params;
  const parts = id.split(':');
  const imdbId = parts[0];
  const season = type === 'series' && parts.length >= 3 ? parts[1] : '';
  const episode = type === 'series' && parts.length >= 3 ? parts[2] : '';

  let filename = '';
  if (extra) {
    try {
      const extraParams = new URLSearchParams(decodeURIComponent(extra));
      filename = extraParams.get('filename') || '';
    } catch {
      filename = '';
    }
  }

  for (const apiKey of keys) {
    try {
      const params = new URLSearchParams({
        api_key: apiKey,
        imdb_id: imdbId,
        type: type === 'series' ? 'tv' : 'movie',
        languages: languages.toUpperCase(),
        subs_per_page: '30'
      });

      if (season && episode) {
        params.set('season_number', season);
        params.set('episode_number', episode);
      }

      const apiRes = await fetch(`https://api.subdl.com/api/v1/subtitles?${params.toString()}`);
      if (!apiRes.ok) continue;

      const data = await apiRes.json();
      if (!data.status || !Array.isArray(data.subtitles)) continue;

      // Filter out .rar archives (adm-zip only supports .zip)
      let subs = data.subtitles.filter(
        s => s.url && !s.url.toLowerCase().includes('.rar')
      );

      if (hiMode === 'exclude') {
        subs = subs.filter(s => !s.hi);
      } else if (hiMode === 'only') {
        subs = subs.filter(s => Boolean(s.hi));
      }

      if (filename) {
        subs = subs
          .map(s => ({ s, score: scoreMatch(s.release_name || s.name || '', filename) }))
          .sort((a, b) => b.score - a.score)
          .map(item => item.s);
      }

      subs = subs.slice(0, maxResults);

      const baseUrl = `${req.protocol}://${req.get('host')}`;
      const seenIds = new Map();

      const subtitles = subs.map(sub => {
        const rawName = (sub.release_name || sub.name || 'SubDL_Subtitle').trim();
        const shortName = rawName.length > 50 ? rawName.slice(0, 50) : rawName;
        const prefix = sub.hi ? 'SDH_' : '';
        let safeId = `${prefix}${shortName}`.replace(/[^a-zA-Z0-9._-]/g, '_');

        const count = seenIds.get(safeId) || 0;
        seenIds.set(safeId, count + 1);
        if (count > 0) safeId = `${safeId}_${count + 1}`;

        const dlParams = new URLSearchParams({ path: sub.url });
        if (season && episode) {
          dlParams.set('s', season);
          dlParams.set('e', episode);
        }

        return {
          id: safeId,
          url: `${baseUrl}/download.srt?${dlParams.toString()}`,
          lang: sub.lang || 'eng'
        };
      });

      return res.json({ subtitles });
    } catch (err) {
      console.error('SubDL key failed, trying next:', err.message);
    }
  }

  res.json({ subtitles: [] });
}

// Default subtitle routes
app.get(['/subtitles/:type/:id.json', '/subtitles/:type/:id/:extra.json'], (req, res) => {
  handleSubtitles(req, res, ENV_KEYS, ENV_LANGS, 'include', 20);
});

// Generated config subtitle routes
app.get(
  ['/:config/subtitles/:type/:id.json', '/:config/subtitles/:type/:id/:extra.json'],
  (req, res) => {
    const cfg = decodeConfig(req.params.config);
    if (!cfg || !cfg.keys.length) return res.json({ subtitles: [] });
    handleSubtitles(req, res, cfg.keys, cfg.langs, cfg.hi, cfg.max);
  }
);

// Proxy endpoint to unzip .srt (supports season packs)
app.get(['/download', '/download.srt'], async (req, res) => {
  const subPath = req.query.path;
  const { s, e } = req.query;
  if (!subPath) return res.status(400).send('Missing path');

  try {
    const cleanPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
    const response = await fetch(`https://dl.subdl.com${cleanPath}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!response.ok) {
      console.error(`SubDL download failed (${response.status}) for ${cleanPath}`);
      return res.status(502).send(`Failed to fetch subtitle (${response.status})`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const zip = new AdmZip(buffer);
    const srtEntry = findBestSrtEntry(zip.getEntries(), s, e);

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
