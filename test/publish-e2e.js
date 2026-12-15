'use strict';

/**
 * Drives the Post tab of the real page in headless Chrome with the composer faked
 * (REEL_POSTER=fake, so no Chrome window opens and nothing reaches Instagram):
 * adding an account through the page, the round-robin post of a finished video, the
 * guard against posting it twice, and a second account taking the next turn.
 * Behind it a short seed clip is rendered, with the voice separated plainly, so no
 * Demucs is needed and the whole run takes under a minute.
 * Usage: node --no-warnings=ExperimentalWarning test/publish-e2e.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const media = require('../src/studio/media');

process.env.REEL_POSTER = 'fake';
process.env.POST_COOLDOWN_MS = '10';

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'test', 'tmp');

async function main() {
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
    await page.goto(base);
    await page.waitForFunction(() => document.getElementById('n-finished').textContent === '1', null, { timeout: 15000 });

    step('the Post tab opens with no account yet');
    await page.click('#tabs button[data-tab="publish"]');
    await page.waitForFunction(() => document.getElementById('accounts').textContent.includes('No account yet.'), null, { timeout: 5000 });
    assert.equal(await page.locator('#sec-publish').isVisible(), true, 'the Post pane is in front');
    assert.equal(await page.locator('#post-batch').isDisabled(), true, 'the button waits for an account and a video');

    step('Add an account signs @fake_user in through the fake window');
    await page.click('#add-account');
    await page.waitForFunction(() => document.getElementById('accounts').textContent.includes('@fake_user'), null, { timeout: 10000 });
    await page.waitForFunction(() => document.getElementById('adding-note').textContent.includes('Added'), null, { timeout: 10000 });

    step('the finished video is listed and can be ticked');
    await page.waitForFunction(() => document.querySelectorAll('#post-list input[data-render]').length === 1, null, { timeout: 10000 });
    await page.click('#tick-videos');
    await page.waitForFunction(() => !document.getElementById('post-batch').disabled, null, { timeout: 5000 });
    assert.match(await page.locator('#post-batch').textContent(), /Post 1 video to 1 account/);

    step('the post goes out on the second click');
    await page.click('#post-batch');
    assert.equal(await page.locator('#post-batch').textContent(), 'Post these publicly?', 'the first click only asks');
    await page.click('#post-batch');
    await page.waitForFunction(() => document.querySelectorAll('#post-history a').length === 1, null, { timeout: 15000 });
    const link = await page.locator('#post-history a').first().textContent();
    assert.ok(link.startsWith('Posted'), 'the history says Posted');
    const rows = app.studio.db.prepare('SELECT p.media_code, p.permalink, p.error, a.username FROM posts p JOIN accounts a ON a.id = p.account_id').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].username, 'fake_user');
    assert.match(rows[0].media_code, /^FAKE\d+$/, 'the fake composer answered with a code');
    assert.equal(rows[0].error, null);

    step('the posted video is disabled in the list and cannot be posted again');
    await page.waitForFunction(() => document.querySelector('#post-list input[data-render]').disabled, null, { timeout: 10000 });
    assert.match(await page.locator('#post-list span.name small').first().textContent(), /posted to every account/);
    assert.equal(await page.locator('#post-batch').isDisabled(), true, 'nothing tickable, nothing to post');

    step('a second account is added by hand, and the same video turns to it');
    app.studio.db.prepare('INSERT INTO accounts (username, profile_dir, created_at) VALUES (?,?,?)').run('second_user', 'accounts/second_user', Date.now());
    await page.click('#tabs button[data-tab="publish"]'); // refills the page
    await page.waitForFunction(() => document.getElementById('accounts').textContent.includes('@second_user'), null, { timeout: 5000 });
    await page.waitForFunction(() => !document.querySelector('#post-list input[data-render]').disabled, null, { timeout: 5000 });
    assert.match(await page.locator('#post-list span.name small').first().textContent(), /posted to 1 account/);
    await page.click('#tick-videos');
    await page.waitForFunction(() => !document.getElementById('post-batch').disabled, null, { timeout: 5000 });
    await page.fill('#batch-caption', 'Rihaayi 🎶 #reels #explore');
    await page.click('#post-batch');
    assert.equal(await page.locator('#post-batch').textContent(), 'Post these publicly?', 'the first click only asks');
    await page.click('#post-batch');
    await page.waitForFunction(() => document.querySelectorAll('#post-history a').length === 2, null, { timeout: 15000 });
    const rows2 = app.studio.db.prepare('SELECT p.media_code, a.username FROM posts p JOIN accounts a ON a.id = p.account_id ORDER BY p.id').all();
    assert.deepEqual(
      rows2.map((r) => r.username),
      ['fake_user', 'second_user'],
      'the same video went to the account that had not had it yet',
    );

    step('the accounts list can lose an account');
    await page.locator('#accounts > div', { hasText: '@second_user' }).locator('button').click();
    await page.waitForFunction(() => !document.getElementById('accounts').textContent.includes('@second_user'), null, { timeout: 5000 });

    fs.mkdirSync(TMP, { recursive: true });
    await page.screenshot({ path: path.join(TMP, 'post-tab.png'), fullPage: true });

    assert.deepEqual(errors, [], 'no errors in the page');
    console.log(`\nscreenshot: ${path.join(TMP, 'post-tab.png')}`);
    console.log('\nPUBLISH E2E PASSED');
  } finally {
    await ui?.close().catch(() => {});
    media.separateVoice = realSeparate;
    if (app) await app.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nPUBLISH E2E FAILED');
  console.error(err);
  process.exit(1);
});
