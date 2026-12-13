'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { exec } = require('node:child_process');
const { Bus, Store } = require('./store');
const { InstagramBrowser, NotInstalledError } = require('./browser');
const { runSearch, DEFAULT_PACING: SEARCH_PACING, LoginRequiredError, BlockedError } = require('./search');
const { runDownload, DEFAULT_PACING: DOWNLOAD_PACING } = require('./download');
const { makeSignal, isAbort, parseHashtags } = require('./util');
const { createDiag } = require('./diag');
const { domSnapshot } = require('./harvest');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.REEL_DATA_DIR || path.join(ROOT, 'data');
const DOWNLOAD_DIR = process.env.REEL_DOWNLOAD_DIR || path.join(ROOT, 'downloads');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 4310;

const DEFAULTS = { minViews: 100000, target: 50, maxScrolls: 80, maxReels: 400, maxLookups: 300 };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.jpg': 'image/jpeg', '.png': 'image/png' };

const int = (value, fallback, min = 1) => {
  const n = Number(value);
  return value !== '' && Number.isFinite(n) && n >= min ? Math.round(n) : fallback;
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 256 * 1024) reject(new Error('Request too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

/** Sends a file, with byte-range support so videos can be sought in the browser. */
function sendFile(req, res, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404).end('Not found');
    return;
  }
  const headers = { 'Content-Type': TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range) {
    let start = range[1] ? Number(range[1]) : 0;
    let end = range[2] ? Number(range[2]) : stat.size - 1;
    if (!range[1] && range[2]) {
      start = Math.max(0, stat.size - Number(range[2]));
      end = stat.size - 1;
    }
    if (start >= stat.size || end >= stat.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
      return;
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  fs.createReadStream(filePath).pipe(res);
}

function openInBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  exec(cmd, args, () => {});
}

function createApp({ dataDir = DATA_DIR, downloadDir = DOWNLOAD_DIR, browser = null, fast = false, reelUrl = null } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const bus = new Bus();
  const store = new Store(path.join(dataDir, 'state.json'), bus);
  const ig = browser || new InstagramBrowser({ profileDir: path.join(dataDir, 'chrome-profile') });
  const cookiesFile = path.join(dataDir, 'cookies.txt');
  const archiveFile = path.join(dataDir, 'archive.txt');
  const clients = new Set();
  const search = { running: false, control: null };
  const download = { running: false, control: null };
  // `fast` shrinks every delay to near zero; only tests use it.
  const scale = (pacing) =>
    Object.fromEntries(
      Object.entries(pacing).map(([key, value]) => [key, Array.isArray(value) ? value.map((v) => Math.max(1, Math.round(v * (fast ? 0.02 : 1)))) : value]),
    );
  const removeCookies = () => fsp.rm(cookiesFile, { force: true }).catch(() => {});

  // What the last search saw on the real pages, so a run that found nothing can be understood afterwards.
  const diag = createDiag();
  let lastStatus = null;

  bus.on((event) => {
    for (const res of clients) res.write(`data: ${JSON.stringify(event)}\n\n`);
    if (event.type === 'status' || event.type === 'toast') {
      lastStatus = { message: event.message, level: event.level || 'info', at: new Date().toISOString() };
    }
  });

  // What the app's Chrome window is showing right now. It only reads: nothing is sent to Instagram.
  const pageSummary = async () => {
    if (!ig.ctx) return null;
    try {
      const page = await ig.page();
      return await Promise.race([
        page.evaluate(domSnapshot).catch((err) => ({ url: page.url(), error: err.message.split('\n')[0] })),
        new Promise((resolve) => setTimeout(() => resolve({ url: page.url(), note: 'the page did not answer in time' }), 10000)),
      ]);
    } catch (err) {
      return { error: err.message.split('\n')[0] };
    }
  };

  // null while Chrome has never been opened in this run: then nobody knows yet.
  const loginState = async () => (ig.ctx || ig.loginCheck ? ig.isLoggedIn() : null);

  function startSearch(body) {
    const hashtags = parseHashtags(body.hashtags);
    if (!hashtags.length) return { error: 'Type at least one hashtag.' };
    if (search.running) return { error: 'A search is already running.' };
    const job = {
      hashtags,
      minViews: int(body.minViews, DEFAULTS.minViews),
      target: int(body.target, DEFAULTS.target),
      maxScrolls: int(body.maxScrolls, DEFAULTS.maxScrolls),
      maxReels: int(body.maxReels, DEFAULTS.maxReels),
      maxLookups: int(body.maxLookups, DEFAULTS.maxLookups, 0),
    };
    const control = makeSignal();
    search.running = true;
    search.control = control;
    diag.reset(); // keep only what the newest search sees
    bus.emit({ type: 'search', running: true });
    const finish = (message, level = 'info') => {
      search.running = false;
      search.control = null;
      bus.emit({ type: 'search', running: false });
      bus.emit({ type: 'status', phase: 'idle', message, level });
      loginState().then((loggedIn) => loggedIn != null && bus.emit({ type: 'login', loggedIn })).catch(() => {});
    };
    runSearch(job, { browser: ig, store, emit: (event) => bus.emit(event), signal: control.signal, pacing: scale(SEARCH_PACING), diag })
      .then(() => finish('Search finished.'))
      .catch((err) => {
        if (isAbort(err)) return finish('Search stopped.');
        if (err instanceof LoginRequiredError) return finish(err.message, 'warn');
        if (err instanceof BlockedError) return finish(err.message, 'error');
        if (err instanceof NotInstalledError) return finish(err.message, 'error');
        if (/closed/i.test(err.message)) return finish('The Chrome window was closed, so the search stopped.', 'warn');
        console.error(err);
        finish(`Search failed: ${err.message}`, 'error');
      });
    return { ok: true, hashtags };
  }

  async function startDownload(body) {
    const ids = [...new Set(Array.isArray(body.ids) ? body.ids : [])].filter((code) => store.get(code));
    if (!ids.length) return { error: 'Nothing is selected.' };
    if (download.running) return { error: 'A download is already running.' };
    const control = makeSignal();
    download.running = true;
    download.control = control;
    let cookiesReady = false;
    const deps = {
      dir: downloadDir,
      archiveFile,
      cookiesFile,
      ytdlp: process.env.YTDLP || 'yt-dlp',
      minViews: int(body.minViews, DEFAULTS.minViews),
      store,
      emit: (event) => bus.emit(event),
      signal: control.signal,
      pacing: scale(DOWNLOAD_PACING),
      userAgent: await ig.userAgent({ launch: false }),
      referer: 'https://www.instagram.com/',
      reelUrl, // tests point yt-dlp at a stand-in for Instagram; normally the reel's own URL
      ensureCookies: async () => {
        if (!cookiesReady) {
          await ig.writeCookiesFile(cookiesFile);
          cookiesReady = true;
        }
      },
      removeCookies: async () => {
        cookiesReady = false;
        await removeCookies();
      },
    };
    const finish = (summary, level = 'info') => {
      download.running = false;
      download.control = null;
      bus.emit({ type: 'status', phase: 'idle', message: summary, level });
    };
    runDownload(ids, deps)
      .then((s) =>
        finish(
          s.stopped
            ? `Download stopped: ${s.ok} saved, ${s.failed} failed.`
            : `Downloaded ${s.ok} reel${s.ok === 1 ? '' : 's'}${s.failed ? `, ${s.failed} failed` : ''}.`,
        ),
      )
      .catch((err) => {
        if (isAbort(err)) return finish('Download stopped.');
        console.error(err);
        return finish(`Download failed: ${err.message}`, 'error');
      });
    return { ok: true, queued: ids.length };
  }

  const json = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    try {
      if (route === 'GET /api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write('retry: 2000\n\n');
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }
      if (route === 'GET /api/state') {
        return json(res, 200, {
          loggedIn: await loginState(),
          search: search.running,
          download: download.running,
          reels: store.list(),
          defaults: DEFAULTS,
          lastStatus,
        });
      }
      if (route === 'GET /api/login') return json(res, 200, { loggedIn: await loginState() });
      if (route === 'GET /api/debug') {
        return json(res, 200, { search: search.running, lastStatus, diag: diag.snapshot(), page: await pageSummary() });
      }
      if (route === 'GET /api/debug.png') {
        if (!ig.ctx) return json(res, 404, { error: 'Chrome is not open' });
        const image = await (await ig.page()).screenshot({ type: 'png' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        return res.end(image);
      }
      if (route === 'POST /api/login') {
        await ig.open();
        return json(res, 200, { ok: true });
      }
      if (route === 'POST /api/search') return json(res, 200, startSearch(await readBody(req)));
      if (route === 'POST /api/stop-search') {
        search.control?.abort();
        return json(res, 200, { ok: true });
      }
      if (route === 'POST /api/download') return json(res, 200, await startDownload(await readBody(req)));
      if (route === 'POST /api/stop-download') {
        download.control?.abort();
        return json(res, 200, { ok: true });
      }
      if (route === 'POST /api/clear') {
        store.clearFound();
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
        const name = path.basename(decodeURIComponent(url.pathname.slice('/files/'.length)));
        return name ? sendFile(req, res, path.join(downloadDir, name)) : json(res, 400, { error: 'Bad file name' });
      }
      if (req.method === 'GET') {
        const rel = url.pathname === '/' ? 'index.html' : path.basename(url.pathname);
        const file = path.join(PUBLIC_DIR, rel);
        if (fs.existsSync(file)) return sendFile(req, res, file);
      }
      json(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err instanceof NotInstalledError ? 400 : 500;
      json(res, status, { error: err.message });
    }
  });

  return {
    server,
    bus,
    store,
    instagram: ig,
    isBusy: () => search.running || download.running,
    listen(port = PORT) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve(server.address().port));
      });
    },
    async close() {
      for (const res of clients) res.end();
      search.control?.abort();
      download.control?.abort();
      store.dispose();
      await removeCookies();
      await ig.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function main() {
  const app = createApp();
  let port = PORT;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      port = await app.listen(port);
      break;
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      port += 1;
    }
  }
  const url = `http://localhost:${port}`;
  console.log(`\n  Reel downloader is running: ${url}\n  Videos are saved to ${DOWNLOAD_DIR}\n  Press Ctrl+C to quit.\n`);
  if (!process.env.REEL_NO_OPEN) openInBrowser(url);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

module.exports = { createApp, main };
if (require.main === module) main();
