'use strict';

/**
 * Runs the Studio end to end on short seed clips: reels in downloads/, a song and a photo
 * uploaded through the real routes, the worker's steps one after another, then every tab
 * of the page in headless Chrome. Demucs is replaced by a plain audio extraction, so no
 * model is needed and the whole run takes under a minute.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const media = require('../src/studio/media');
const { createApp } = require('../src/server');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, 'test', 'tmp');

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-e2e-'));
  const dirs = { dataDir: path.join(work, 'data'), downloadDir: path.join(work, 'downloads'), outputDir: path.join(work, 'output') };
  fs.mkdirSync(dirs.downloadDir);
  const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  // "Talking": a tone on for 0.4s, off for 0.6s.
  const talk = (d) => ['-f', 'lavfi', '-i', `sine=frequency=300:duration=${d}`, '-af', "volume='if(lt(mod(t,1),0.4),1,0)':eval=frame"];
  const clips = [
    ['wide_4s', 4, '480x270', true], // landscape, with voice: the song is longer, so photos follow
    ['tall_9.5s', 9.5, '540x960', true], // a little longer than the song: trimmed
    ['silent_8.4s', 8.4, '540x960', false], // the same length, no sound
    ['long_15s', 15, '540x960', false], // far too long: skipped
  ];
  for (const [name, d, size, sound] of clips) {
    const args = ['-f', 'lavfi', '-i', `testsrc2=duration=${d}:size=${size}:rate=24`, ...(sound ? talk(d) : []), '-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
    if (sound) args.push('-c:a', 'aac', '-shortest');
    ff([...args, path.join(dirs.downloadDir, `${name}.mp4`)]);
  }
  const song = path.join(work, 'song.wav');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=8', '-t', '8', song]);
  const photo = path.join(work, 'photo.png');
  ff(['-f', 'lavfi', '-i', 'color=c=0x2255aa:s=1080x1920', '-frames:v', '1', photo]);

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
    const reel = (s, id) => s.reels.find((r) => r.id === id);
    const render = (s, id) => s.renders.find((r) => r.reel_id === id);
    const shape = (s) => s.renders.map((r) => [r.reel_id, r.status, r.mode, r.out_duration]).sort();
    const step = (name) => console.log(`\n== ${name}`);

    step('a song, lyrics and a photo are uploaded');
    assert.equal((await api('POST', '/api/studio/songs?filename=song.wav&name=Seed%20song', fs.readFileSync(song))).ok, true);
    assert.equal(app.studio.state().songs[0].volume, 1, 'default volume stays 1 when omitted');
    assert.equal((await api('PATCH', '/api/studio/songs/1', { lyrics: 'first line\nsecond line\nthird line' })).ok, true);
    assert.equal((await api('POST', '/api/studio/photos?filename=photo.png', fs.readFileSync(photo))).ok, true);
    step('nothing is made until reels are picked');
    for (let i = 0; i < 160 && app.studio.state().reels.filter((r) => r.duration != null).length < clips.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 250));
    let s = await settle('the uploads');
    assert.deepEqual(s.counts, {}, 'no video is started on its own');
    assert.ok(s.reels.every((r) => !r.queued), 'every downloaded reel waits');
    assert.equal(reel(s, 'wide_4s').duration, 4, 'a waiting reel is measured all the same, so that it can be listed');
    assert.deepEqual(s.reels.filter((r) => r.fits).map((r) => r.id).sort(), ['silent_8.4s', 'tall_9.5s', 'wide_4s'], 'the list tells which reels the song fits');

    step('picked reels each get a video, in the way their length calls for');
    assert.equal((await api('POST', '/api/studio/reels/queue', { ids: clips.map(([name]) => name) })).queued, clips.length);
    if (process.platform === 'darwin') assert.ok(app.studio.awake, 'the Studio keeps the Mac awake while it has work');
    s = await settle('the first pass');
    assert.equal(app.studio.awake, null, 'and lets the Mac sleep again once it is idle');
    assert.ok(s.reels.every((r) => r.queued));
    assert.deepEqual(s.reels.map((r) => r.stage), clips.map(() => 'ready'), 'every reel is ready');
    assert.equal(reel(s, 'wide_4s').has_audio, 1);
    assert.equal(reel(s, 'silent_8.4s').has_audio, 0, 'a reel without sound is known');
    assert.equal(reel(s, 'wide_4s').voice_mode, 'mute', 'a new reel starts muted, so only the song is heard');
    assert.deepEqual(shape(s), [
      ['long_15s', 'skipped', null, null],
      ['silent_8.4s', 'done', 'exact', 8],
      ['tall_9.5s', 'done', 'trim', 8],
      ['wide_4s', 'done', 'extend', 8],
    ]);
    assert.match(render(s, 'long_15s').reason, /7\.0s longer/);
    for (const r of s.renders.filter((x) => x.status === 'done')) {
      const info = await media.probe(path.join(dirs.outputDir, r.output));
      assert.deepEqual([info.width, info.height], [1080, 1920], `${r.reel_id}: an upright picture`);
      assert.ok(Math.abs(info.video - 8) < 0.1 && Math.abs(info.audio - 8) < 0.1, `${r.reel_id}: 8 seconds of picture and of sound`);
      const { err } = await media.run('ffmpeg', ['-hide_banner', '-nostdin', '-i', path.join(dirs.outputDir, r.output), '-vn', '-af', 'volumedetect', '-f', 'null', '-']);
      assert.ok(Number(/mean_volume: (-?[\d.]+) dB/.exec(err)[1]) > -40, `${r.reel_id}: not silent`);
    }

    step('the page');
    const { chromium } = require('playwright');
    ui = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await ui.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(base);
    // The cards with a Save link are the finished videos; a "too long" card shows the reel itself.
    await page.waitForFunction((n) => {
      const done = [...document.querySelectorAll('#grid-finished .card')].filter((c) => c.querySelector('.save'));
      return done.length === n && done.every((c) => c.querySelector('video').readyState >= 1);
    }, 3, { timeout: 20000 }).catch(async (err) => {
      console.error('PAGE AT FAILURE:', JSON.stringify(await page.evaluate(() => ({
        sections: ['sec-todo', 'sec-downloaded', 'sec-finished'].map((id) => `${id}:${document.getElementById(id).hidden ? 'hidden' : document.querySelectorAll(`#grid-${id.slice(4)} .card`).length}`),
        cards: [...document.querySelectorAll('#grid-finished .card')].map((c) => `${c.dataset.reel}:${c.dataset.sig.slice(0, 90)} save=${Boolean(c.querySelector('.save'))} video=${c.querySelector('video')?.readyState}/${c.querySelector('video')?.error?.code}`),
        status: document.getElementById('status').textContent,
        toast: document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent,
      })), null, 1), 'errors:', JSON.stringify(errors));
      throw err;
    });

    step('the voice setting of one reel redoes only its video, and leaves a playing video alone');
    // New reels start muted, so this one is switched to keeping its voice first.
    assert.equal((await api('POST', '/api/studio/reels/wide_4s/voice', { mode: 'keep' })).ok, true);
    s = await settle('the reel that keeps its voice');
    assert.match(render(s, 'wide_4s').output, /v2\.mp4$/, 'made again as a new file');
    // Someone is watching another reel's video while the Studio works.
    await page.evaluate(async () => {
      const v = document.querySelector('#grid-finished .card[data-reel="tall_9.5s"] video');
      v.dataset.watching = '1';
      v.muted = true;
      v.loop = true;
      await v.play();
    });
    const before = Object.fromEntries(s.renders.map((r) => [r.reel_id, r.output]));
    assert.equal((await api('POST', '/api/studio/reels/wide_4s/voice', { mode: 'mute' })).ok, true);
    assert.equal((await api('POST', '/api/studio/reels/wide_4s/voice', { mode: 'louder' })).error, 'Voice must be keep or mute.');
    s = await settle('the muted reel');
    assert.match(render(s, 'wide_4s').output, /v3\.mp4$/, 'made again as a new file');
    assert.equal(fs.existsSync(path.join(dirs.outputDir, before.wide_4s)), false, 'the old video is removed');
    for (const id of ['tall_9.5s', 'silent_8.4s']) assert.equal(render(s, id).output, before[id], `${id} is left alone`);
    await page.waitForFunction(() => [...document.querySelectorAll('#grid-finished .card[data-reel="wide_4s"] .save')].some((a) => a.getAttribute('href').includes('v3')), null, {
      timeout: 10000,
    });
    const watching = await page.evaluate(() => {
      const v = document.querySelector('#grid-finished video[data-watching]');
      return Boolean(v) && !v.paused && v.currentTime > 0;
    });
    assert.equal(watching, true, 'the video that was playing is still the same one, and still playing');

    step('a change to the song redoes every video');
    assert.equal((await api('PATCH', '/api/studio/songs/1', { start_offset: 1 })).ok, true);
    s = await settle('the edited song');
    assert.deepEqual(shape(s), [
      ['long_15s', 'skipped', null, null],
      ['silent_8.4s', 'done', 'trim', 7],
      ['tall_9.5s', 'done', 'trim', 7],
      ['wide_4s', 'done', 'extend', 7],
    ]);

    step('the page: one step under another, and the sheets behind the header');
    fs.mkdirSync(TMP, { recursive: true });
    const shown = await page.evaluate(() => ({
      finished: !document.querySelector('#sec-finished').hidden,
      downloaded: !document.querySelector('#sec-downloaded').hidden,
      todo: !document.querySelector('#sec-todo').hidden,
      cards: document.querySelectorAll('#grid-finished .card').length,
      song: document.querySelector('#song-btn').textContent,
      make: document.querySelector('#make-btn').disabled,
    }));
    assert.deepEqual(shown, { finished: true, downloaded: false, todo: false, cards: 4, song: 'Seed song  ⌄', make: true }, 'finished videos, nothing left to make, the song in the header');
    assert.equal(await page.locator('#tabs button[data-tab="finished"]').evaluate((b) => b.classList.contains('on')), true, 'the Finished tab is in front');
    await page.click('#tabs button[data-tab="downloaded"]');
    assert.equal(await page.locator('#empty-downloaded').isVisible(), true, 'an empty tab says so');
    await page.click('#tabs button[data-tab="finished"]');
    await page.waitForFunction(() => [...document.querySelectorAll('#grid-finished .card')].filter((c) => c.querySelector('.save')).every((c) => c.querySelector('video').readyState >= 1), null, {
      timeout: 20000,
    });
    await page.screenshot({ path: path.join(TMP, 'studio-page.png'), fullPage: true });
    for (const [button, sheet, name] of [
      ['song-btn', 'sheet-songs', 'songs'],
      ['settings-btn', 'sheet-settings', 'settings'],
      ['activity-btn', 'sheet-activity', 'activity'],
    ]) {
      await page.click(`#${button}`);
      await page.waitForSelector(`#${sheet}:not([hidden])`, { timeout: 5000 });
      await page.screenshot({ path: path.join(TMP, `studio-${name}.png`) });
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#backdrop').isHidden(), true, `${name} closes with Escape`);
    }
    assert.deepEqual(errors, [], 'no errors in the page');
    console.log(`screenshots: ${path.join(TMP, 'studio-page.png')} and studio-<sheet>.png`);

    step('a reel that arrives later waits under Downloaded until it is ticked there');
    ff(['-f', 'lavfi', '-i', 'testsrc2=duration=6:size=540x960:rate=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dirs.downloadDir, 'late_6s.mp4')]);
    app.studio.wake();
    for (let i = 0; i < 160 && !app.studio.state().reels.some((r) => r.id === 'late_6s' && r.duration != null); i += 1) await new Promise((resolve) => setTimeout(resolve, 250));
    s = await settle('the late reel');
    assert.equal(reel(s, 'late_6s').queued, 0, 'it is not in the pipeline');
    assert.equal(reel(s, 'late_6s').fits, true);
    assert.equal(s.renders.length, 4, 'nothing was made from it');
    await page.waitForFunction(() => document.querySelectorAll('#grid-downloaded .card').length === 1 && !document.querySelector('#sec-downloaded').hidden, null, { timeout: 10000 });
    assert.equal(await page.locator('#tabs button[data-tab="downloaded"]').evaluate((b) => b.classList.contains('on')), true, 'a reel that has just arrived brings the Downloaded tab in front');
    assert.equal(await page.locator('#make-btn').isDisabled(), true, 'nothing ticked: the button is off');
    await page.screenshot({ path: path.join(TMP, 'studio-downloaded.png') });
    await page.click('#grid-downloaded .card .check');
    assert.equal(await page.locator('#make-btn').textContent(), 'Make 1 reel');
    await page.click('#make-btn');
    s = await settle('the late reel');
    assert.equal(render(s, 'late_6s').status, 'done', 'made once it was picked');
    await page.waitForFunction(() => document.querySelector('#sec-downloaded').hidden, null, { timeout: 10000 });

    step('deleting the song removes its videos');
    assert.equal((await api('DELETE', '/api/studio/songs/1')).ok, true);
    assert.deepEqual(fs.readdirSync(dirs.outputDir, { recursive: true }).filter((f) => f.endsWith('.mp4')), []);
    assert.deepEqual(app.studio.state().counts, {});

    console.log('\nSTUDIO E2E PASSED');
  } finally {
    await ui?.close().catch(() => {});
    media.separateVoice = realSeparate;
    if (app) await app.close();
    if (process.argv.includes('--keep')) console.log(`kept: ${work}`);
    else fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nSTUDIO E2E FAILED');
  console.error(err);
  process.exit(1);
});
