'use strict';

/*
 * A second creator, in the real page: starts a project of their own from a template, builds the flow
 * they want (a step added, one taken out, a setting changed), keeps it across a reload, and the
 * settings steer what the steps do. Their reels are theirs: the first project never sees them.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startStack, makeSong } = require('./helpers');

test('a second creator builds their own flow in the page', { timeout: 300000 }, async (t) => {
  const stack = await startStack();
  t.after(() => stack.stop());
  const { app, api, mock } = stack;
  const page = await stack.page();
  const goTo = async (hash) => {
    await page.evaluate((h) => (location.hash = h), hash);
    await page.waitForFunction((h) => location.hash === h, hash);
  };
  const tabs = () => page.locator('#tabs button').allTextContents().then((all) => all.map((s) => s.replace(/\s*\d*$/, '').trim()));
  let second;

  await t.test('a new project from a template: its board is drawn from its flow', async () => {
    await page.waitForSelector('#nav-projects a');
    await page.click('#new-project-side');
    await page.click('label.tpl:has-text("Repost clips")');
    await page.fill('#new-name', 'Gym reposts');
    await page.click('#create-project');
    await page.waitForFunction(() => /^#\/p\/2$/.test(location.hash));
    second = 2;
    await page.waitForSelector('.find input[data-key="hashtags"]');
    assert.equal(await page.locator('.phead h2').textContent(), 'Gym reposts');
    assert.deepEqual(await tabs(), ['To download', 'To check', 'To trim', 'To approve', 'To schedule', 'To post', 'Done', 'Turned away'], 'one tab for every step that takes reels, then done and turned away');
    assert.equal(await page.locator('.ptabs a').count(), 2, 'no Assets tab: this flow makes no videos');
    assert.match(await page.locator('#nav-projects').textContent(), /Reel remix.*Gym reposts/s, 'it is in the sidebar');
  });

  await t.test('the flow editor: take a step out, change a setting, add a step; it is checked as you go and kept after a reload', async () => {
    await goTo('#/p/2/flow');
    await page.waitForSelector('#flow-steps li');
    assert.equal(await page.locator('#flow-steps li').count(), 7);
    assert.equal(await page.locator('#flow-save').isDisabled(), true, 'nothing to save yet');

    // Taking out Download leaves Check clips with nothing to check: the editor says so and will not save.
    await page.locator('#flow-steps li', { hasText: 'Download' }).first().locator('[data-remove]').click();
    await page.waitForSelector('#flow-problems:not([hidden])');
    assert.match(await page.locator('#flow-problems').textContent(), /Check clips needs a file/);
    assert.equal(await page.locator('#flow-save').isDisabled(), true, 'a flow that does not hold together cannot be saved');
    // Put it back by hand: remove Find too, and start from the user's own folder instead.
    await page.locator('#flow-steps li', { hasText: 'Find reels' }).first().locator('[data-remove]').click();
    await page.click('#add-step');
    await page.click('[data-add="folder"]');
    for (let i = 0; i < 5; i += 1) await page.locator('#flow-steps li', { hasText: 'Your own clips' }).locator('[data-up]').click();
    await page.waitForFunction(() => document.querySelector('#flow-steps li:first-child b')?.textContent === 'Your own clips');
    await page.waitForFunction(() => document.getElementById('flow-problems').hidden, null, { timeout: 5000 });

    // A setting: clips under 9 seconds are turned away.
    const check = page.locator('#flow-steps li', { hasText: 'Check clips' });
    await check.locator('[data-key="minSeconds"]').fill('9');
    await page.click('#flow-save');
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent === 'Saved.');

    await page.reload();
    await page.waitForSelector('#flow-steps li');
    assert.deepEqual(await page.locator('#flow-steps li b').allTextContents(), ['Your own clips', 'Check clips', 'Trim', 'Approve', 'Schedule posts', 'Post to accounts']);
    assert.equal(await page.locator('#flow-steps li', { hasText: 'Check clips' }).locator('[data-key="minSeconds"]').inputValue(), '9', 'the setting is kept');
    assert.deepEqual((await api('GET', `/api/p/${second}/state`)).project.flow.map((i) => i.step), ['folder', 'validate', 'trim', 'approve', 'schedule', 'post']);
    assert.equal(await page.locator('#nav-projects a').count(), 2);
  });

  await t.test('the setting does the work: clips are checked against what was set, and the first project never sees them', async () => {
    const { makeClip } = require('./helpers');
    const dir = path.join(stack.dirs.downloadDir, 'gym-reposts');
    makeClip(path.join(dir, 'long.mp4'), { seconds: 12 });
    makeClip(path.join(dir, 'medium.mp4'), { seconds: 8 }); // fine for the default 5s, turned away at 9s
    app.studio.wake();
    await goTo('#/p/2');
    await page.waitForFunction(() => document.querySelectorAll('#grid .card').length === 2, null, { timeout: 30000 });
    assert.equal(await page.getAttribute('#tabs button.on', 'data-tab'), 'validate');
    await page.click('#act'); // Check 2
    await page.waitForFunction(() => document.querySelector('#tabs button.on')?.dataset.tab === 'rejected' || document.querySelector('#tabs button[data-tab="rejected"] .count')?.textContent.trim() === '1', null, { timeout: 30000 });
    await page.click('#tabs button[data-tab="rejected"]');
    const why = await page.locator('#grid .card').first().getAttribute('title');
    assert.match(why, /Too short: 8s, wanted at least 9s/);
    assert.equal(await page.locator('#grid .card .pill.bad').count(), 1);
    // The first project knows nothing of it.
    assert.equal((await api('GET', '/api/p/1/state')).reels.length, 0);
    await goTo('#/');
    await page.waitForSelector('.pcard');
    const cards = await page.locator('.pcard').allTextContents();
    assert.equal(cards.length, 2);
    assert.match(cards[1], /Gym reposts/);
    assert.match(cards[1], /1\s*turned away/);
  });

  await t.test('a step\'s settings steer it: the search uses what is typed in the step, not a global', async () => {
    // Back to a remix-style project: Find has its own settings panel on the board.
    await goTo('#/p/1');
    await page.waitForSelector('.find input[data-key="hashtags"]');
    const high = 2_000_000;
    await page.fill('.find input[data-key="hashtags"]', 'aura');
    await page.click('.find details.more summary');
    await page.fill('.find [data-key="minViews"]', String(high));
    const done = stack.waitFor((e) => e.type === 'search' && !e.running, 300000, 'the search to end');
    await page.click('.find button[type=submit]');
    await done;
    const expected = mock.reelsFor('aura').filter((r) => !mock.isPhoto(r) && r.views >= high).map((r) => r.code).sort();
    assert.ok(expected.length > 0 && expected.length < mock.reelsFor('aura').length, 'the threshold splits the reels');
    assert.deepEqual(app.store.list().map((r) => r.code).sort(), expected, 'only reels over the views typed in the step were kept');
    const flow = (await api('GET', '/api/p/1/state')).project.flow;
    assert.equal(flow[0].config.minViews, high, 'and the step remembers it');
  });

  await t.test('songs belong to the project: add one in Assets, and delete it again (two presses)', async () => {
    await goTo('#/p/1/assets');
    await page.waitForSelector('[data-show-form]');
    await page.click('[data-show-form]');
    const file = path.join(stack.work, 'jingle.wav');
    makeSong(file, 8);
    await page.setInputFiles('#song-file', file);
    await page.click('#song-form [type=submit]');
    await page.waitForFunction(() => document.querySelector('#songs')?.textContent.includes('jingle'), null, { timeout: 15000 });
    assert.equal((await api('GET', '/api/p/2/studio/state')).songs.length, 0, 'the other project has no songs');
    const del = page.locator('[data-delete-song]');
    await del.click();
    assert.equal(await del.textContent(), 'Delete song and its videos?', 'the first press only asks');
    assert.equal((await api('GET', '/api/p/1/studio/state')).songs.length, 1);
    await del.click();
    await page.waitForFunction(() => !document.querySelector('#songs')?.textContent.includes('jingle'), null, { timeout: 10000 });
    assert.equal((await api('GET', '/api/p/1/studio/state')).songs.length, 0, 'the second press deletes it');
  });

  assert.deepEqual(stack.pageErrors, [], 'no error was thrown in the page');
});
