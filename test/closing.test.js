'use strict';

/*
 * The closing quote: when the reel ends and the song plays on, a strong line comes in over that part.
 * A reel of 10 seconds and a song of 24 make a video that is mostly "after the reel". The quote is drawn
 * in headless Chrome; posting is not involved.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { startStack, makeClip, makeSong, media } = require('./helpers');

const frame = (file, t) =>
  execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=36:64,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 20 });
const differ = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;

test('a closing quote comes in after the reel ends, while the song plays on', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ withMock: false });
  t.after(() => stack.stop());
  const { app, api, dirs } = stack;
  const pid = (await api('POST', '/api/projects', { name: 'Closing', template: 'review' })).id;
  makeClip(path.join(dirs.downloadDir, 'closing', 'one.mp4'), { seconds: 10, voice: true });
  app.studio.wake();
  const state = () => api('GET', `/api/p/${pid}/studio/state`);
  await stack.until(async () => (await state()).reels.length === 1, 60000, 'the clip');
  assert.equal((await api('POST', `/api/p/${pid}/studio/songs?filename=long.wav&name=Long`, fs.readFileSync(makeSong(path.join(stack.work, 'long.wav'), 24)))).ok, true);
  const code = (await state()).reels[0].code;
  await api('POST', `/api/p/${pid}/run`, { step: 'make', codes: [code] });
  await stack.until(async () => (await api('GET', `/api/p/${pid}/state`)).runs[code]?.passed.includes('quote'), 240000, 'the quote');

  const render = (await state()).renders.find((r) => r.status === 'done');
  assert.equal(render.mode, 'extend', 'the song is longer than the reel, so the video goes on after it');
  const made = path.join(dirs.outputDir, render.output);
  const snap = () => api('GET', `/api/p/${pid}/state`);
  const variants = (await snap()).variants.filter((v) => v.code === code);
  assert.deepEqual(variants.map((v) => v.recipe).sort(), ['typed', 'words']);
  for (const v of variants) {
    const edited = path.join(dirs.outputDir, v.file);
    assert.ok(v.endQuote && v.endQuote.length > 10, `${v.recipe}: a closing quote was chosen`);
    assert.ok(Math.abs(media.reelLength(await media.probe(edited)) - media.reelLength(await media.probe(made))) < 0.2, 'same length as the made video');
    assert.ok(differ(frame(made, 8), frame(edited, 8)) < 2, 'the end of the reel itself is untouched');
    assert.ok(differ(frame(made, 16), frame(edited, 16)) > 6, 'after the reel ends, the picture is dimmed and the quote is on it');
  }
  assert.notEqual(variants[0].endQuote, variants[1].endQuote, 'each style has its own closing line');

  // The closing quote can be typed in for one video; the other keeps its own.
  const typed = await api('POST', `/api/p/${pid}/review`, { action: 'edit', variants: [variants[0].id], endQuote: 'Built in silence.' });
  assert.equal(typed.variants.find((v) => v.id === variants[0].id).endQuote, 'Built in silence.');
  assert.equal(typed.variants.find((v) => v.id === variants[1].id).endQuote, variants[1].endQuote, 'the other one is untouched');
  const long = await api('POST', `/api/p/${pid}/review`, { action: 'edit', variants: [variants[0].id], endQuote: 'word '.repeat(40).trim() });
  assert.match(long.error, /too long|under 90/);
  const again = await api('POST', `/api/p/${pid}/review`, { action: 'edit', codes: [code], again: true });
  assert.notEqual(again.variants.find((v) => v.id === variants[0].id).endQuote, 'Built in silence.', 'editing again picks another closing quote');

  // Switched off in the step's settings: no closing quote.
  const flow = (await api('GET', `/api/p/${pid}/state`)).project.flow;
  const step = flow.find((i) => i.step === 'quote');
  step.config.endQuote = false;
  assert.equal((await api('PUT', `/api/p/${pid}/project`, { flow })).ok, true);
  const off = await api('POST', `/api/p/${pid}/review`, { action: 'edit', codes: [code], again: true });
  assert.ok(off.variants.filter((v) => v.code === code).every((v) => v.endQuote === null), 'switched off, none is added');
  assert.deepEqual(stack.pageErrors, []);
});
