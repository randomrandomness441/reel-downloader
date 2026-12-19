'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { pipeline } = require('node:stream');
const { Bus, Store } = require('./store');
const { openDb } = require('./studio/db');
const { Lane } = require('./flow/lane');
const { Engine } = require('./flow/engine');
const { Projects } = require('./projects');
const templates = require('./flow/templates');
const steps = require('./flow/steps');
require('./flow/builtin');
const { InstagramBrowser, NotInstalledError } = require('./browser');
const { runSearch, DEFAULT_PACING: SEARCH_PACING, LoginRequiredError, BlockedError } = require('./search');
const { runDownload, DEFAULT_PACING: DOWNLOAD_PACING } = require('./download');
const { makeSignal, isAbort, parseHashtags } = require('./util');
const { createDiag } = require('./diag');
const { domSnapshot } = require('./harvest');
const { Studio, UserError } = require('./studio/worker');
const publish = require('./studio/publish');
const metrics = require('./metrics');
const quote = require('./studio/quote');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.REEL_DATA_DIR || path.join(ROOT, 'data');
const DOWNLOAD_DIR = process.env.REEL_DOWNLOAD_DIR || path.join(ROOT, 'downloads');
const OUTPUT_DIR = process.env.REEL_OUTPUT_DIR || path.join(ROOT, 'output');
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_UPLOAD = { songs: 200 * 1024 * 1024, photos: 30 * 1024 * 1024 };
const PORT = Number(process.env.PORT) || 4310;

const DEFAULTS = { minViews: 100000, target: 50, maxScrolls: 80, maxReels: 400, maxLookups: 300 };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg' };

const int = (value, fallback, min = 1) => {
  const n = Number(value);
  return value !== '' && Number.isFinite(n) && n >= min ? Math.round(n) : fallback;
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length; // bytes, not characters
      if (size > 256 * 1024) {
        reject(new UserError('That request is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new UserError('That request was not valid JSON.'));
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
    pipeline(fs.createReadStream(filePath, { start, end }), res, () => {});
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  pipeline(fs.createReadStream(filePath), res, () => {});
}

/** Streams a request body to a temporary file, refusing anything over `max` bytes. */
function receiveFile(req, dir, max) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.upload-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const out = fs.createWriteStream(tmp);
    let size = 0;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      out.destroy();
      fs.rm(tmp, { force: true }, () => reject(err));
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > max) {
        fail(new UserError(`The file is larger than ${Math.round(max / 1024 / 1024)} MB.`));
        req.resume();
      }
    });
    req.on('aborted', () => fail(new Error('Upload interrupted')));
    req.on('error', fail);
    out.on('error', fail);
    req.pipe(out);
    out.on('finish', () => {
      if (failed) return;
      if (!size) return fail(new UserError('The file is empty.'));
      resolve(tmp);
    });
  });
}

/** Opens a folder, or the page itself, the way this computer does. */
function openExternally(target) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [target]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', target]] : ['xdg-open', [target]];
  execFile(cmd, args, () => {});
}

