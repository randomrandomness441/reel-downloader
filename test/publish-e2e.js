'use strict';

/**
 * Drives the Publish tab of the real page in headless Chrome, against a stand-in for
 * Instagram's API: the tokens that connect, the sound search, one reel posted with a sound
 * attached and one with the sound kept in the video, and the guard against posting twice.
 * Behind it a short seed clip is rendered, with the voice separated plainly, so no Demucs is
 * needed and the whole run takes under a minute.
 * Usage: node --no-warnings=ExperimentalWarning test/publish-e2e.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const media = require('../src/studio/media');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'test', 'tmp');

const FB_OK = 'facebook-token-that-is-long-enough';
const IG_OK = 'instagram-token-that-is-long-enough';

/** The stand-in. It remembers what it was asked, so the requests can be checked. */
function startStandIn() {
  const seen = { containers: [], uploads: [], polls: 0 };
  const refuse = (res, message, code) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message, code, error_subcode: 33, fbtrace_id: 'X' } }));
  };
  const ok = (res, data) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stand-in');
    const [, host, route] = url.pathname.split('/');
    const token = url.searchParams.get('access_token');
    if (url.pathname.endsWith('/me/accounts')) {
      const pages = token === FB_OK ? [
        { id: 'p1', name: 'Main Page', access_token: 'PAGE_TOK', instagram_business_account: { id: 'ig1', username: 'artist' } },
        { id: 'p2', name: 'Bare Page', access_token: 'PAGE2', instagram_business_account: null },
      ] : [{ id: 'p9', name: 'Bare', access_token: 'PAGE9', instagram_business_account: null }];
      return ok(res, { data: pages });
    }
    if (route === 'me') {
      if (host === 'facebook') return token === FB_OK ? ok(res, { id: 'fbu', name: 'Me' }) : refuse(res, 'Invalid OAuth access token.', 190);
      return token === IG_OK ? ok(res, { user_id: 'ig9', username: 'solo' }) : refuse(res, 'Invalid token', 190);
    }
    if (route === 'ig_audio') {
      if (token !== 'PAGE_TOK' || url.searchParams.get('user_id') !== 'ig1') return refuse(res, 'Not allowed', 10);
      return ok(res, { audio: url.searchParams.get('search_query') === 'Rihaayi' ? [{ audio_id: 9001, title: 'Rihaayi', display_artist: 'Someone', audio_type: 'music', duration_in_ms: 185000 }] : [] });
    }
    if (req.method === 'POST' && /\/(ig1|ig9)\/media$/.test(url.pathname)) {
      let body = '';
      req.on('data', (d) => (body += d));
      return req.on('end', () => {
        const form = Object.fromEntries(new URLSearchParams(body));
        seen.containers.push({ token, igUser: url.pathname.split('/')[2], form });
        if (form.upload_type !== 'resumable' || form.media_type !== 'REELS') return refuse(res, 'Unsupported media', 100);
        ok(res, { id: 'c1', uri: `http://127.0.0.1:${server.address().port}/${host}-upload/c1` });
      });
    }
    if (/-upload\/c1$/.test(url.pathname)) {
      let size = 0;
      req.on('data', (d) => (size += d.length));
      return req.on('end', () => {
        seen.uploads.push({ token: req.headers.authorization, offset: req.headers.offset, fileSize: req.headers.file_size, size });
        ok(res, { success: true });
      });
    }
    if (url.pathname.endsWith('/c1')) {
      seen.polls += 1;
      return ok(res, { status_code: seen.polls % 2 ? 'IN_PROGRESS' : 'FINISHED' });
    }
    if (url.pathname.endsWith('/media_publish')) {
      const igUser = url.pathname.split('/')[2];
      return ok(res, { id: `m-${igUser}` });
    }
    if (/\/m-(ig1|ig9)$/.test(url.pathname)) return ok(res, { permalink: `https://www.instagram.com/reel/${url.pathname.split('/')[2]}/` });
    refuse(res, `Unknown route ${req.method} ${url.pathname}`, 1);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function main() {
  // The posting code reads these when it loads, so they are set before it is required.
  const standIn = await startStandIn();
  process.env.PUBLISH_FB_HOST = `${standIn.base}/facebook`;
  process.env.PUBLISH_IG_HOST = `${standIn.base}/instagram`;
  process.env.PUBLISH_POLL_MS = '10';
  const { createApp } = require('../src/server');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-e2e-'));
  const dirs = { dataDir: path.join(work, 'data'), downloadDir: path.join(work, 'downloads'), outputDir: path.join(work, 'output') };
  fs.mkdirSync(dirs.downloadDir);
  const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  // "Talking": a tone on for 0.4s, off for 0.6s.
  const talk = (d) => ['-f', 'lavfi', '-i', `sine=frequency=300:duration=${d}`, '-af', "volume='if(lt(mod(t,1),0.4),1,0)':eval=frame"];
  ff(['-f', 'lavfi', '-i', 'testsrc2=duration=4:size=540x960:rate=24', ...talk(4), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(dirs.downloadDir, 'clip_4s.mp4')]);
  const song = path.join(work, 'song.wav');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=8', '-t', '8', song]);

  const realSeparate = media.separateVoice;
  media.separateVoice = async (source, dest, _workDir, opts) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await media.run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-i', source, '-vn', '-ac', '2', '-ar', '44100', dest], opts);
  };

  let app = null;
  let ui = null;
  try {
    app = createApp(dirs);
    for (const key of Object.keys(dirs)) assert.ok(app.studio[key].startsWith(work), `${key} stays inside the test folder`);
    const port = await app.listen(0);
    const base = `http://127.0.0.1:${port}`;
    const api = async (method, route, body) => {
      const data = Buffer.isBuffer(body) ? body : body && JSON.stringify(body);
      const res = await fetch(base + route, { method, headers: data && !Buffer.isBuffer(data) ? { 'Content-Type': 'application/json' } : {}, body: data || undefined });
      return res.json();
    };
    /** Waits until the worker has nothing left to do. */
    const settle = async (label) => {
      for (let i = 0; i < 600; i += 1) {
        const s = app.studio.state();
        const busy = s.current || s.counts.pending || s.counts.rendering || s.reels.some((r) => r.queued && (r.stage === 'new' || r.stage === 'separating'));
        if (!busy) return s;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(`Timed out waiting for ${label}`);
    };
    const step = (name) => console.log(`\n== ${name}`);

    step('the seed clip is rendered');
    assert.equal((await api('POST', '/api/studio/songs?filename=song.wav&name=Seed%20song', fs.readFileSync(song))).ok, true);
    for (let i = 0; i < 160 && !app.studio.state().reels.some((r) => r.id === 'clip_4s' && r.duration != null); i += 1) await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal((await api('POST', '/api/studio/reels/queue', { ids: ['clip_4s'] })).queued, 1);
    const s = await settle('the render');
    const render = s.renders.find((r) => r.reel_id === 'clip_4s');
    assert.equal(render.status, 'done', 'the seed clip became a finished video');
    assert.ok(fs.existsSync(path.join(dirs.outputDir, render.output)), 'the finished video is on disk');

    step('the page');
    const { chromium } = require('playwright');
    ui = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await ui.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    /** A toast sits over the bottom of the page until it hides itself. */
    const toastGone = () => page.waitForFunction(() => document.getElementById('toast').hidden, null, { timeout: 10000 });
    await page.goto(base);
    await page.waitForFunction(() => document.querySelectorAll('#post-video option').length >= 2, null, { timeout: 10000 });

    step('the Publish tab opens on an empty bench');
    await page.click('#tabs button[data-tab="publish"]');
    await page.waitForFunction(() => document.getElementById('accounts').textContent.includes('No account connected yet.'), null, { timeout: 5000 });
    assert.equal(await page.locator('#sec-publish').isVisible(), true, 'the Publish pane is in front');

    step('a Facebook token connects @artist');
    await page.fill('#token', FB_OK);
    await page.click('#connect');
    await page.waitForFunction(() => document.getElementById('accounts').textContent.includes('@artist'), null, { timeout: 10000 });

    step('the sound search lists Rihaayi');
    await page.selectOption('#audio-account', 'ig1');
    await page.fill('#audio-query', 'Rihaayi');
    await page.click('#audio-search');
    await page.waitForFunction(() => document.getElementById('audio-results').textContent.includes('Rihaayi'), null, { timeout: 10000 });

    step('a test post with a sound attached');
    await page.selectOption('#post-account', 'ig1');
    await page.selectOption('#post-video', { index: 1 });
    assert.match(await page.locator('#post-video option:checked').textContent(), /clip_4s/, 'the finished video stays chosen after the page repaints (the render id arrives as a number, so fillSelect drops it)');
    await page.check('input[name="sound"][value="attach"]');
    await page.selectOption('#post-audio', '9001');
    await page.selectOption('#video-volume', '1');
    await page.fill('#audio-name', 'Artist – Rihaayi');
    await toastGone();
    await page.click('#post');
    await page.waitForFunction(() => document.getElementById('post').textContent === 'Post it publicly?', null, { timeout: 5000 });
    await page.click('#post');
    await page.waitForFunction(() => document.getElementById('post-result').textContent.includes('View the reel'), null, { timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll('#post-history a').length === 1, null, { timeout: 10000 });
    fs.mkdirSync(TMP, { recursive: true });
    await page.screenshot({ path: path.join(TMP, 'publish-tab.png'), fullPage: true });

    step('the same video does not go to the same account twice');
    await page.selectOption('#post-account', 'ig1');
    await page.selectOption('#post-video', { index: 1 });
    await page.check('input[name="sound"][value="video"]');
    await toastGone();
    await page.click('#post');
    await page.waitForFunction(() => document.getElementById('post').textContent === 'Post it publicly?', null, { timeout: 5000 });
    await page.click('#post');
    await page
      .waitForFunction(() => document.getElementById('post-result').textContent.includes('already been posted'), null, { timeout: 30000 })
      .catch(async (err) => {
        console.error('PAGE AT FAILURE:', JSON.stringify(await page.evaluate(() => ({ result: document.getElementById('post-result').textContent, toast: document.getElementById('toast').textContent, video: document.getElementById('post-video').value, account: document.getElementById('post-account').value }))));
        throw err;
      });

    step('an Instagram token connects @solo as well');
    await page.fill('#token', IG_OK);
    await page.click('#connect');
    await page.waitForFunction(() => document.getElementById('accounts').textContent.includes('@solo'), null, { timeout: 10000 });

    step('@solo posts the same video with the sound kept in it');
    await page.selectOption('#post-account', 'ig9');
    await page.selectOption('#post-video', { index: 1 });
    await page.check('input[name="sound"][value="video"]');
    // The sound name from the first post does not belong to this one.
    await page.fill('#audio-name', '');
    await toastGone();
    await page.click('#post');
    await page.waitForFunction(() => document.getElementById('post').textContent === 'Post it publicly?', null, { timeout: 5000 });
    await page.click('#post');
    await page.waitForFunction(() => document.querySelector('#post-result a'), null, { timeout: 30000 });

    step('the history shows both posts');
    await page.waitForFunction(() => document.querySelectorAll('#post-history a').length === 2, null, { timeout: 10000 });
    const history = await page.evaluate(() => [...document.querySelectorAll('#post-history a')].map((a) => a.textContent));
    assert.ok(history.every((t) => t.startsWith('Posted')), 'both links say Posted');

    step('what the stand-in received');
    const withAudio = standIn.seen.containers.filter((c) => 'audio_configuration' in c.form);
    assert.equal(withAudio.length, 1, 'exactly one container creation carried an audio_configuration');
    assert.deepEqual(JSON.parse(withAudio[0].form.audio_configuration), { audio_id: '9001', audio_volume: 100, video_volume: 1 });
    assert.equal(withAudio[0].form.audio_name, 'Artist – Rihaayi');
    assert.equal(withAudio[0].igUser, 'ig1');
    assert.equal(withAudio[0].token, 'PAGE_TOK', 'the Page token posts, not the login token');
    const plain = standIn.seen.containers.filter((c) => !('audio_configuration' in c.form));
    assert.equal(plain.length, 1, 'the other post made one container of its own');
    assert.equal('audio_name' in plain[0].form, false, 'a reel that keeps its sound carries no audio_name');
    assert.equal(plain[0].igUser, 'ig9');
    assert.equal(standIn.seen.uploads.length, 2, 'two videos were uploaded');
    assert.ok(standIn.seen.uploads.every((u) => u.offset === '0'), 'every upload started at offset 0');

    assert.deepEqual(errors, [], 'no errors in the page');
    console.log(`\nscreenshot: ${path.join(TMP, 'publish-tab.png')}`);
    console.log('\nPUBLISH E2E PASSED');
  } finally {
    await ui?.close().catch(() => {});
    media.separateVoice = realSeparate;
    if (app) await app.close();
    standIn.server.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nPUBLISH E2E FAILED');
  console.error(err);
  process.exit(1);
});
