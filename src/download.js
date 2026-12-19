'use strict';

const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const { wait, rand, isAbort } = require('./util');

/** Delays in milliseconds. Ranges are [min, max]. Downloads run one at a time, never in parallel. */
const DEFAULT_PACING = {
  batchSize: 10,
  itemPause: [1500, 3500],
  batchCooldown: [60000, 90000],
};

const MIN_BYTES = 50 * 1024;
const YTDLP_TIMEOUT = 4 * 60 * 1000;
const VIDEO_EXT = /\.(mp4|webm|mkv|mov)$/i;

const safeName = (s) =>
  String(s || '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
const fileNameFor = (reel) => `${safeName(reel.username) || 'reel'}_${reel.code}.mp4`;
const findFile = (dir, code) =>
  fs.existsSync(dir) ? fs.readdirSync(dir).find((name) => name.includes(`_${code}.`) && VIDEO_EXT.test(name)) : undefined;

const secs = (ms) => `${Math.round(ms / 1000)}s`;

/** Saves what a link points to in `tmp`. It comes straight from Instagram's CDN: no Instagram API is involved. */
async function fetchTo(url, tmp, { userAgent, referer, onProgress, signal, minBytes = MIN_BYTES }) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { headers: { 'User-Agent': userAgent, Referer: referer, Accept: '*/*' }, signal: controller.signal });
    if (!res.ok) throw new Error(`the video link answered HTTP ${res.status}`);
    const type = res.headers.get('content-type') || '';
    if (!/video|audio|octet-stream|binary/i.test(type)) throw new Error(`the video link returned "${type || 'no content type'}" instead of a video`);
    const total = Number(res.headers.get('content-length')) || null;
    let received = 0;
    let last = 0;
    const counter = new Transform({
      transform(chunk, _enc, done) {
        received += chunk.length;
        const now = Date.now();
        if (now - last > 400) {
          last = now;
          onProgress(total ? Math.min(100, Math.round((received / total) * 100)) : null);
        }
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(tmp));
    if (received < minBytes) throw new Error('the file is too small to be a reel');
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Saves the video straight from Instagram's CDN. No Instagram API is involved. */
async function fetchToFile(reel, deps) {
  const tmp = path.join(deps.dir, `.${reel.code}.part`);
  try {
    await fetchTo(reel.videoUrl, tmp, deps);
    const file = fileNameFor(reel);
    await fsp.rename(tmp, path.join(deps.dir, file));
    return file;
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

const runProgram = promisify(execFile);

/** Puts the picture and the sound of the best copy into one file. Nothing is converted. */
async function joinCopy(video, audio, out) {
  const tmp = path.join(path.dirname(out), `.${path.basename(out)}.part`);
  try {
    await runProgram('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', video, '-i', audio, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', tmp]);
    await fsp.rename(tmp, out);
    return out;
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (err.code === 'ENOENT') throw new Error('ffmpeg is not installed');
    throw new Error(String(err.stderr || err.message).trim().split('\n').pop() || 'ffmpeg could not join the files');
  }
}

/**
 * The best copy, when it is bigger than the usual one: the picture and the sound come as two
 * files from the CDN and are joined here. No Instagram API is involved either.
 */
async function dashToFile(reel, deps) {
  const video = path.join(deps.dir, `.${reel.code}.video.part`);
  const audio = path.join(deps.dir, `.${reel.code}.audio.part`);
  try {
    await fetchTo(reel.dashVideo, video, deps);
    await fetchTo(reel.dashAudio, audio, { ...deps, minBytes: 1024 });
    return path.basename(await joinCopy(video, audio, path.join(deps.dir, fileNameFor(reel))));
  } finally {
    await fsp.rm(video, { force: true }).catch(() => {});
    await fsp.rm(audio, { force: true }).catch(() => {});
  }
}

function runYtDlp(bin, args, { signal, timeout }) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr });
    };
    const onAbort = () => child.kill('SIGKILL');
    const timer = setTimeout(onAbort, timeout);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => (stderr += `\n${err.message}`));
    child.on('close', (code) => finish(code ?? -1));
  });
}

/** yt-dlp with the browser's session: for reels whose direct video link is missing or expired. */
async function ytdlpDownload(reel, deps) {
  const { dir, archiveFile, cookiesFile, minViews, ytdlp, signal, ensureCookies, reelUrl } = deps;
  await ensureCookies();
  const args = [
    '--no-playlist', '--no-update', '--no-progress', '--no-color', '--no-warnings',
    '--cookies', cookiesFile,
    '--output', path.join(dir, '%(uploader)s_%(id)s.%(ext)s'),
    '--download-archive', archiveFile,
    '--retries', '2', '--fragment-retries', '2',
    '--sleep-requests', '3',
  ];
  // Only trust yt-dlp to re-check the view count when ours was a guess from the page.
  if (reel.views == null || reel.source === 'dom') args.push('--match-filters', `view_count>=${minViews}`);
  args.push(reelUrl ? reelUrl(reel) : reel.url);
  // Downloads run one at a time, so any video file that appears meanwhile is this one's.
  const before = new Set(await fsp.readdir(dir).catch(() => []));
  const { code, stderr } = await runYtDlp(ytdlp, args, { signal, timeout: YTDLP_TIMEOUT });
  const file = (await fsp.readdir(dir).catch(() => [])).find((name) => !before.has(name) && VIDEO_EXT.test(name));
  if (file) return { ok: true, file, via: 'ytdlp' };
  const reason = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /ERROR|skipp|filter|unavailable|login|private|not available/i.test(l))
    .pop()
    .replace(/^ERROR:\s*/i, '');
  return { ok: false, error: reason || `yt-dlp exited with code ${code}`, aborted: signal.aborted };
}

