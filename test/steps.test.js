'use strict';

/*
 * The steps that decide what goes on: check clips, trim them, approve them, give them a time,
 * and post them as they are. Real ffmpeg on short clips, a fake poster, a real server.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startStack, makeClip, media } = require('./helpers');
const publish = require('../src/studio/publish');

const FLOW = [
  { step: 'folder' },
  { step: 'validate', config: { minSeconds: 5, maxSeconds: 30, vertical: true, minHeight: 720 } },
  { step: 'trim', config: { cutStart: 1, cutEnd: 1 } },
  { step: 'approve' },
  { step: 'schedule', config: { everyMinutes: 60, perDay: 3 } },
  { step: 'post' },
];

test('check, trim, approve, schedule, post', { timeout: 300000 }, async (t) => {
  let stack = await startStack({ withMock: false });
  t.after(() => stack.stop());
  const { api } = stack;
  const made = await api('POST', '/api/projects', { name: 'Clips', template: 'own' });
  const pid = made.id;
  assert.equal((await api('PUT', `/api/p/${pid}/project`, { flow: FLOW })).ok, true);
  const folder = path.join(stack.dirs.downloadDir, 'clips');
  const dir = (name) => path.join(folder, name);
  makeClip(dir('good.mp4'), { seconds: 8 });
  makeClip(dir('also_good.mp4'), { seconds: 9 });
  makeClip(dir('short.mp4'), { seconds: 2 });
  makeClip(dir('wide.mp4'), { seconds: 8, size: '1280x720' });
  stack.app.studio.wake();
  const state = () => api('GET', `/api/p/${pid}/state`);
  const codes = {};
  await stack.until(async () => {
    const reels = (await api('GET', `/api/p/${pid}/studio/state`)).reels;
    for (const r of reels) codes[r.id.replace('clips_', '')] = r.code;
    return reels.length === 4;
  }, 60000, 'the four clips to arrive');
  const account = stack.app.studio.db.q('INSERT INTO accounts (username, profile_dir, created_at) VALUES (?,?,?) RETURNING id').get('poster', 'accounts/poster', 1).id;

  await t.test('check turns away short and wrong-shaped clips, each with its reason; the rest carry on into trim', async () => {
    const run = await api('POST', `/api/p/${pid}/run`, { step: 'validate', codes: Object.values(codes) });
    assert.deepEqual(run.steps, ['validate', 'trim'], 'the auto step after it follows; approve waits');
    await stack.until(async () => (await state()).runs[codes.good]?.passed.includes('trim'), 60000, 'trim to finish');
    const runs = (await state()).runs;
    assert.match(runs[codes.short].rejected.reason, /Too short: 2s, wanted at least 5s/);
    assert.match(runs[codes.wide].rejected.reason, /Not vertical: 1280×720/);
    assert.equal(runs[codes.short].rejected.key, 'validate');
    assert.ok(!runs[codes.short].passed.includes('trim'), 'a turned-away clip goes no further');
    assert.ok(runs[codes.good].passed.includes('validate') && runs[codes.also_good].passed.includes('trim'));
  });

  await t.test('trim cuts the clip, keeps the original, and the studio sees the new file', async () => {
    const length = async (file) => media.reelLength(await media.probe(file));
    assert.ok(Math.abs((await length(dir('good.mp4'))) - 6) < 0.3, 'an 8s clip minus 1s at each end is about 6s');
    assert.ok(Math.abs((await length(path.join(folder, 'originals', 'good.mp4'))) - 8) < 0.3, 'the original is kept, untouched');
    await stack.until(async () => {
      const reel = (await api('GET', `/api/p/${pid}/studio/state`)).reels.find((r) => r.code === codes.good);
      return reel && Math.abs(reel.duration - 6) < 0.3;
    }, 30000, 'the studio to notice the new length');
  });

  await t.test('approve is a click: the clip waits for it, then schedule gives it a time and post leaves it for then', async () => {
    assert.ok(!(await state()).runs[codes.good].passed.includes('approve'), 'nothing was approved by itself');
    const run = await api('POST', `/api/p/${pid}/run`, { step: 'approve', codes: [codes.good], config: {} });
    assert.deepEqual(run.steps, ['approve', 'schedule'], 'post is manual, so the chain ends at schedule');
    await stack.until(async () => (await state()).runs[codes.good]?.passed.includes('schedule'), 30000, 'schedule to run');
    const db = stack.app.studio.db;
    const post = db.q("SELECT status, due_at, code, clip, render_id, project_id FROM posts WHERE code=?").get(codes.good);
    assert.deepEqual([post.status, post.render_id, post.project_id, post.clip], ['scheduled', null, pid, 'clips/good.mp4'], 'the clip itself is what will be posted');
    assert.ok(post.due_at <= Date.now() + 5000, 'the first one is due right away');
    assert.equal(db.q("SELECT COUNT(*) AS n FROM posts WHERE code=?").get(codes.also_good).n, 0, 'the clip that was not approved has no post');
  });

  await t.test('the timer sends what is due, and only that', async () => {
    const db = stack.app.studio.db;
    const later = db.q("INSERT INTO posts (account_id, status, due_at, project_id, code, clip, created_at) VALUES (?, 'scheduled', ?, ?, 'LATER', 'clips/also_good.mp4', 1) RETURNING id").get(account, Date.now() + 3600000, pid).id;
    const done = stack.app.sendDue({ cooldownMs: 1 });
    assert.ok(done, 'something was due');
    await done;
    const sent = db.q("SELECT status, media_code, permalink FROM posts WHERE code=?").get(codes.good);
    assert.equal(sent.status, 'done');
    assert.match(sent.media_code, /^FAKE/);
    assert.equal(db.q('SELECT status FROM posts WHERE id=?').get(later).status, 'scheduled', 'the one for later is still waiting');
    assert.equal(stack.app.sendDue({ cooldownMs: 1 }), null, 'and nothing else is due');
  });

  await t.test('scheduled posts survive a restart and are not sent early; interrupted ones are not resumed', async () => {
    const db = stack.app.studio.db;
    db.q("INSERT INTO posts (account_id, status, due_at, project_id, code, clip, created_at) VALUES (?, 'posting', NULL, ?, 'HALF', 'clips/good.mp4', 1)").run(account, pid);
    stack = await stack.restart();
    const rows = stack.app.studio.db.q("SELECT code, status FROM posts WHERE code IN ('LATER','HALF') ORDER BY code").all();
    assert.deepEqual(rows.map((r) => [r.code, r.status]), [['HALF', 'unknown'], ['LATER', 'scheduled']], 'what was going out is marked unknown (it may be live) and never resumed; what was waiting still waits');
  });

  await t.test('the spacing: so far apart on an account, so many a day, the rest on the next morning', async () => {
    const studio = stack.app.studio;
    const noon = new Date(2031, 0, 15, 12, 0, 0).getTime();
    const names = ['a1', 'a2', 'a3', 'a4'];
    const ids = names.map((name, i) => studio.db.q("INSERT INTO reels (id, project_id, source, code, file_size, file_mtime, stage, added_at, updated_at) VALUES (?,?,?,?,1,1,'ready',1,1) RETURNING code").get(`clips_${name}`, pid, `clips/${name}.mp4`, `S${i}`).code);
    for (const name of names) fs.copyFileSync(dir('good.mp4'), dir(`${name}.mp4`));
    studio.db.q('DELETE FROM posts WHERE status=?').run('scheduled');
    const plan = publish.schedulePosts(studio, { clips: ids.map((code) => ({ projectId: pid, code })), accounts: [account] }, { everyMinutes: 60, perDay: 2, at: noon });
    const at = plan.times.map((x) => new Date(x.dueAt));
    assert.deepEqual(at.slice(0, 2).map((d) => d.getHours()), [12, 13], 'an hour apart');
    assert.deepEqual([at[2].getDate(), at[2].getHours()], [16, 9], 'the third would be the third that day: it goes to the next morning');
    assert.deepEqual([at[3].getDate(), at[3].getHours()], [16, 10], 'and the fourth an hour after it');
  });
});
