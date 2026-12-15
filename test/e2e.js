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

/** The usual copy of a reel (H.264) and, for its best copy, the picture (VP9) and the sound. */
function ensureSamples() {
  fs.mkdirSync(TMP, { recursive: true });
  const make = (name, args, min = 100_000) => {
    const file = path.join(TMP, name);
    if (!fs.existsSync(file) || fs.statSync(file).size < min) {
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args, file], { stdio: 'inherit' });
    }
    return file;
  };
  const picture = ['-f', 'lavfi', '-i', 'testsrc2=duration=3:size=480x270:rate=24'];
  return {
    sample: make('sample.mp4', [...picture, '-c:v', 'libx264', '-b:v', '1M', '-pix_fmt', 'yuv420p']),
    best: make('sample-best.mp4', [...picture, '-c:v', 'libvpx-vp9', '-crf', '18', '-b:v', '0', '-pix_fmt', 'yuv420p']),
    sound: make('sample-sound.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'aac', '-b:a', '64k'], 1_000),
  };
}

async function main() {
  const samples = ensureSamples();
  const mock = await startMock(samples);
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
    studio: false, // the remix studio has its own test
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

    step('the page: found reels wait under To download, ticked; two are downloaded from the page');
    {
      const { chromium } = require('playwright');
      const ui = await chromium.launch({ channel: 'chrome', headless: true });
      const page = await ui.newPage({ viewport: { width: 1280, height: 860 } });
      const errors = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await page.goto(base);
      const total = app.store.list().length;
      await page.waitForFunction((n) => document.querySelectorAll('#grid-todo .card').length === n, total, { timeout: 30000 });
      await page.waitForTimeout(800);
      assert.equal(await page.locator('#sec-downloaded').isHidden(), true, 'nothing is downloaded yet');
      assert.equal(await page.locator('#download-btn').textContent(), `Download ${total}`, 'new finds start ticked, with the count on the button');
      fs.mkdirSync(TMP, { recursive: true });
      await page.screenshot({ path: path.join(TMP, 'ui-found.png') });
      await page.click('#tick-todo');
      assert.equal(await page.locator('#download-btn').isDisabled(), true, 'the ticks are cleared');
      await page.locator('#grid-todo .card').nth(0).locator('.check').click();
      await page.locator('#grid-todo .card').nth(1).locator('.check').click();
      assert.equal(await page.locator('#download-btn').textContent(), 'Download 2');
      const fromPage = waitFor((e) => e.type === 'download' && !e.running, 120000, 'the download started from the page');
      await page.click('#download-btn');
      assert.equal((await fromPage).ok, 2, 'two reels downloaded from the page');
      // They move down to Downloaded, already ticked for the next step.
      await page.waitForFunction(
        (n) => document.querySelectorAll('#grid-downloaded .card.on').length === 2 && document.querySelectorAll('#grid-todo .card').length === n,
        total - 2,
        { timeout: 20000 },
      );
      assert.equal(
        await page.locator('#tabs button[data-tab="downloaded"]').evaluate((b) => b.classList.contains('on')),
        true,
        'after a download the Downloaded tab is in front',
      );
      await page.click('#tabs button[data-tab="todo"]');
      assert.equal(await page.locator('#sec-todo').isHidden(), false, 'a click brings its tab in front');
      assert.equal(await page.locator('#sec-downloaded').isHidden(), true, 'and only that tab is in front');
      await page.click('#tabs button[data-tab="downloaded"]');
      await page.screenshot({ path: path.join(TMP, 'ui-downloaded.png') });
      assert.deepEqual(errors, [], 'no errors in the page');
      await ui.close();
    }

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
    assert.equal(summary.ok, ids.length - 2, 'the rest: two were already downloaded from the page');
    assert.equal(summary.skipped, 2, 'those two are not fetched twice');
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
    // Ending in 5, the reel was uploaded in 1080p: its better copy is taken and joined.
    const best = ids.filter((code) => code.endsWith('5'));
    const via = records.reduce((acc, r) => ({ ...acc, [r.via]: (acc[r.via] || 0) + 1 }), {});
    assert.ok(best.length > 0, 'some kept reels have a better copy');
    assert.equal(via.dash, best.length, `1080p uploads got their better copy (${JSON.stringify(via)})`);
    assert.equal(via.ytdlp, expired, `expired links went through yt-dlp (${JSON.stringify(via)})`);
    assert.equal(via.direct, ids.length - expired - best.length, `the others were fetched directly (${JSON.stringify(via)})`);
    console.log(`${ids.length} reels: ${JSON.stringify(via)}`);
    const joined = JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', path.join(work, 'downloads', records.find((r) => r.via === 'dash').file)]),
    );
    assert.deepEqual(joined.streams.map((s) => `${s.codec_type}:${s.codec_name}`).sort(), ['audio:aac', 'video:vp9'], 'a better copy keeps its picture and gains its sound, unconverted');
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

    step('the page shows what was downloaded and plays a reel');
    const { chromium } = require('playwright');
    const ui = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await ui.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(base);
    // The Studio is off in this run, so the saved reels are simply "Downloaded".
    await page.waitForFunction((n) => document.querySelectorAll('#grid-downloaded .card').length === n && document.querySelector('#sec-downloaded').hidden === false, ids.length, {
      timeout: 20000,
    });
    assert.equal(await page.locator('#sec-todo').isHidden(), true, 'nothing is left to download');
    await page.waitForTimeout(600);
    fs.mkdirSync(TMP, { recursive: true });
    await page.screenshot({ path: path.join(TMP, 'ui.png') });
    await page.locator('#grid-downloaded .card').first().click();
    await page.waitForFunction(() => {
      const v = document.querySelector('#grid-downloaded .card video');
      return v && v.controls && !v.paused;
    }, null, { timeout: 20000 });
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
