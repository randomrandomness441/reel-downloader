'use strict';

/*
 * The step factory, through the real server: a project's flow is checked and saved, a step can be
 * put between two others and turn reels away with a reason, a manual step stops the chain, a step
 * can refuse before any work is done, settings really steer a step, and all of it outlives a restart.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const steps = require('../src/flow/steps');
const { startStack } = require('./helpers');

// A step that is not built in: this is all it takes to add one.
const turnedAway = new Set();
steps.define({
  id: 'screen',
  label: 'Screen',
  needs: 'file',
  gives: 'file',
  gate: 'auto',
  async run(_ctx, codes) {
    return { pass: codes.filter((code) => !turnedAway.has(code)), reject: codes.filter((code) => turnedAway.has(code)).map((code) => ({ code, reason: 'Screened out' })) };
  },
});

const files = (dir) => fs.readdirSync(dir).filter((n) => !n.startsWith('.'));
const flowOf = (...ids) => ids.map((step) => ({ step }));

test('the step factory', { timeout: 600000 }, async (t) => {
  let stack = await startStack();
  t.after(() => stack.stop());

  await t.test('a step carries its settings, and the flow is checked before it is saved', async () => {
    const catalog = await stack.api('GET', '/api/steps');
    const make = catalog.steps.find((s) => s.id === 'make');
    assert.deepEqual([make.needs, make.gives, make.gate], [['file'], 'video', 'auto']);
    assert.ok(catalog.steps.find((s) => s.id === 'find').config.some((f) => f.key === 'hashtags'), 'find offers its hashtags as a setting');
    assert.ok(catalog.steps.some((s) => s.id === 'screen'), 'a step defined by a test is offered like any other');

    const bad = await stack.api('PUT', '/api/p/1/project', { flow: flowOf('download', 'find') });
    assert.equal(bad.status, 400);
    assert.match(bad.error, /Download needs a link/);
    assert.equal((await stack.api('PUT', '/api/p/1/project', { flow: flowOf('find', 'nope') })).status, 400);
    const live = await stack.api('POST', '/api/flow/validate', { flow: flowOf('find', 'make') });
    assert.match(live.problems[0], /Make with the song needs a file/, 'the editor can ask without saving');
    const state = await stack.api('GET', '/api/p/1/state');
    assert.deepEqual(state.project.flow.map((i) => i.step), ['find', 'download', 'make', 'post'], 'refused changes leave the flow alone');
  });

  await t.test('settings steer the step: the search uses the hashtags typed in the step, and they are kept', async () => {
    const none = await stack.api('POST', '/api/p/1/run', { step: 'find', config: { hashtags: '' } });
    assert.equal(none.status, 400);
    assert.match(none.error, /at least one hashtag/);
    const done = stack.waitFor((e) => e.type === 'search' && !e.running, 300000, 'the search to end');
    const run = await stack.api('POST', '/api/p/1/run', { step: 'find', config: { hashtags: 'aura', minViews: 100000 } });
    assert.deepEqual(run.steps, ['find'], 'find is manual: nothing runs after it');
    await done;
    const state = await stack.api('GET', '/api/p/1/state');
    assert.equal(state.project.flow[0].config.hashtags, 'aura', 'what was typed is the setting now');
    assert.ok(state.reels.length > 5 && state.reels.every((r) => r.hashtags.includes('aura')));
    assert.ok(state.reels.every((r) => state.runs[r.code].passed.includes('find')), 'every find is written down as having passed the find step');
  });

  const plain = () => stack.app.store.list().map((r) => r.code).filter((c) => !/[357]$/.test(c) && !c.startsWith('shared'));
  const pick = (n) => plain().slice(0, n);

  await t.test('a step may refuse before any work is done: no song, nothing is downloaded', async () => {
    const [a, b] = pick(2);
    const refused = await stack.api('POST', '/api/p/1/run', { step: 'download', codes: [a, b] });
    assert.equal(refused.status, 400);
    assert.match(refused.error, /Add a song first/);
    assert.deepEqual(files(stack.dirs.downloadDir), [], 'no file was fetched');
    assert.ok(!['queued', 'downloading', 'downloaded'].includes(stack.app.store.get(a).status), 'the reel was not touched');
    await stack.addSong();
  });

  await t.test('a step put between download and make runs, and turns reels away with its reason', async () => {
    const [a, b, c, d] = pick(4);
    assert.equal((await stack.api('PUT', '/api/p/1/project', { flow: flowOf('find', 'download', 'screen', 'make', 'post') })).status, 200);
    turnedAway.add(c).add(d);
    const run = await stack.api('POST', '/api/p/1/run', { step: 'download', codes: [a, b, c, d] });
    assert.deepEqual(run.steps, ['download', 'screen', 'make'], 'the chain is download, then the new step, then make, and stops before post');
    await stack.until(() => stack.app.studio.state().renders.filter((r) => r.status === 'done').length === 2, 240000, 'the two accepted reels to be made');
    await stack.settle();

    for (const code of [a, b, c, d]) assert.equal(stack.app.store.get(code).status, 'downloaded', `${code} was downloaded`);
    const state = stack.app.studio.state();
    const made = state.renders.filter((r) => r.status === 'done').map((r) => state.reels.find((x) => x.id === r.reel_id).code).sort();
    assert.deepEqual(made, [a, b].sort(), 'only what the step let through was made');
    for (const code of [c, d]) assert.equal(state.reels.find((x) => x.code === code).queued, 0, `${code} was held back: saved, but never queued`);

    const runs = (await stack.api('GET', '/api/p/1/state')).runs;
    for (const code of [c, d]) assert.deepEqual(runs[code].rejected, { key: 'screen', reason: 'Screened out' }, `${code} says why it stopped`);
    for (const code of [a, b]) assert.deepEqual([...runs[code].passed].sort(), ['download', 'find', 'make', 'screen'], `${code} passed every step up to post, and the make was recorded when its video was finished`);
  });

  await t.test('a manual step stops the chain after the download', async () => {
    const [e, f] = plain().filter((c) => stack.app.store.get(c).status !== 'downloaded').slice(0, 2);
    assert.equal((await stack.api('PUT', '/api/p/1/project', { flow: flowOf('find', 'download', 'approve', 'make', 'post') })).status, 200);
    const run = await stack.api('POST', '/api/p/1/run', { step: 'download', codes: [e, f] });
    assert.deepEqual(run.steps, ['download'], 'approve waits for a person, and so does everything after it');
    await stack.until(() => [e, f].every((code) => stack.app.store.get(code).status === 'downloaded'), 120000, 'the download');
    await stack.settle();
    const state = stack.app.studio.state();
    for (const code of [e, f]) assert.equal(state.reels.find((x) => x.code === code).queued, 0, `${code} was saved and left alone`);
    assert.equal(state.renders.filter((r) => r.status === 'done').length, 2, 'nothing new was made');
    const runs = (await stack.api('GET', '/api/p/1/state')).runs;
    assert.ok(!runs[e].passed.includes('approve'), 'it waits at approve');

    // Approving is a click on the step: it passes, and the auto steps after it carry on.
    const approved = await stack.api('POST', '/api/p/1/run', { step: 'approve', codes: [e] });
    assert.deepEqual(approved.steps, ['approve', 'make']);
    await stack.until(() => stack.app.studio.state().renders.filter((r) => r.status === 'done').length === 3, 240000, 'the approved reel to be made');
    await stack.settle();
    assert.equal(stack.app.studio.state().reels.find((x) => x.code === f).queued, 0, 'the one not approved is still left alone');
  });

  await t.test('the flow and where every reel is outlive a restart, and reels already downloaded are not fetched again', async () => {
    const before = (await stack.api('GET', '/api/p/1/state')).runs;
    stack = await stack.restart(); // the hook above stops whichever stack is current
    const state = await stack.api('GET', '/api/p/1/state');
    assert.deepEqual(state.project.flow.map((i) => i.step), ['find', 'download', 'approve', 'make', 'post']);
    assert.deepEqual(state.runs, before, 'every reel is where it was');
    const [a, b, c] = plain();
    const done = stack.waitFor((e) => e.type === 'download' && !e.running, 60000, 'the second download');
    assert.equal((await stack.api('POST', '/api/p/1/run', { step: 'download', codes: [a, b, c] })).queued, 3);
    const summary = await done;
    assert.deepEqual([summary.ok, summary.skipped], [0, 3], 'all three were already here');
  });
});
