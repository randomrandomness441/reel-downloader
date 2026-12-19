'use strict';

/*
 * Projects: what existed before them becomes the first project without losing anything, and a
 * second project is a world of its own (reels, songs, folder), not a filter on one shared pile.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDb } = require('../src/studio/db');
const { createApp } = require('../src/server');
const { startStack, makeClip, makeSong } = require('./helpers');

test('an old database becomes the first project, with everything in it', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-migrate-'));
  const dataDir = path.join(work, 'data');
  const downloadDir = path.join(work, 'downloads');
  const outputDir = path.join(work, 'output');
  fs.mkdirSync(downloadDir, { recursive: true });
  fs.mkdirSync(path.join(outputDir, 'ABC'), { recursive: true });
  fs.writeFileSync(path.join(downloadDir, 'ABC.mp4'), 'x');
  fs.writeFileSync(path.join(outputDir, 'ABC', 'out.mp4'), 'x');

  // A database as the last release left it (version 6), with one of everything.
  const old = openDb(path.join(dataDir, 'studio.db'), { upTo: 6 });
  assert.equal(old.prepare('PRAGMA user_version').get().user_version, 6);
  const t = Date.now();
  old.prepare("INSERT INTO reels (id, source, code, file_size, file_mtime, stage, added_at, updated_at) VALUES ('ABC','ABC.mp4','ABC',1,1,'ready',?,?)").run(t, t);
  old.prepare("INSERT INTO reels (id, source, file_size, file_mtime, stage, added_at, updated_at) VALUES ('dropped','dropped.mp4',1,1,'ready',?,?)").run(t, t);
  old.prepare("INSERT INTO songs (id, name, file, duration, created_at, updated_at) VALUES (1,'Song','songs/s.wav',8,?,?)").run(t, t);
  old.prepare("INSERT INTO photos (id, file, width, height, created_at) VALUES (1,'photos/p.jpg',10,10,?)").run(t);
  old.prepare("INSERT INTO renders (id, reel_id, song_id, status, output, seed, reel_rev, song_rev, created_at) VALUES (1,'ABC',1,'done','ABC/out.mp4',1,1,1,?)").run(t);
  old.prepare("INSERT INTO accounts (id, username, profile_dir, created_at) VALUES (1,'someone','accounts/a',?)").run(t);
  old.prepare("INSERT INTO posts (render_id, account_id, media_code, permalink, created_at, status, caption) VALUES (1,1,'POSTED','https://x/POSTED',?,'done','hi')").run(t);
  old.prepare("INSERT INTO found (code, added_at, data) VALUES ('ABC',?,?)").run(t, JSON.stringify({ code: 'ABC', status: 'downloaded', file: 'ABC.mp4', hashtags: ['aura'] }));
  old.prepare("INSERT INTO found (code, added_at, data) VALUES ('NEW',?,?)").run(t, JSON.stringify({ code: 'NEW', hashtags: ['aura'] }));
  old.close();

  const app = createApp({ dataDir, downloadDir, outputDir, studio: false });
  const port = await app.listen(0);
  const overview = await (await fetch(`http://127.0.0.1:${port}/api/projects`)).json();
  await app.close();

  assert.equal(overview.projects.length, 1);
  const [first] = overview.projects;
  assert.equal(first.name, 'Reel remix');
  assert.deepEqual(first.flow.map((s) => s.step), ['find', 'download', 'make', 'post'], 'the flow they were already using');
  // found: ABC, NEW, and the dropped file, which the migration turns into an item of its own.
  assert.deepEqual([first.found, first.saved, first.finished, first.posted], [3, 2, 1, 1], 'every reel, video and post is in it');

  const db = new DatabaseSync(path.join(dataDir, 'studio.db'));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 14); // 7 projects; 8-11 captions and edited videos; 12 tidy; 13 foreign keys; 14 the posts rules
  assert.ok(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='edits'").get(), 'the old edits table is gone');
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0, 'nothing points at a row that is not there');
  assert.ok(fs.readdirSync(path.join(dataDir, 'backups')).some((name) => /^studio-v6-.*\.auto\.db$/.test(name)), 'the database was copied before it was changed');
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='captions'").get(), 'the captions table is there');
  for (const table of ['reels', 'songs', 'photos', 'found']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id != 1`).get().n, 0, `${table}: all of it belongs to project 1`);
  }
  assert.deepEqual({ ...db.prepare("SELECT status, media_code, caption, code, project_id FROM posts").get() }, { status: 'done', media_code: 'POSTED', caption: 'hi', code: 'ABC', project_id: 1 }, 'the post kept its details and learned which reel it was');
  const dropped = db.prepare("SELECT code FROM reels WHERE id='dropped'").get().code;
  assert.equal(dropped, 'f_dropped', 'a file nobody found gets a code of its own, so no item is unknown');
  const where = (code) => db.prepare('SELECT step_key FROM runs WHERE code=? ORDER BY step_key').all(code).map((r) => r.step_key);
  assert.deepEqual(where('ABC'), ['download', 'find', 'make'], 'a finished reel has passed find, download and make');
  assert.deepEqual(where('NEW'), ['find'], 'a reel only found has passed find');
  assert.ok(fs.existsSync(path.join(downloadDir, 'ABC.mp4')) && fs.existsSync(path.join(outputDir, 'ABC', 'out.mp4')), 'no file moved');
  db.close();
  fs.rmSync(work, { recursive: true, force: true });
});

test('a second project is a world of its own', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ withMock: false });
  t.after(() => stack.stop());
  const { api, app, dirs } = stack;

  const created = await api('POST', '/api/projects', { name: 'Own clips', template: 'own' });
  assert.equal(created.ok, true);
  const second = created.id;
  const folder = path.join(dirs.downloadDir, 'own-clips');
  assert.ok(fs.existsSync(folder), 'it has a folder of its own');

  makeClip(path.join(dirs.downloadDir, 'first.mp4'), { seconds: 8.4 });
  makeClip(path.join(folder, 'mine.mp4'), { seconds: 8.4 });
  app.studio.wake();
  await stack.until(async () => (await api('GET', `/api/p/${second}/studio/state`)).reels.length === 1 && (await api('GET', '/api/studio/state')).reels.length === 1, 60000, 'each folder to be read');

  const upload = (project, name) => api('POST', `/api/p/${project}/studio/songs?filename=s.wav&name=${name}`, fs.readFileSync(makeSong(path.join(stack.work, `${name}.wav`), 8)));
  assert.equal((await upload(1, 'First')).ok, true);
  assert.equal((await upload(second, 'Second')).ok, true);

  const state = {
    1: await api('GET', '/api/studio/state'),
    2: await api('GET', `/api/p/${second}/studio/state`),
  };
  assert.deepEqual(state[1].songs.map((s) => s.name), ['First'], 'a song belongs to its project');
  assert.deepEqual(state[2].songs.map((s) => s.name), ['Second']);
  assert.notEqual(state[1].reels[0].id, state[2].reels[0].id);
  assert.match(state[2].reels[0].code, /^f_own-clips_mine$|^f_own_clips_mine$/, 'a file dropped in a folder is an item named after it');

  // Both are made: each only with its own project's song.
  await api('POST', '/api/studio/reels/queue', { ids: [state[1].reels[0].id] });
  await api('POST', `/api/p/${second}/studio/reels/queue`, { ids: [state[2].reels[0].id] });
  await stack.until(async () => ((await api('GET', '/api/studio/state')).counts.done || 0) + ((await api('GET', `/api/p/${second}/studio/state`)).counts.done || 0) === 2, 240000, 'both videos');
  const done = { 1: (await api('GET', '/api/studio/state')).renders, 2: (await api('GET', `/api/p/${second}/studio/state`)).renders };
  assert.deepEqual([done[1].length, done[1][0].song_name], [1, 'First'], 'project 1 made one video, with its own song');
  assert.deepEqual([done[2].length, done[2][0].song_name], [1, 'Second'], 'project 2 made one video, with its own song');

  // Found reels are kept per project, also after a reload: the same code in two projects is two items.
  const { Store, Bus } = require('../src/store');
  const mk = (pid) => new Store(app.studio.db, new Bus(), { projectId: pid });
  const one = mk(1);
  const two = mk(second);
  two.upsert({ code: 'ONLYHERE', username: 'x', views: 1 }, 'test', 't');
  two.flush();
  assert.equal(mk(second).get('ONLYHERE') && 'found', 'found', 'saved in its own project');
  assert.equal(mk(1).get('ONLYHERE'), null, 'and a store for the first project does not load it');
  assert.equal(one.get('ONLYHERE'), null);

  // Where the dropped file is in the second project's flow (folder, check, approve, post).
  const runs = (await api('GET', `/api/p/${second}/state`)).runs;
  assert.deepEqual(runs[state[2].reels[0].code].passed, ['folder'], 'it arrived through the folder step and waits at the check');
  assert.deepEqual(Object.keys((await api('GET', '/api/p/1/state')).runs).filter((c) => c === state[2].reels[0].code), [], 'project 1 knows nothing of it');

  // The same Instagram reel can be found in two projects without one touching the other.
  app.storeFor(1).upsert({ code: 'SAME', views: 5 }, 'network', 'aura');
  app.storeFor(second).upsert({ code: 'SAME', views: 9 }, 'network', 'other');
  assert.deepEqual([app.storeFor(1).get('SAME').views, app.storeFor(second).get('SAME').views], [5, 9]);
  assert.deepEqual(app.storeFor(1).get('SAME').hashtags, ['aura']);

  // Removing a project takes its own things and nothing else; the last one cannot go.
  assert.equal((await api('DELETE', `/api/p/${second}/project`)).ok, true);
  assert.equal((await api('GET', '/api/studio/state')).reels.length, 1, 'project 1 is untouched');
  assert.equal((await api('GET', '/api/projects')).projects.length, 1);
  assert.match((await api('DELETE', '/api/p/1/project')).error, /Keep at least one project/);
});
