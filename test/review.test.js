'use strict';

/*
 * Edit, review, post. Reels are made with the song, a quote is put on each, and then they wait for
 * a person: Send (it posts, round and round), Ignore (turned away), Re-edit (the next style and
 * quote, from the saved original). Posting is the fake poster; the quote is drawn in headless Chrome.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { startStack, makeClip, makeSong, media } = require('./helpers');

/** A tiny grey picture of the frame at `t`, as bytes: enough to tell a dimmed, typed-on frame from a clean one. */
const frame = (file, t) =>
  execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=36:64,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 20 });
const bright = (file, t) => frame(file, t).reduce((sum, v) => sum + v, 0) / 36 / 64;
const DIM = { typed: 0.55, words: 0.35 }; // how much each style darkens the first seconds
const differ = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;

test('edit, review, post', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ withMock: false });
  t.after(() => stack.stop());
  const { app, api, dirs } = stack;
  const page = await stack.page();

  const created = await api('POST', '/api/projects', { name: 'Edits', template: 'review' });
  assert.equal(created.ok, true);
  const pid = created.id;
  const flow = (await api('GET', `/api/p/${pid}/state`)).project.flow;
  assert.deepEqual(flow.map((i) => i.step), ['find', 'download', 'make', 'quote', 'approve', 'post']);
  assert.equal(flow.find((i) => i.step === 'post').gate, 'auto', 'Send is the click: posting follows by itself');
  assert.equal(flow.find((i) => i.step === 'approve').gate, 'manual');
  assert.equal(flow.find((i) => i.step === 'post').config.oneAccount, true, 'each video goes to one account, taking turns');
  assert.equal(flow.find((i) => i.step === 'make').config.cutLong, true, 'a reel longer than the song is cut to the song');

  const folder = path.join(dirs.downloadDir, 'edits');
  const names = ['one', 'two', 'three'];
  for (const name of names) makeClip(path.join(folder, `${name}.mp4`), { seconds: 8.4, voice: true });
  app.studio.wake();
  const state = () => api('GET', `/api/p/${pid}/studio/state`);
  const snap = () => api('GET', `/api/p/${pid}/state`);
  await stack.until(async () => (await state()).reels.length === 3, 60000, 'the three clips to be read');
  assert.equal((await api('POST', `/api/p/${pid}/studio/songs?filename=s.wav&name=Song`, fs.readFileSync(makeSong(path.join(stack.work, 's.wav'), 8)))).ok, true);
  const codes = (await state()).reels.map((r) => r.code).sort();
  const outputOf = async (code) => {
    const reel = (await state()).reels.find((r) => r.code === code);
    return path.join(dirs.outputDir, (await state()).renders.find((r) => r.reel_id === reel.id && r.status === 'done').output);
  };
  const variantsOf = async (code) => (await snap()).variants.filter((v) => v.code === code);

  await t.test('make, then the quote: every reel gets one edited video per style, and the made video is left alone', async () => {
    const res = await api('POST', `/api/p/${pid}/run`, { step: 'make', codes });
    assert.equal(res.ok, true);
    assert.deepEqual(res.steps, ['make', 'quote'], 'one press makes, then quotes, and stops at the manual step');
    await stack.until(async () => {
      const runs = (await snap()).runs;
      return codes.every((c) => runs[c] && runs[c].passed.includes('quote'));
    }, 400000, 'every reel to be quoted');
    const now = await snap();
    for (const code of codes) {
      assert.ok(!now.runs[code].passed.includes('approve'), `${code} waits for a person`);
      const vs = await variantsOf(code);
      assert.deepEqual(vs.map((v) => v.recipe).sort(), ['typed', 'words'], `${code} has an edited video for each style`);
      assert.notEqual(vs[0].quote, vs[1].quote, 'each style has its own words');
      const made = await outputOf(code);
      for (const v of vs) {
        const file = path.join(dirs.outputDir, v.file);
        assert.ok(fs.existsSync(file) && file !== made, `${v.recipe} is a file of its own`);
        assert.ok(differ(frame(made, 1.2), frame(file, 1.2)) > 8, `${v.recipe}: the first seconds are dimmed and written on`);
        assert.ok(differ(frame(made, 7), frame(file, 7)) < 2, `${v.recipe}: later the reel plays as it was`);
        const [a, b] = [await media.probe(made), await media.probe(file)];
        assert.ok(Math.abs(media.reelLength(a) - media.reelLength(b)) < 0.15, 'same length');
        assert.deepEqual([b.width, b.height], [a.width, a.height], 'same size');
        assert.ok(b.hasAudio, 'and the song is still there');
      }
    }
    // The picture of the two styles differs from each other.
    const [x, y] = await variantsOf(codes[0]);
    assert.ok(differ(frame(path.join(dirs.outputDir, x.file), 1.2), frame(path.join(dirs.outputDir, y.file), 1.2)) > 4, 'the two styles look different');
  });

  await t.test('editing again changes the words, from the made video, and never stacks', async () => {
    const code = codes[0];
    const before = await variantsOf(code);
    const out = await api('POST', `/api/p/${pid}/review`, { action: 'edit', codes: [code], again: true });
    assert.equal(out.ok, true);
    const after = out.variants.filter((v) => v.code === code);
    assert.equal(after.length, 2, 'still one per style');
    for (const v of after) {
      const was = before.find((x) => x.recipe === v.recipe);
      assert.notEqual(v.quote, was.quote, `${v.recipe} has other words`);
      assert.equal(v.n, was.n + 1, 'counted');
    }
    const made = await outputOf(code);
    for (const v of after) assert.ok(differ(frame(made, 7), frame(path.join(dirs.outputDir, v.file), 7)) < 2, 'the rest of the reel is still the made video');
    // The words typed in go on that one video only, whatever style it is.
    const target = after.find((v) => v.recipe === 'words');
    const typed = await api('POST', `/api/p/${pid}/review`, { action: 'edit', variants: [target.id], quote: 'Silence is the loudest answer.' });
    const now = typed.variants.filter((v) => v.code === code);
    assert.equal(now.find((v) => v.recipe === 'words').quote, 'Silence is the loudest answer.');
    assert.equal(now.find((v) => v.recipe === 'typed').quote, after.find((v) => v.recipe === 'typed').quote, 'the other style is untouched');
    assert.match((await api('POST', `/api/p/${pid}/review`, { action: 'edit', variants: [target.id], quote: 'x'.repeat(161) })).error, /under 160/);
    assert.match((await api('POST', `/api/p/${pid}/review`, { action: 'edit', variants: [] , codes: []})).error, /Tick some reels/);
  });

  await t.test('in the page: tags for the styles, Post, Edit and the cross on every edited video, and round robin', async () => {
    for (const name of ['first_acct', 'second_acct']) app.studio.db.q('INSERT INTO accounts (username, profile_dir, created_at) VALUES (?,?,?)').run(name, `accounts/${name}`, Date.now());
    await page.goto(`${stack.base}/#/p/${pid}`);
    await page.waitForSelector('#tabs button[data-tab="approve"]');
    assert.deepEqual((await page.locator('#tabs button').allTextContents()).map((x) => x.replace(/\s+\d*$/, '').trim()), ['Found', 'Downloaded', 'Edited', 'Posted', 'Turned away']);
    await page.click('#tabs button[data-tab="approve"]');
    await page.waitForFunction(() => document.querySelectorAll('#grid .card .review').length === 6, null, { timeout: 15000 });
    assert.match(await page.locator('#tabs button[data-tab="approve"]').textContent(), /6/, 'the tab counts edited videos: two for each of three reels');
    assert.deepEqual(await page.locator('#grid .card').first().locator('.review button').allTextContents(), ['Post', 'Change', '✕']);
    // The row of style tags filters the cards.
    assert.deepEqual((await page.locator('#tags button').allTextContents()).map((x) => x.replace(/\s+/g, ' ').trim()), ['All 6', 'typed 3', 'words 3']);
    await page.click('#tags button[data-tag="typed"]');
    await page.waitForFunction(() => document.querySelectorAll('#grid .card').length === 3, null, { timeout: 5000 });
    assert.equal(await page.locator('#grid .card .pill.tag:not(.note)').evaluateAll((els) => els.every((el) => el.textContent === 'typed')), true, 'only typed ones are shown');
    await page.click('#tags button[data-tag=""]');
    await page.waitForFunction(() => document.querySelectorAll('#grid .card').length === 6, null, { timeout: 5000 });
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/edited-variants.png` });

    const all = (await snap()).variants;
    const vid = (code, recipe) => all.find((v) => v.code === code && v.recipe === recipe).id;
    const card = (id) => page.locator(`#grid .card[data-variant="${id}"]`);
    // Tick two of one reel's videos, press Edit, write a quote and a caption: both change; the other reels do not.
    assert.equal(await page.locator('#edit-sel').isDisabled(), true, 'Edit waits for a tick');
    await card(vid(codes[0], 'typed')).locator('.check input').check();
    await card(vid(codes[0], 'words')).locator('.check input').check();
    await page.click('#edit-sel');
    await page.fill('#edit-quote', 'Built in silence.');
    await page.fill('#edit-caption', 'Rihaayi 🎶 #reels');
    await page.click('#edit-apply');
    await page.waitForFunction(() => document.querySelectorAll('#grid .card .pill.note').length === 2, null, { timeout: 90000 });
    const edited = await snap();
    for (const recipe of ['typed', 'words']) assert.equal(edited.variants.find((v) => v.code === codes[0] && v.recipe === recipe).quote, 'Built in silence.');
    assert.equal(edited.captions[codes[0]], 'Rihaayi 🎶 #reels');
    assert.equal(edited.captions[codes[1]], undefined, 'the other reels are untouched');

    // Edit on one card, nothing changed: the next words for that video alone.
    const one = vid(codes[1], 'typed');
    const wasQuote = edited.variants.find((v) => v.id === one).quote;
    await card(one).locator('[data-review="edit"]').click();
    assert.equal(await page.inputValue('#edit-quote'), wasQuote, 'the panel opens with this video\'s own words');
    await page.click('#edit-apply');
    await stack.until(async () => (await snap()).variants.find((v) => v.id === one).quote !== wasQuote, 90000, 'the next words');

    // The cross throws that one video away; when a reel has no video left, it is turned away.
    const gone = vid(codes[2], 'typed');
    await card(gone).locator('[data-review="ignore"]').click();
    assert.equal(await card(gone).locator('[data-review="ignore"]').textContent(), 'Throw away?', 'the first press only asks');
    assert.ok(fs.existsSync(path.join(dirs.outputDir, all.find((v) => v.id === gone).file)), 'and nothing is deleted yet');
    await card(gone).locator('[data-review="ignore"]').click(); // the second throws it away
    await page.waitForFunction((id) => !document.querySelector(`#grid .card[data-variant="${id}"]`), gone, { timeout: 10000 });
    assert.ok(!fs.existsSync(path.join(dirs.outputDir, all.find((v) => v.id === gone).file)), 'its file is gone');
    assert.ok(!(await snap()).runs[codes[2]].rejected, 'the reel has another video, so it stays');
    await card(vid(codes[2], 'words')).locator('[data-review="ignore"]').click();
    await card(vid(codes[2], 'words')).locator('[data-review=\"ignore\"]').click(); // the first press asks, the second throws it away
    await page.waitForFunction(() => document.querySelectorAll('#grid .card').length === 4, null, { timeout: 10000 });
    assert.equal((await snap()).runs[codes[2]].rejected.reason, 'Ignored by you');

    // Post one video of reel 0 and the other of reel 1: they go to the two accounts, one each.
    await card(vid(codes[0], 'typed')).locator('[data-review="send"]').click();
    await card(vid(codes[1], 'words')).locator('[data-review="send"]').click();
    await stack.until(() => app.studio.db.q("SELECT COUNT(*) AS n FROM posts WHERE status='done'").get().n === 2, 90000, 'both posts');
    const posts = app.studio.db.q("SELECT a.username, p.variant_id, p.caption FROM posts p JOIN accounts a ON a.id=p.account_id WHERE p.status='done' ORDER BY p.id").all();
    assert.deepEqual([...new Set(posts.map((p) => p.username))].sort(), ['first_acct', 'second_acct'], 'round and round');
    assert.deepEqual(posts.map((p) => p.variant_id).sort(), [vid(codes[0], 'typed'), vid(codes[1], 'words')].sort(), 'the edited videos went, not the made ones');
    const handed = require('../src/studio/composer').fake.sent.filter((x) => x.videoPath.includes('variants'));
    assert.equal(handed.length, 2, 'the poster was handed edited videos');
    assert.ok(handed.some((x) => x.caption === 'Rihaayi 🎶 #reels'), 'with the caption written for its reel');

    // What was not posted stays in Edited; what was posted is in Posted.
    const runs = (await snap()).runs;
    for (const code of [codes[0], codes[1]]) assert.ok(runs[code].passed.includes('approve') && !runs[code].passed.includes('post'), `${code}: its other video is still waiting to go, so the reel is not done`);
    await page.waitForFunction(() => document.querySelectorAll('#grid .card').length === 2, null, { timeout: 15000 });
    assert.equal(await page.locator('#grid .card .pill.ok').count(), 0, 'posted ones have left Edited');
    await page.click('#tabs button[data-tab="done"]');
    await page.waitForFunction(() => document.querySelectorAll('#grid .card').length === 2, null, { timeout: 10000 });
    assert.equal(await page.locator('#grid .card .pill.ok').count(), 2, 'the two posted videos are in Posted');

    // The video that was left behind can still be posted from Edited; then the reel is done.
    await page.click('#tabs button[data-tab="approve"]');
    await page.waitForFunction(() => document.querySelectorAll('#grid .card .review').length === 2, null, { timeout: 10000 });
    await card(vid(codes[0], 'words')).locator('[data-review="send"]').click();
    await stack.until(() => app.studio.db.q("SELECT COUNT(*) AS n FROM posts WHERE status='done'").get().n === 3, 90000, 'the third post');
    await stack.until(async () => (await snap()).runs[codes[0]].passed.includes('post'), 30000, 'the reel to be done once all its videos went');
    const both = app.studio.db.q("SELECT a.username FROM posts p JOIN accounts a ON a.id=p.account_id WHERE p.status='done' AND p.code=? ORDER BY p.id").all(codes[0]).map((r) => r.username);
    assert.deepEqual([...both].sort(), ['first_acct', 'second_acct'], 'the reel\'s two videos went to two different accounts');
    assert.ok(!(await snap()).runs[codes[1]].passed.includes('post'), 'the other reel still has a video waiting');
  });

  await t.test('Post with no account says so, and the video stays where it is', async () => {
    app.studio.db.q('DELETE FROM accounts').run();
    const code = codes[0];
    const v = (await variantsOf(code)).find((x) => x.recipe === 'words');
    const refused = await api('POST', `/api/p/${pid}/run`, { step: 'approve', codes: [code], variantIds: [v.id] });
    assert.match(refused.error, /Add an Instagram account first/);
  });

  assert.deepEqual(stack.pageErrors, [], 'no error was thrown in the page');
});
