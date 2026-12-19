'use strict';

/*
 * The one place tests get their world from: a stand-in Instagram, the real app on temporary folders,
 * a fake poster (nothing is ever posted), Demucs replaced by a plain audio extraction, short seed
 * clips made with ffmpeg, and a headless Chrome page when a test wants to drive the real UI.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.REEL_POSTER = 'fake';
process.env.POST_COOLDOWN_MS = '10';

const media = require('../src/studio/media');
const { createApp } = require('../src/server');
const { InstagramBrowser } = require('../src/browser');
const { startMock } = require('./mock-instagram');

const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(ROOT, 'test', 'tmp'); // seed media, made once

// Voice separation needs Demucs; the tests only need *a* voice track.
media.separateVoice = async (source, dest, _workDir, opts) => {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await media.run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-i', source, '-vn', '-ac', '2', '-ar', '44100', dest], opts);
};

const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the stand-in Instagram serves: a usual copy, a better copy (picture + sound), made once. */
function seedForMock() {
  fs.mkdirSync(CACHE, { recursive: true });
  const make = (name, args, min = 100_000) => {
    const file = path.join(CACHE, name);
    if (!fs.existsSync(file) || fs.statSync(file).size < min) ff([...args, file]);
    return file;
  };
  const picture = ['-f', 'lavfi', '-i', 'testsrc2=duration=3:size=480x270:rate=24'];
  return {
    sample: make('sample.mp4', [...picture, '-c:v', 'libx264', '-b:v', '1M', '-pix_fmt', 'yuv420p']),
    best: make('sample-best.mp4', [...picture, '-c:v', 'libvpx-vp9', '-crf', '18', '-b:v', '0', '-pix_fmt', 'yuv420p']),
    sound: make('sample-sound.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'aac', '-b:a', '64k'], 1_000),
  };
}

/** A clip with an optional "talking" voice: a tone on for 0.4s, off for 0.6s. */
function makeClip(file, { seconds, size = '540x960', voice = false }) {
  const talk = ['-f', 'lavfi', '-i', `sine=frequency=300:duration=${seconds}`, '-af', "volume='if(lt(mod(t,1),0.4),1,0)':eval=frame"];
  const args = ['-f', 'lavfi', '-i', `testsrc2=duration=${seconds}:size=${size}:rate=24`, ...(voice ? talk : []), '-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
  if (voice) args.push('-c:a', 'aac', '-shortest');
  ff([...args, file]);
  return file;
}

function makeSong(file, seconds = 8) {
  ff(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=' + seconds, '-t', String(seconds), file]);
  return file;
}

/**
 * Starts the app. `withMock: false` leaves Instagram out (tests that only make videos).
 * Pass `work` (and `mock`) to start again on the folders of an earlier stack: a restart.
 */
async function startStack({ withMock = true, studio = true, work = null, mock = null, ownsMock = null } = {}) {
  const ownsWork = !work;
  work = work || fs.mkdtempSync(path.join(os.tmpdir(), 'reel-test-'));
  const dirs = { dataDir: path.join(work, 'data'), downloadDir: path.join(work, 'downloads'), outputDir: path.join(work, 'output') };
  fs.mkdirSync(dirs.downloadDir, { recursive: true });
  const ownMock = ownsMock ?? (!mock && withMock);
  if (!mock && withMock) mock = await startMock(seedForMock());
  const browser = mock
    ? new InstagramBrowser({ profileDir: path.join(work, 'profile'), headless: true, baseUrl: mock.url, loginCheck: async () => true })
    : null;
  const app = createApp({ ...dirs, browser, studio, fast: true, reelUrl: mock ? (reel) => `${mock.url}/p/${reel.code}/` : null });
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const events = [];
  app.bus.on((event) => events.push(event));

  const stack = { app, base, work, dirs, mock, events, ownsWork, ownsMock: ownMock, ui: null, pageErrors: [] };

  /** JSON in, JSON out; `.status` on the answer is the HTTP status. A Buffer body is sent as it is. */
  stack.api = async (method, route, body) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + route, { method, headers: body && !raw ? { 'Content-Type': 'application/json' } : {}, body: body ? (raw ? body : JSON.stringify(body)) : undefined });
    const data = await res.json().catch(() => ({}));
    Object.defineProperty(data, 'status', { value: res.status });
    return data;
  };

  /** Resolves with the next bus event the predicate accepts (looking only at events from now on). */
  stack.waitFor = (predicate, ms, label) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      const off = app.bus.on((event) => {
        if (!predicate(event)) return;
        clearTimeout(timer);
        off();
        resolve(event);
      });
    });

  /** Polls until fn() is truthy. */
  stack.until = async (fn, ms, label) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await fn();
      if (value) return value;
      if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
      await sleep(100);
    }
  };

  /** Waits until the studio has nothing left to do, then returns its state. */
  stack.settle = async (label = 'the studio', ms = 180000) => {
    const idle = () => {
      const s = app.studio.state();
      const busy = s.current || s.counts.pending || s.counts.rendering || s.reels.some((r) => r.queued && (r.stage === 'new' || r.stage === 'separating'));
      return busy ? null : s;
    };
    return stack.until(idle, ms, label);
  };

  /** Runs a search through the real route and waits for it to end. */
  stack.search = async (hashtags, extra = {}) => {
    const done = stack.waitFor((e) => e.type === 'search' && !e.running, 300000, 'the search to end');
    const started = await stack.api('POST', '/api/p/1/run', { step: 'find', config: { hashtags, minViews: 100000, ...extra } });
    if (!started.ok) throw new Error(`search refused: ${started.error}`);
    await done;
  };

  stack.addSong = async (seconds = 8) => {
    const file = makeSong(path.join(work, `song-${seconds}.wav`), seconds);
    const added = await stack.api('POST', '/api/studio/songs?filename=song.wav&name=Seed%20song', fs.readFileSync(file));
    if (!added.ok) throw new Error(`song refused: ${added.error}`);
    return { file, id: added.id };
  };

  /** A headless Chrome page on the real UI. Errors thrown in the page are collected in stack.pageErrors. */
  stack.page = async () => {
    const { chromium } = require('playwright');
    stack.ui = stack.ui || (await chromium.launch({ channel: 'chrome', headless: true }));
    const page = await stack.ui.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('pageerror', (err) => stack.pageErrors.push(err.message));
    await page.goto(base);
    return page;
  };

  stack.stop = async ({ keepWork = false, keepMock = false } = {}) => {
    await stack.ui?.close().catch(() => {});
    await app.close();
    if (mock && stack.ownsMock && !keepMock) await mock.close();
    if (stack.ownsWork && !keepWork) fs.rmSync(work, { recursive: true, force: true });
  };

  /** Stops the app and starts it again on the same folders, as quitting and reopening would. */
  stack.restart = async () => {
    await stack.stop({ keepWork: true, keepMock: true });
    const again = await startStack({ withMock, studio, work, mock, ownsMock: ownMock });
    again.ownsWork = stack.ownsWork;
    again.ownsMock = stack.ownsMock;
    return again;
  };

  return stack;
}

module.exports = { startStack, makeClip, makeSong, ff, sleep, media, ROOT };
