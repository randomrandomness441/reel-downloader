'use strict';

/**
 * Runs the real app against the stand-in for Instagram: a headless Chrome
 * scrolls the keyword results page, each reel's view count is looked up, reels
 * are filtered, then downloaded in batches (straight from the CDN, and through
 * yt-dlp when the link is expired).
 * Usage: node test/e2e.js [--keep]   (--keep leaves the browser open so you can watch)
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { startMock } = require('./mock-instagram');
const { createApp } = require('../src/server');
const { InstagramBrowser } = require('../src/browser');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'test', 'tmp');
const MIN_VIEWS = 100000;
const TAGS = ['aura', 'auraedits'];
const keep = process.argv.includes('--keep');

function ensureSample() {
  fs.mkdirSync(TMP, { recursive: true });
  const file = path.join(TMP, 'sample.mp4');
  if (!fs.existsSync(file) || fs.statSync(file).size < 100_000) {
    execFileSync(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=480x270:rate=24', '-c:v', 'libx264', '-b:v', '1M', '-pix_fmt', 'yuv420p', file],
      { stdio: 'inherit' },
    );
  }
  return file;
}

async function main() {
  const sample = ensureSample();
  const mock = await startMock({ sample });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-dl-e2e-'));
  const browser = new InstagramBrowser({
    profileDir: path.join(work, 'profile'),
    headless: !keep,
    baseUrl: mock.url,
    loginCheck: async () => true,
  });
  const app = createApp({
    dataDir: path.join(work, 'data'),
    downloadDir: path.join(work, 'downloads'),
    browser,
    fast: !keep,
    // Points yt-dlp at the stand-in's post page; normally the reel's own address is used.
    reelUrl: (reel) => `${mock.url}/p/${reel.code}/`,
  });
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const events = [];
  app.bus.on((event) => events.push(event));
  const waitFor = (predicate, ms, label) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      const off = app.bus.on((event) => {
        if (!predicate(event)) return;
        clearTimeout(timer);
        off();
        resolve(event);
      });
    });
  const post = async (route, body) => {
    const res = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return res.json();
  };
  const step = (name) => console.log(`\n== ${name}`);

  try {
    step(`search: ${TAGS.length} hashtags`);
    const started = Date.now();
    const done = waitFor((e) => e.type === 'search' && !e.running, 300000, 'the search to finish');
    assert.equal((await post('/api/search', { hashtags: '#, !!', minViews: MIN_VIEWS })).error, 'Type at least one hashtag.');
    const body = { hashtags: TAGS.join(', '), minViews: MIN_VIEWS, maxScrolls: 80, maxReels: 500, maxLookups: 200 };
    assert.equal((await post('/api/search', body)).ok, true);
    assert.equal((await post('/api/search', body)).error, 'A search is already running.');
    await done;
    console.log(`finished in ${((Date.now() - started) / 1000).toFixed(1)}s`);

    for (const tag of TAGS) {
      const all = mock.reelsFor(tag);
      const videos = all.filter((r) => !mock.isPhoto(r));
      const expected = videos.filter((r) => r.views >= MIN_VIEWS).map((r) => r.code).sort();
      const shared = videos.filter((r) => r.code.startsWith('shared'));
      const kept = app.store.list().filter((r) => r.hashtags.includes(tag)).map((r) => r.code).sort();
      assert.deepEqual(kept, expected, `reels kept for #${tag}`);
      assert.equal(kept.length, new Set(kept).size, `no reel twice for #${tag}`);
      for (const photo of all.filter(mock.isPhoto)) assert.equal(app.store.get(photo.code), null, `photo ${photo.code} is skipped`);
      for (const code of expected) {
        const reel = videos.find((r) => r.code === code);
        const record = app.store.get(code);
        assert.equal(record.views, reel.views, `exact view count for ${code}`);
        assert.equal(record.videoUrl.startsWith('http'), true, `video link for ${code}`);
        assert.equal(record.username, reel.username, `account name for ${code}`);
      }
      const stats = events.find((e) => e.type === 'tag:done' && e.tag === tag);
      assert.equal(stats.found, videos.length, `every video, and no photo, seen for #${tag}`);
      assert.equal(
        stats.lookedUp,
        videos.length - (TAGS.indexOf(tag) === 0 ? 0 : shared.length),
        `view counts looked up for #${tag}: reels already checked under an earlier hashtag are not requested again`,
      );
      console.log(`#${tag}: ${stats.found} reels found, ${stats.passed} kept, ${shared.length} shared with other hashtags`);
    }
    // The same reel under several hashtags is one card that lists them all.
    const sharedKept = app.store.list().filter((r) => r.code.startsWith('shared'));
    const sharedPassers = mock.reelsFor(TAGS[0]).filter((r) => r.code.startsWith('shared') && r.views >= MIN_VIEWS).length;
    assert.equal(sharedKept.length, sharedPassers, 'each shared reel is in the list exactly once');
    for (const reel of sharedKept) {
      assert.deepEqual(reel.hashtags, TAGS, `${reel.code} carries every hashtag it was found under`);
    }
    assert.ok(events.filter((e) => e.type === 'status' && /resting/.test(e.message)).length >= 3, 'batches pause between each other');

    step('diagnostics: the search can be understood afterwards');
    const debug = await fetch(`${base}/api/debug`).then((r) => r.json());
    assert.ok(debug.diag.responses.some((r) => r.path === 'post-info-request' && r.harvested > 0), 'the view-count request is summarised');
    assert.ok(debug.diag.pages.some((p) => p.kind === 'hashtag' && /\/explore\/search\/keyword\//.test(p.url)), 'the results page is described');

    step('download: every kept reel, ten per batch');
    const ids = app.store.list().map((r) => r.code);
    const finished = waitFor((e) => e.type === 'download' && !e.running, 300000, 'the download to finish');
    assert.equal((await post('/api/download', { ids, minViews: MIN_VIEWS })).queued, ids.length);
    const summary = await finished;
    const records = app.store.list();
    assert.equal(summary.ok, ids.length);
    assert.equal(summary.failed, 0, 'no failed downloads');
    assert.ok(records.every((r) => r.status === 'downloaded'), 'all marked downloaded');
    const files = fs.readdirSync(path.join(work, 'downloads'));
    assert.equal(files.length, ids.length, 'one file per reel');
    assert.ok(files.every((name) => !name.startsWith('.') && name.endsWith('.mp4')), 'no leftover part files');
    for (const name of files) {
      assert.ok(fs.statSync(path.join(work, 'downloads', name)).size >= 100_000, `${name} is a full video`);
    }
    // Shortcodes ending in 3 carry an expired link in the stand-in, so they must take the slow road.
    const expired = ids.filter((code) => code.endsWith('3')).length;
    const via = records.reduce((acc, r) => ({ ...acc, [r.via]: (acc[r.via] || 0) + 1 }), {});
    assert.equal(via.ytdlp, expired, `expired links went through yt-dlp (${JSON.stringify(via)})`);
    assert.equal(via.direct, ids.length - expired, `working links were fetched directly (${JSON.stringify(via)})`);
    console.log(`${ids.length} reels: ${JSON.stringify(via)}`);
    const archive = fs.readFileSync(path.join(work, 'data', 'archive.txt'), 'utf8').split('\n').filter((l) => l.includes('instagram'));
    assert.equal(archive.length, ids.length, 'the archive lists them all');
    assert.equal(fs.existsSync(path.join(work, 'data', 'cookies.txt')), false, 'the session file is deleted afterwards');

    step('download again: nothing is fetched twice');
    const again = waitFor((e) => e.type === 'download' && !e.running, 60000, 'the second download');
    await post('/api/download', { ids: ids.slice(0, 5), minViews: MIN_VIEWS });
    assert.equal((await again).skipped, 5);

    step('stop: a running search can be stopped');
    const stopped = waitFor((e) => e.type === 'search' && !e.running, 120000, 'the stopped search');
    await post('/api/search', { hashtags: TAGS.join(', '), minViews: MIN_VIEWS });
    await post('/api/stop-search');
    await stopped;
    const last = events.filter((e) => e.type === 'status' && e.phase === 'idle').pop();
    console.log(`search ended with: ${last.message}`);
    assert.ok(/stopped|finished/i.test(last.message));

    step('the page shows the grid and plays a downloaded reel');
    const { chromium } = require('playwright');
    const ui = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await ui.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(base);
    await page.waitForFunction((n) => document.querySelectorAll('.card').length === n && document.querySelectorAll('.badge.downloaded').length === n, ids.length, {
      timeout: 20000,
    });
    await page.waitForTimeout(600);
    fs.mkdirSync(TMP, { recursive: true });
    await page.screenshot({ path: path.join(TMP, 'ui.png') });
    await page.locator('.card').first().locator('.play').click();
    await page.waitForFunction(() => document.querySelector('.card video') && document.querySelector('.card video').readyState >= 1, null, {
      timeout: 20000,
    });
    assert.deepEqual(errors, [], 'no errors in the page');
    const file = encodeURIComponent(app.store.list()[0].file);
    const range = await fetch(`${base}/files/${file}`, { headers: { Range: 'bytes=0-99' } });
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 100, 'seeking in a video works (byte ranges)');
    await ui.close();
    console.log(`screenshot: ${path.join(TMP, 'ui.png')}`);

    console.log('\nE2E PASSED');
  } finally {
    await app.close();
    await mock.close();
    if (!keep) fs.rmSync(work, { recursive: true, force: true });
    else console.log(`kept: ${work}`);
  }
}

main().catch((err) => {
  console.error('\nE2E FAILED');
  console.error(err);
  process.exit(1);
});
