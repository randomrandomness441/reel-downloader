'use strict';

/*
 * A reel longer than the song. By default it is turned away ("too long": more than 3 seconds over).
 * With the Make step's "cut to the song" on, it is cut to the song and made like any other.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startStack, makeClip, makeSong, media } = require('./helpers');

test('planning: a long reel is turned away, or cut to the song when the setting is on', () => {
  const off = media.planTiming(63, 40, 0);
  assert.equal(off.status, 'skipped');
  assert.match(off.reason, /longer than the song/);
  const on = media.planTiming(63, 40, 0, { cutLong: true });
  assert.deepEqual([on.status, on.mode, on.duration], ['pending', 'trim', 40]);
  assert.equal(media.planTiming(42, 40, 0).mode, 'trim', 'a reel only a little longer was always cut');
  assert.equal(media.planTiming(20, 40, 0, { cutLong: true }).mode, 'extend', 'a short reel is unchanged by the setting');
});

test('a long reel in a project with the setting on is made, and one without is too long', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ withMock: false });
  t.after(() => stack.stop());
  const { app, api, dirs } = stack;
  const on = (await api('POST', '/api/projects', { name: 'Cut', template: 'review' })).id; // the review template turns it on
  const off = (await api('POST', '/api/projects', { name: 'Keep', template: 'remix' })).id;
  for (const slug of ['cut', 'keep']) makeClip(path.join(dirs.downloadDir, slug, 'long.mp4'), { seconds: 20, voice: true });
  app.studio.wake();
  const song = fs.readFileSync(makeSong(path.join(stack.work, 'short.wav'), 8));
  for (const [pid, name] of [[on, 'cut'], [off, 'keep']]) {
    await stack.until(async () => (await api('GET', `/api/p/${pid}/studio/state`)).reels.length === 1, 60000, `the ${name} clip`);
    assert.equal((await api('POST', `/api/p/${pid}/studio/songs?filename=s.wav&name=Short`, song)).ok, true);
  }
  const reel = async (pid) => (await api('GET', `/api/p/${pid}/studio/state`)).reels[0];
  assert.equal((await reel(on)).fits, true, 'with the setting on, the 20 s reel fits an 8 s song');
  assert.equal((await reel(off)).fits, false, 'with it off, it is too long');
  assert.match((await reel(off)).fitReason, /longer than the song/);

  const code = (await reel(on)).code;
  await api('POST', `/api/p/${on}/run`, { step: 'make', codes: [code] });
  await stack.until(async () => (await api('GET', `/api/p/${on}/studio/state`)).renders.some((r) => r.status === 'done'), 120000, 'the cut video');
  const render = (await api('GET', `/api/p/${on}/studio/state`)).renders.find((r) => r.status === 'done');
  assert.equal(render.mode, 'trim');
  const info = await media.probe(path.join(dirs.outputDir, render.output));
  assert.ok(Math.abs(media.reelLength(info) - 8) < 0.3, `the video is as long as the song, not the reel (${media.reelLength(info)} s)`);

  // Turning the setting off later turns the reel away again; turning it on later lets it through.
  const flow = (await api('GET', `/api/p/${off}/state`)).project.flow;
  flow.find((i) => i.step === 'make').config.cutLong = true;
  assert.equal((await api('PUT', `/api/p/${off}/project`, { flow })).ok, true);
  await stack.until(async () => (await reel(off)).fits === true, 20000, 'the reel to fit after the setting changed');
  assert.deepEqual(stack.pageErrors, []);
});