async function downloadOne(reel, deps) {
  await fsp.mkdir(deps.dir, { recursive: true });
  // A bigger copy exists (a reel uploaded in 1080p): take that one.
  if (reel.dashVideo && reel.dashAudio && (reel.dashHeight || 0) > (reel.videoHeight || 0)) {
    try {
      deps.hit?.('download_cdn');
      return { ok: true, file: await dashToFile(reel, deps), via: 'dash' };
    } catch (err) {
      if (isAbort(err)) throw err;
      deps.onFallback(`the sharpest copy was not available (${err.message}); taking the usual one`);
    }
  }
  if (reel.videoUrl) {
    try {
      deps.hit?.('download_cdn');
      const file = await fetchToFile(reel, deps);
      return { ok: true, file, via: 'direct' };
    } catch (err) {
      if (isAbort(err)) throw err;
      deps.onFallback(`the direct link had expired (${err.message}); fetching it another way`);
    }
  }
  deps.hit?.('download_ytdlp');
  return ytdlpDownload(reel, deps);
}

/**
 * Downloads the given reels ten at a time with a long rest between batches.
 * Marks each one queued -> downloading -> downloaded (or failed) on the store.
 */
async function runDownload(codes, deps) {
  const { store, emit, signal, pacing, archiveFile } = deps;
  for (const code of codes) {
    const reel = store.get(code);
    if (reel && reel.status !== 'downloaded') store.update(code, { status: 'queued', error: null, progress: null });
  }
  const archived = new Set(
    fs.existsSync(archiveFile) ? fs.readFileSync(archiveFile, 'utf8').split('\n').map((l) => l.trim().split(/\s+/).pop()).filter(Boolean) : [],
  );
  const summary = { ok: 0, failed: 0, skipped: 0, stopped: false };
  const total = codes.length;
  let done = 0;
  const tick = (extra) => emit({ type: 'download', running: true, done, total, ...extra });
  tick();
  try {
    for (let i = 0; i < codes.length; i++) {
      const reel = store.get(codes[i]);
      const already = reel && reel.status === 'downloaded';
      const onDisk = reel && archived.has(reel.code) && findFile(deps.dir, reel.code);
      if (!reel || already || onDisk) {
        if (onDisk && !already) store.update(reel.code, { status: 'downloaded', file: onDisk });
        summary.skipped += 1;
        done += 1;
        tick();
        continue;
      }
      if (signal.aborted) {
        summary.stopped = true;
        break;
      }
      if (i > 0 && i % pacing.batchSize === 0) {
        const rest = rand(...pacing.batchCooldown);
        emit({ type: 'status', phase: 'download', message: `Resting ${secs(rest)} before the next batch of ${pacing.batchSize}` });
        tick({ resting: rest });
        await wait(rest, signal);
      }
      store.update(reel.code, { status: 'downloading', error: null, progress: reel.videoUrl ? 0 : null });
      let result;
      try {
        result = await downloadOne(reel, {
          ...deps,
          reel,
          onProgress: (progress) => store.update(reel.code, { progress }),
          onFallback: (reason) => emit({ type: 'toast', level: 'warn', message: `${reel.code}: ${reason}` }),
        });
      } catch (err) {
        if (isAbort(err)) throw err;
        result = { ok: false, error: err.message };
      }
      if (!result.ok && signal.aborted) {
        // Stopped half-way through this one: leave it for next time instead of calling it a failure.
        summary.stopped = true;
        break;
      }
      if (result.ok) {
        fs.appendFileSync(archiveFile, `instagram ${reel.code}\n`);
        store.update(reel.code, { status: 'downloaded', file: result.file, via: result.via, progress: 100, downloadedAt: Date.now() });
        summary.ok += 1;
      } else {
        if (result.aborted) summary.stopped = true;
        store.update(reel.code, { status: 'failed', error: result.error, progress: null });
        summary.failed += 1;
      }
      done += 1;
      tick();
      if (i < codes.length - 1) await wait(rand(...pacing.itemPause), signal);
    }
  } finally {
    // Whatever never got its turn goes back to "found".
    for (const code of codes) {
      const reel = store.get(code);
      if (reel && (reel.status === 'queued' || reel.status === 'downloading')) store.update(code, { status: 'found', progress: null });
    }
    await deps.removeCookies?.();
    emit({ type: 'download', running: false, done, total, ...summary });
  }
  return summary;
}

module.exports = { runDownload, downloadOne, DEFAULT_PACING, fileNameFor, findFile };