function createApp({ dataDir = DATA_DIR, downloadDir = DOWNLOAD_DIR, outputDir = OUTPUT_DIR, browser = null, fast = false, reelUrl = null, studio: withStudio = true } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const bus = new Bus();
  // One database for everything the app keeps: found reels, the studio's tables, accounts, the flow.
  const db = openDb(path.join(dataDir, 'studio.db'));
  const projects = new Projects(db, { downloadDir, dataDir, outputDir });
  for (const project of projects.all()) fs.mkdirSync(projects.dir(project), { recursive: true });
  // One store per project, made when first asked for: each holds only its own reels.
  const stores = new Map();
  const storeFor = (pid) => {
    if (!stores.has(pid)) stores.set(pid, new Store(db, bus, { projectId: pid, legacyFile: path.join(dataDir, 'state.json') }));
    return stores.get(pid);
  };
  const engine = new Engine(db, projects, bus);
  const ig = browser || new InstagramBrowser({ profileDir: path.join(dataDir, 'chrome-profile') });
  const cookiesFile = path.join(dataDir, 'cookies.txt');
  // yt-dlp remembers what it has downloaded here, so each project keeps its own list.
  const archiveFor = (project) => path.join(dataDir, project.id === 1 ? 'archive.txt' : `archive-${project.slug}.txt`);
  const clients = new Set();
  const search = new Lane();
  const download = new Lane();
  // `fast` shrinks every delay to near zero; only tests use it.
  const scale = (pacing) =>
    Object.fromEntries(
      Object.entries(pacing).map(([key, value]) => [key, Array.isArray(value) ? value.map((v) => Math.max(1, Math.round(v * (fast ? 0.02 : 1)))) : value]),
    );
  const removeCookies = () => fsp.rm(cookiesFile, { force: true }).catch(() => {});
  const studio = withStudio ? new Studio({ dataDir, downloadDir, outputDir, bus, db, projects, codeOf: (pid, name) => storeFor(pid).codeForFile(name) }) : null;
  if (studio) publish.recover(db);
  if (studio) publish.auditPosts(db); // logs a line if activity counts more posts than were written down
  let searchPid = null; // which project the one search / download at a time belongs to
  let downloadPid = null;
  // The login in the finder's own Chrome profile does the searching and the yt-dlp downloads.
  const finderHit = (kind, n) => metrics.hit(db, 'finder', kind, n);
  // A finished download is new work for the studio.
  if (studio) bus.on((event) => event.type === 'reel' && event.reel.status === 'downloaded' && studio.wake());

  // What the last search saw on the real pages, so a run that found nothing can be understood afterwards.
  const diag = createDiag();
  let lastStatus = null;

  bus.on((event) => {
    if (clients.size) {
      const line = `data: ${JSON.stringify(event)}\n\n`;
      for (const res of clients) res.write(line);
    }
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

  /** Starts a search. Returns { ok, hashtags, done } at once, or { error }. `done` settles when it has ended. */
  function startSearch(pid, body) {
    const store = storeFor(pid);
    const hashtags = parseHashtags(body.hashtags);
    if (!hashtags.length) return { error: 'Type at least one hashtag.' };
    const job = {
      hashtags,
      minViews: int(body.minViews, DEFAULTS.minViews),
      target: int(body.target, DEFAULTS.target),
      maxScrolls: int(body.maxScrolls, DEFAULTS.maxScrolls),
      maxReels: int(body.maxReels, DEFAULTS.maxReels),
      maxLookups: int(body.maxLookups, DEFAULTS.maxLookups, 0),
    };
    const run = search.start((signal) => {
      diag.reset(); // keep only what the newest search sees
      return runSearch(job, { browser: ig, store, emit: (event) => bus.emit({ ...event, project: pid }), signal, pacing: scale(SEARCH_PACING), diag, hit: finderHit, onWho: (name) => metrics.setFinder(db, name) });
    });
    if (!run) return { error: 'A search is already running.' };
    searchPid = pid;
    bus.emit({ type: 'search', running: true, project: pid });
    const finish = (message, level = 'info') => {
      searchPid = null;
      bus.emit({ type: 'search', running: false, project: pid });
      bus.emit({ type: 'status', phase: 'idle', message, level });
      loginState().then((loggedIn) => loggedIn != null && bus.emit({ type: 'login', loggedIn })).catch(() => {});
    };
    const done = run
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
    return { ok: true, hashtags, done };
  }

  /** Starts downloading these reels. Returns { ok, queued, done } at once, or { error }. `done` settles when the batch ends. */
  function startDownload(pid, body) {
    const store = storeFor(pid);
    const project = projects.get(pid);
    const ids = [...new Set(Array.isArray(body.ids) ? body.ids : [])].filter((code) => store.get(code));
    if (!ids.length) return { error: 'Nothing is selected.' };
    let cookiesReady = false;
    const findStep = project.flow.find((inst) => inst.step === 'find');
    const minViews = int(body.minViews, findStep ? findStep.config.minViews : DEFAULTS.minViews, 0);
    const run = download.start(async (signal) => {
      const deps = {
        dir: projects.dir(project),
        archiveFile: archiveFor(project),
        cookiesFile,
        ytdlp: process.env.YTDLP || 'yt-dlp',
        minViews,
        store,
        emit: (event) => bus.emit({ ...event, project: pid }),
        signal,
        hit: finderHit,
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
      return runDownload(ids, deps);
    });
    if (!run) return { error: 'A download is already running.' };
    downloadPid = pid;
    const finish = (summary, level = 'info') => {
      downloadPid = null;
      bus.emit({ type: 'status', phase: 'idle', message: summary, level });
    };
    const done = run
      .then((s) => {
        finish(
          s.stopped
            ? `Download stopped: ${s.ok} saved, ${s.failed} failed.`
            : `Downloaded ${s.ok} reel${s.ok === 1 ? '' : 's'}${s.failed ? `, ${s.failed} failed` : ''}.`,
        );
        return s;
      })
      .catch((err) => {
        if (isAbort(err)) return finish('Download stopped.');
        console.error(err);
        return finish(`Download failed: ${err.message}`, 'error');
      });
    return { ok: true, queued: ids.length, done };
  }

  // What a step may use. A step never reaches for the server's internals; it asks through this.
  const ctxFor = (pid) => {
    const store = storeFor(pid);
    return {
      pid,
      project: projects.get(pid),
      store,
      studio,
      search: async (job) => {
        const started = startSearch(pid, job);
        if (started.error) throw new UserError(started.error);
        await started.done;
      },
      download: async (codes) => {
        const started = startDownload(pid, { ids: codes });
        if (started.error) throw new UserError(started.error);
        return started.done;
      },
      // A downloaded reel's file, or one dropped in the folder.
      fileOf: async (code) => {
        const reel = store.get(code);
        if (reel && reel.file) return path.join(projects.dir(projects.get(pid)), reel.file);
        return studio ? studio.fileOf(pid, code) : null;
      },
      accountCount: () => publish.listAccounts(db).length,
      accountsFor: (ids) => publish.accountsFor(db, ids),
      coverage: (job, accounts) => publish.coverage(studio, job, accounts),
      postBatch: (job) => publish.postBatch(studio, { ...job, reelInfo: (_pid, code) => store.get(code) }),
      schedulePosts: (job, opts) => publish.schedulePosts(studio, { ...job, reelInfo: (_pid, code) => store.get(code) }, opts),
    };
  };
  let tick = null;
  let firstTick = null;
  const toast = (err) => bus.emit({ type: 'toast', level: 'error', message: err.message });
  if (studio) {
    studio.hooks.arrived = (pid, code) => engine.arrive(pid, code);
    studio.hooks.rendered = (pid, code) => engine.complete(pid, 'make', [code], ctxFor(pid)).catch(toast);
    studio.hooks.unmade = (pid, codes, stepIds) => engine.forgetSteps(pid, codes, stepIds);
  }

  /** The home page's numbers: one row per project. */
  function overview() {
    const count = (sql) => new Map(db.q(sql).all().map((row) => [row.project_id, row.n]));
    const saved = count("SELECT project_id, COUNT(*) AS n FROM reels WHERE stage!='missing' GROUP BY project_id");
    const finished = count("SELECT re.project_id, COUNT(*) AS n FROM renders r JOIN reels re ON re.id=r.reel_id WHERE r.status='done' GROUP BY re.project_id");
    const posted = count('SELECT project_id, COUNT(*) AS n FROM posts WHERE media_code IS NOT NULL GROUP BY project_id');
    const scheduled = count("SELECT project_id, COUNT(*) AS n FROM posts WHERE status='scheduled' GROUP BY project_id");
    const rejected = count("SELECT project_id, COUNT(DISTINCT code) AS n FROM runs WHERE status='rejected' GROUP BY project_id");
    const toPost = count("SELECT v.project_id, COUNT(*) AS n FROM variants v WHERE NOT EXISTS (SELECT 1 FROM posts p WHERE p.variant_id=v.id AND (p.media_code IS NOT NULL OR p.status IN ('scheduled','queued','posting','unknown'))) GROUP BY v.project_id");
    const toEdit = count("SELECT re.project_id, COUNT(*) AS n FROM renders r JOIN reels re ON re.id=r.reel_id WHERE r.status='done' AND NOT EXISTS (SELECT 1 FROM variants v WHERE v.render_id=r.id) GROUP BY re.project_id");
    const unsure = count("SELECT project_id, COUNT(*) AS n FROM posts WHERE status='unknown' GROUP BY project_id");
    return projects.all().map((p) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      template: p.template,
      flow: p.flow.map(({ key, step, gate }) => ({ key, step, gate })),
      found: storeFor(p.id).reels.size,
      saved: saved.get(p.id) || 0,
      finished: finished.get(p.id) || 0,
      posted: posted.get(p.id) || 0,
      scheduled: scheduled.get(p.id) || 0,
      rejected: rejected.get(p.id) || 0,
      toPost: toPost.get(p.id) || 0,
      toEdit: p.flow.some((s) => s.step === 'quote') ? toEdit.get(p.id) || 0 : 0,
      unsure: unsure.get(p.id) || 0,
      busy: { search: searchPid === p.id && search.running, download: downloadPid === p.id && download.running },
    }));
  }

  /** What the page is told about a started job: not the promise that tracks it. */
  const reply = ({ done, ...rest }) => rest;

  const json = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  async function studioRoute(req, res, url, pid) {
    const parts = url.pathname.split('/').filter(Boolean); // ['api','studio',...] or ['studio','media',kind,...]
    const m = req.method;
    if (parts[0] === 'studio') {
      if (m !== 'GET' && m !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
      const kind = parts[2];
      const rel = parts.slice(3).map(decodeURIComponent).join('/');
      return sendFile(req, res, studio.filePath(kind, kind === 'output' ? rel : path.basename(rel)));
    }
    const [, , what, id, action] = parts;
    const num = Number(id);
    if (m === 'GET' && what === 'state') return json(res, 200, studio.state(pid));
    if (m === 'POST' && (what === 'songs' || what === 'photos') && !id) {
      const name = String(url.searchParams.get('filename') || '');
      const ext = path.extname(name).toLowerCase();
      const tmp = await receiveFile(req, path.join(dataDir, 'work'), MAX_UPLOAD[what]);
      try {
        const out =
          what === 'songs'
            ? await studio.addSong(tmp, { name: url.searchParams.get('name') || name.replace(/\.[^.]+$/, ''), ext, startOffset: url.searchParams.get('start'), volume: url.searchParams.get('volume'), projectId: pid })
            : await studio.addPhoto(tmp, { ext, projectId: pid });
        return json(res, 200, { ok: true, ...out });
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    if (what === 'songs' && Number.isInteger(num)) {
      if (m === 'PATCH') {
        await studio.updateSong(num, await readBody(req));
        return json(res, 200, { ok: true });
      }
      if (m === 'DELETE') {
        studio.deleteSong(num);
        return json(res, 200, { ok: true });
      }
      if (m === 'POST' && action === 'rerender') {
        studio.rerenderSong(num);
        return json(res, 200, { ok: true });
      }
    }
    if (what === 'photos' && Number.isInteger(num) && m === 'DELETE') {
      studio.deletePhoto(num);
      return json(res, 200, { ok: true });
    }
    if (what === 'reels' && id === 'queue' && m === 'POST') {
      const { ids } = await readBody(req);
      if (!Array.isArray(ids)) return json(res, 400, { error: 'Send the reels to put into the pipeline.' });
      return json(res, 200, { ok: true, queued: studio.queueReels(ids, pid) });
    }
    if (what === 'reels' && id && m === 'POST') {
      const reelId = decodeURIComponent(id);
      if (action === 'voice') {
        studio.setVoiceMode(reelId, (await readBody(req)).mode);
        return json(res, 200, { ok: true });
      }
      if (action === 'retry') {
        studio.retryReel(reelId);
        return json(res, 200, { ok: true });
      }
    }
    if (what === 'renders' && Number.isInteger(num) && m === 'POST' && action === 'retry') {
      studio.retryRender(num);
      return json(res, 200, { ok: true });
    }
    if (what === 'rescan' && m === 'POST') {
      studio.wake();
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Not found' });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // Only this machine's own pages may change anything: blocks other websites and DNS rebinding.
    const port = server.address() && server.address().port;
    const okHost = (h) => h === `localhost:${port}` || h === `127.0.0.1:${port}`;
    if (!okHost(req.headers.host || '')) return json(res, 403, { error: 'Forbidden host' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && !okHost(origin.replace(/^https?:\/\//, ''))) return json(res, 403, { error: 'Forbidden origin' });
    }
    try {
      // /api/p/3/state is /api/state for project 3. Without a prefix a route is about the first project.
      let pid = 1;
      const scoped = /^\/api\/p\/(\d+)(\/.*)?$/.exec(url.pathname);
      if (scoped) {
        pid = Number(scoped[1]);
        if (!projects.get(pid)) return json(res, 404, { error: 'No such project.' });
        url.pathname = `/api${scoped[2] || ''}`;
      }
      const route = `${req.method} ${url.pathname}`;
      const store = storeFor(pid);
      if (url.pathname.startsWith('/api/publish/')) {
        // Posting finished reels to Instagram accounts through the web composer.
        if (!studio) return json(res, 404, { error: 'The studio is off' });
        const [/* api */, /* publish */, what, id] = url.pathname.split('/').filter(Boolean);
        if (what === 'state' && req.method === 'GET') return json(res, 200, publish.publishState(studio, pid));
        if (what === 'accounts' && req.method === 'POST' && !id) {
          const opened = publish.addAccount(studio);
          return json(res, 200, { ok: true, adding: opened });
        }
        if (what === 'accounts' && id === 'cancel' && req.method === 'POST') {
          await publish.cancelAddAccount();
          return json(res, 200, { ok: true });
        }
        if (what === 'accounts' && id && req.method === 'DELETE') {
          publish.removeAccount(studio.db, id);
          return json(res, 200, { ok: true });
        }
        if (what === 'settle' && req.method === 'POST') {
          const body = await readBody(req);
          publish.settle(studio.db, body.id, body.posted === true);
          studio.changed?.();
          return json(res, 200, { ok: true });
        }
        if (what === 'round-robin' && req.method === 'POST') {
          const plan = publish.postBatch(studio, await readBody(req));
          return json(res, 200, { ok: true, queued: plan.queued, skipped: plan.skipped });
        }
        return json(res, 404, { error: 'Not found' });
      }
      if (url.pathname.startsWith('/api/studio/') || url.pathname.startsWith('/studio/media/')) {
        if (!studio) return json(res, 404, { error: 'The studio is off' });
        return await studioRoute(req, res, url, pid);
      }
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
        const project = projects.get(pid);
        return json(res, 200, {
          project: { id: project.id, name: project.name, slug: project.slug, template: project.template, flow: project.flow },
          runs: engine.position(pid),
          variants: quote.list(db, pid),
          captions: quote.captions(db, pid),
          filesPrefix: project.id === 1 ? '' : `${project.slug}/`,
          loggedIn: await loginState(),
          search: search.running && searchPid === pid,
          download: download.running && downloadPid === pid,
          busyElsewhere: (search.running && searchPid !== pid) || (download.running && downloadPid !== pid),
          reels: store.list(),
          defaults: DEFAULTS,
          folders: { downloads: projects.dir(project), output: outputDir },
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
      if (route === 'POST /api/stop-search') {
        search.stop();
        return json(res, 200, { ok: true });
      }
      if (route === 'GET /api/metrics') return json(res, 200, metrics.summary(db, 7));
      if (route === 'GET /api/projects') {
        return json(res, 200, { projects: overview(), templates: templates.TEMPLATES });
      }
      if (route === 'POST /api/projects') {
        const project = projects.create(await readBody(req));
        storeFor(project.id);
        return json(res, 200, { ok: true, id: project.id });
      }
      if (route === 'PUT /api/project') {
        // Rename, and/or save a new flow: refused, with the reasons, when it does not hold together.
        const body = await readBody(req);
        const project = projects.save(pid, { name: body.name, flow: body.flow });
        studio?.wake?.(); // a changed setting can change which reels fit
        bus.emit({ type: 'project', project: pid });
        return json(res, 200, { ok: true, project });
      }
      if (route === 'DELETE /api/project') {
        if (search.running && searchPid === pid) throw new UserError('Stop the search first.');
        projects.remove(pid);
        stores.get(pid)?.dispose();
        stores.delete(pid);
        return json(res, 200, { ok: true });
      }
      if (route === 'GET /api/steps') {
        return json(res, 200, { steps: steps.all().map(steps.describe), kinds: steps.KINDS, groups: steps.GROUPS });
      }
      if (route === 'POST /api/flow/validate') {
        // Live checking for the flow editor: the problems with a flow, without saving it.
        const flow = steps.normalizeFlow((await readBody(req)).flow);
        return json(res, 200, { problems: steps.validate(flow), flow });
      }
      if (route === 'POST /api/run') {
        // One click for a stretch of the flow: from the chosen step, through every auto step after it.
        const body = await readBody(req);
        let project = projects.get(pid);
        let inst = project.flow.find((item) => item.key === body.step);
        if (!inst) return json(res, 400, { error: 'That project has no such step.' });
        if (body.config && typeof body.config === 'object') {
          // Settings typed into the step's own panel are kept for next time.
          const merged = steps.resolveConfig(steps.get(inst.step), { ...inst.config, ...body.config });
          project = projects.save(pid, { flow: project.flow.map((item) => (item.key === inst.key ? { ...item, config: merged } : item)) });
          inst = project.flow.find((item) => item.key === body.step);
        }
        const known = engine.position(pid);
        const needs = steps.get(inst.step).needs.length > 0;
        const codes = [...new Set(Array.isArray(body.codes) ? body.codes : [])].filter((code) => store.get(code) || known[code]);
        if (needs && !codes.length) return json(res, 400, { error: 'Nothing is selected.' });
        const lane = { browser: search, net: download }[steps.get(inst.step).lane];
        if (lane && lane.running) return json(res, 400, { error: lane === search ? 'A search is already running.' : 'A download is already running.' });
        const ctx = { ...ctxFor(pid), caption: body.caption, renderIds: Array.isArray(body.renderIds) ? body.renderIds : null, variantIds: Array.isArray(body.variantIds) ? body.variantIds : null };
        const opts = { single: body.single === true }; // "Download only": this step, not the automatic ones after it
        await engine.check(pid, inst.key, ctx, opts); // refuses now, before anything is downloaded
        engine.advance(pid, inst.key, codes, ctx, opts).catch(toast);
        return json(res, 200, { ok: true, queued: codes.length, steps: engine.chain(pid, inst.key, opts).map((item) => item.key) });
      }
      if (route === 'POST /api/review') {
        // Looking at the edited videos: throw one away (or turn the whole reel away), or edit them again.
        const body = await readBody(req);
        const project = projects.get(pid);
        const inst = project.flow.find((item) => item.step === 'quote');
        const qctx = inst ? { ...ctxFor(pid), project, config: inst.config, key: inst.key } : null;
        const gate = project.flow.find((item) => item.step === 'approve');
        const state = () => ({ ok: true, variants: quote.list(db, pid), captions: quote.captions(db, pid) });
        if (body.action === 'ignore') {
          // ✕ on an edited video throws that one away; when it was the reel's last, the reel is turned away.
          if (body.variant) {
            if (!qctx) return json(res, 400, { error: 'This project has no quote step.' });
            const gone = quote.discard(qctx, body.variant);
            if (gone.left === 0 && gate) engine.reject(pid, gate.key, [gone.code], 'Ignored by you');
            bus.emit({ type: 'runs', project: pid });
            return json(res, 200, state());
          }
          const code = String(body.code || '');
          const where = engine.position(pid)[code];
          // A found reel whose download failed has no runs yet: it is turned away at the step that brings it in.
          const found = !where && store.get(code) ? project.flow.find((item) => item.step === 'download') : null;
          if (!where && !found) return json(res, 400, { error: 'That reel is not in this project.' });
          const at = found || gate;
          if (!at) return json(res, 400, { error: 'This project has no Approve step.' });
          if (!engine.reject(pid, at.key, [code], 'Ignored by you').length) return json(res, 400, { error: 'That reel was already sent on.' });
          return json(res, 200, state());
        }
        if (body.action === 'edit') {
          // The edited videos you ticked (by id): the words typed in, or the next ones; and a caption for the reels they came from.
          // Or whole reels (by code): all their edited videos again.
          const ids = [...new Set((Array.isArray(body.variants) ? body.variants : []).map(Number).filter(Boolean))];
          const codes = [...new Set((Array.isArray(body.codes) ? body.codes : []).map(String))];
          if (!ids.length && !codes.length) return json(res, 400, { error: 'Tick some reels first.' });
          const rows = ids.map((id) => db.q('SELECT id, code FROM variants WHERE id = ? AND project_id = ?').get(id, pid));
          if (rows.some((row) => !row)) return json(res, 400, { error: 'One of those edited videos is not in this project.' });
          const reelCodes = [...new Set([...rows.map((row) => row.code), ...codes])];
          const known = engine.position(pid);
          if (reelCodes.some((c) => !known[c])) return json(res, 400, { error: 'One of those reels is not in this project.' });
          const text = String(body.quote || '').trim();
          const endQuote = String(body.endQuote || '').trim();
          const wantsCaption = typeof body.caption === 'string';
          if (wantsCaption && body.caption.length > 2200) return json(res, 400, { error: 'A caption can be at most 2,200 characters.' });
          const restyle = Boolean(text || endQuote || body.again);
          if (!restyle && !wantsCaption) return json(res, 400, { error: 'Nothing to change: write a quote, or a caption.' });
          if (restyle) {
            if (!qctx) return json(res, 400, { error: 'This project has no quote step.' });
            const out = await quote.apply(qctx, reelCodes, { again: true, only: ids.length ? ids : null, text, endText: endQuote });
            if (out.reject.length) return json(res, 400, { error: out.reject[0].reason });
          }
          if (wantsCaption) for (const code of reelCodes) quote.setCaption(db, pid, code, body.caption);
          bus.emit({ type: 'runs', project: pid });
          return json(res, 200, state());
        }
        return json(res, 400, { error: 'Unknown action.' });
      }
      if (route === 'POST /api/stop-download') {
        download.stop();
        return json(res, 200, { ok: true });
      }
      if (route === 'POST /api/clear') {
        const cleared = store.clearFound();
        engine.forget(pid, cleared);
        return json(res, 200, { ok: true, cleared });
      }
      if (req.method === 'POST' && (route === 'POST /api/open/downloads' || route === 'POST /api/open/output')) {
        // Shows where the reels, or the finished videos, are kept on this computer.
        const folder = route.endsWith('/output') ? outputDir : projects.dir(projects.get(pid));
        if (!fs.existsSync(folder)) return json(res, 404, { error: 'That folder does not exist yet.' });
        openExternally(folder);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
        // A reel's file: its name, or "<project folder>/<name>" for a project that has its own folder.
        const parts = url.pathname.slice('/files/'.length).split('/').map(decodeURIComponent);
        if (parts.length > 2 || parts.some((part) => !part || part === '..' || part === '.')) return json(res, 400, { error: 'Bad file name' });
        return sendFile(req, res, path.join(downloadDir, ...parts));
      }
      if (req.method === 'GET') {
        const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const file = path.resolve(PUBLIC_DIR, rel);
        if (file.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return sendFile(req, res, file);
      }
      json(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err instanceof NotInstalledError || err instanceof UserError || err instanceof steps.FlowError ? 400 : err.message === 'Bad path' ? 403 : 500;
      json(res, status, { error: err.message });
    }
  });

  return {
    server,
    bus,
    get store() {
      return storeFor(1);
    },
    storeFor,
    projects,
    engine,
    studio,
    /** Sends scheduled posts whose time has come (a timer does this every half minute). */
    sendDue: (opts) => (studio ? publish.sendDue(studio, opts) : null),
    instagram: ig,
    isBusy: () => search.running || download.running,
    listen(port = PORT) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          if (studio) {
            studio.start();
            tick = setInterval(() => publish.sendDue(studio), 30000);
            tick.unref();
            firstTick = setTimeout(() => publish.sendDue(studio), 2000);
            firstTick.unref();
          }
          resolve(server.address().port);
        });
      });
    },
    async close() {
      for (const res of clients) res.end();
      search.stop();
      download.stop();
      clearInterval(tick);
      clearTimeout(firstTick);
      for (const open of stores.values()) open.dispose();
      if (studio) await studio.close();
      db.close();
      await publish.close();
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
  console.log(`\n  Reel Studio is running: ${url}\n  Downloaded reels go to ${DOWNLOAD_DIR}\n  Finished videos go to ${OUTPUT_DIR}\n  Press Ctrl+C to quit.\n`);
  if (!process.env.REEL_NO_OPEN) openExternally(url);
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
