'use strict';

/*
 * Making videos, without a browser: how a song fits a reel, what is remade when something changes,
 * and that nothing is made until a reel is picked. Real ffmpeg on short seed clips.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startStack, makeClip, media } = require('./helpers');

test('making videos', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ withMock: false });
  t.after(() => stack.stop());
  const { api, app, dirs } = stack;
  const reelState = (s, id) => s.reels.find((r) => r.id === id);
  const renderOf = (s, id) => s.renders.find((r) => r.reel_id === id);
  const shape = (s) => s.renders.map((r) => [r.reel_id, r.status, r.mode, r.out_duration]).sort();
  const measured = (n) => app.studio.state().reels.filter((r) => r.duration != null).length === n;

  const clips = {
    'wide_4s': { seconds: 4, size: '480x270', voice: true }, // shorter than the 8s song: photos follow the reel
    'tall_9.5s': { seconds: 9.5, voice: true }, // a little longer: cut to the song
    'silent_8.4s': { seconds: 8.4 }, // about the same length
    'long_15s': { seconds: 15 }, // far too long
  };
  for (const [name, spec] of Object.entries(clips)) makeClip(path.join(dirs.downloadDir, `${name}.mp4`), spec);
  app.studio.wake();
  await stack.addSong(8);
  await stack.until(() => measured(4), 60000, 'the clips to be measured');

  await t.test('nothing is made until reels are picked; the list says which reels the song fits', async () => {
    const s = await stack.settle();
    assert.deepEqual(s.counts, {}, 'no video started by itself');
    assert.ok(s.reels.every((r) => !r.queued));
    assert.deepEqual(s.reels.filter((r) => r.fits).map((r) => r.id).sort(), ['silent_8.4s', 'tall_9.5s', 'wide_4s']);
  });

  await t.test('the timing rule: extend, exact, trim, and too long; every video upright, 8 seconds, with sound', async () => {
    assert.equal((await api('POST', '/api/studio/reels/queue', { ids: Object.keys(clips) })).queued, 4);
    const s = await stack.settle('the first pass');
    assert.deepEqual(shape(s), [
      ['long_15s', 'skipped', null, null],
      ['silent_8.4s', 'done', 'exact', 8],
      ['tall_9.5s', 'done', 'trim', 8],
      ['wide_4s', 'done', 'extend', 8],
    ]);
    assert.match(renderOf(s, 'long_15s').reason, /7\.0s longer/, 'the reason says by how much');
    for (const r of s.renders.filter((x) => x.status === 'done')) {
      const file = path.join(dirs.outputDir, r.output);
      const info = await media.probe(file);
      assert.deepEqual([info.width, info.height], [1080, 1920], `${r.reel_id}: upright`);
      assert.ok(Math.abs(info.video - 8) < 0.1 && Math.abs(info.audio - 8) < 0.1, `${r.reel_id}: eight seconds of picture and sound`);
      const { err } = await media.run('ffmpeg', ['-hide_banner', '-nostdin', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-']);
      assert.ok(Number(/mean_volume: (-?[\d.]+) dB/.exec(err)[1]) > -40, `${r.reel_id}: the song is heard`);
    }
    assert.equal(reelState(s, 'wide_4s').voice_mode, 'mute', 'a reel starts muted, so only the song is heard');
  });

  await t.test('the voice setting remakes only that reel; its old video is removed', async () => {
    const before = Object.fromEntries(app.studio.state().renders.map((r) => [r.reel_id, r.output]));
    assert.equal((await api('POST', '/api/studio/reels/wide_4s/voice', { mode: 'keep' })).ok, true);
    assert.equal((await api('POST', '/api/studio/reels/wide_4s/voice', { mode: 'louder' })).error, 'Voice must be keep or mute.');
    const s = await stack.settle('the reel that keeps its voice');
    assert.match(renderOf(s, 'wide_4s').output, /v2\.mp4$/, 'a new file');
    assert.equal(fs.existsSync(path.join(dirs.outputDir, before.wide_4s)), false, 'the old one is gone');
    for (const id of ['tall_9.5s', 'silent_8.4s']) assert.equal(renderOf(s, id).output, before[id], `${id} was left alone`);
  });

  await t.test('a reel that arrives later waits to be picked', async () => {
    makeClip(path.join(dirs.downloadDir, 'late_6s.mp4'), { seconds: 6 });
    app.studio.wake();
    await stack.until(() => measured(5), 60000, 'the late clip to be measured');
    let s = await stack.settle();
    assert.equal(reelState(s, 'late_6s').queued, 0);
    assert.equal(s.renders.length, 4, 'nothing was made from it');
    assert.equal((await api('POST', '/api/studio/reels/queue', { ids: ['late_6s'] })).queued, 1);
    s = await stack.settle('the late reel');
    assert.equal(renderOf(s, 'late_6s').status, 'done', 'made once it was picked');
  });

  await t.test('a change to the song remakes every video', async () => {
    const before = app.studio.state().renders.filter((r) => r.status === 'done').map((r) => r.output).sort();
    assert.equal((await api('PATCH', '/api/studio/songs/1', { start_offset: 1 })).ok, true);
    const s = await stack.settle('the edited song');
    assert.deepEqual(
      shape(s).filter((r) => r[1] === 'done').map((r) => r[0]),
      ['late_6s', 'silent_8.4s', 'tall_9.5s', 'wide_4s'],
      'every video was made again',
    );
    const after = s.renders.filter((r) => r.status === 'done').map((r) => r.output).sort();
    assert.ok(after.every((o) => !before.includes(o)), 'each one is a new file');
    assert.equal(renderOf(s, 'tall_9.5s').out_duration, 7, 'and follows the new start of the song');
  });

  await t.test('deleting the song removes its videos from the disk', async () => {
    assert.equal((await api('DELETE', '/api/studio/songs/1')).ok, true);
    assert.deepEqual(fs.readdirSync(dirs.outputDir, { recursive: true }).filter((f) => f.endsWith('.mp4')), []);
    assert.deepEqual(app.studio.state().counts, {});
  });
});
