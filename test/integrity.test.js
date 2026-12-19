'use strict';

/*
 * The rules the database and the posting queue keep for themselves, tested without a browser or a page:
 * what a post may be, that nothing goes to an account twice, what a deleted project takes with it (rows and
 * files), what a crash leaves behind, and that a migration copies the database first.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../src/studio/db');
require('../src/flow/builtin');
const { Projects } = require('../src/projects');
const publish = require('../src/studio/publish');
const quote = require('../src/studio/quote');

function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-integrity-'));
  const dataDir = path.join(dir, 'data');
  const downloadDir = path.join(dir, 'downloads');
  const outputDir = path.join(dir, 'output');
  for (const d of [dataDir, downloadDir, outputDir]) fs.mkdirSync(d, { recursive: true });
  const db = openDb(path.join(dataDir, 'studio.db'));
  const projects = new Projects(db, { downloadDir, dataDir, outputDir });
  const t = Date.now();
  const put = (file, text = 'x') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  /** A project with one reel, one made video, two edited videos, a song, a caption and a run. */
  const fill = (project, tag) => {
    const reel = `reel-${tag}`;
    db.prepare("INSERT INTO reels (id, source, code, file_size, file_mtime, stage, added_at, updated_at, project_id) VALUES (?,?,?,1,1,'ready',?,?,?)").run(reel, `${project.slug}/${tag}.mp4`, `C${tag}`, t, t, project.id);
    db.prepare("INSERT INTO songs (name, file, duration, created_at, updated_at, project_id) VALUES ('S',?,8,?,?,?)").run(`songs/${tag}.wav`, t, t, project.id);
    const song = db.prepare('SELECT id FROM songs WHERE file=?').get(`songs/${tag}.wav`).id;
    const render = db.prepare("INSERT INTO renders (reel_id, song_id, status, output, seed, reel_rev, song_rev, created_at, finished_at) VALUES (?,?,'done',?,1,1,1,?,?) RETURNING id").get(reel, song, `${reel}/out.mp4`, t, t).id;
    const variants = ['typed', 'words'].map((recipe) => db.prepare("INSERT INTO variants (project_id, code, render_id, recipe, quote, n, file, at) VALUES (?,?,?,?,'q',1,?,?) RETURNING id").get(project.id, `C${tag}`, render, recipe, `${reel}/variants/${recipe}.mp4`, t).id);
    db.prepare("INSERT INTO captions (project_id, code, caption) VALUES (?,?, 'hi')").run(project.id, `C${tag}`);
    db.prepare("INSERT INTO runs (project_id, code, step_key, status, at) VALUES (?,?, 'find','passed',?)").run(project.id, `C${tag}`, t);
    db.prepare("INSERT INTO found (project_id, code, added_at, data) VALUES (?,?,?, '{}')").run(project.id, `C${tag}`, t);
    put(path.join(downloadDir, project.slug, `${tag}.mp4`));
    put(path.join(outputDir, reel, 'out.mp4'));
    for (const recipe of ['typed', 'words']) put(path.join(outputDir, reel, 'variants', `${recipe}.mp4`));
    put(path.join(dataDir, 'songs', `${tag}.wav`));
    return { reel, render, variants, code: `C${tag}` };
  };
  const account = (name) => db.prepare("INSERT INTO accounts (username, profile_dir, created_at) VALUES (?,?,?) RETURNING id").get(name, `accounts/${name}`, t).id;
  return { dir, dataDir, downloadDir, outputDir, db, projects, fill, account, t, put, done: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('a post is one thing, done exactly when it has a code, and goes to an account once', () => {
  const w = world();
  try {
    const [first] = w.projects.all();
    const item = w.fill(first, 'a');
    const acct = w.account('one');
    const insert = (cols) => {
      const row = { project_id: 1, account_id: acct, code: item.code, status: 'queued', created_at: w.t, ...cols };
      const keys = Object.keys(row);
      return w.db.prepare(`INSERT INTO posts (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(row));
    };
    assert.throws(() => insert({}), /CHECK/, 'a post that aims at neither a video nor a clip cannot exist');
    assert.throws(() => insert({ render_id: item.render, clip: 'x.mp4' }), /CHECK/, 'nor one that aims at both');
    assert.throws(() => insert({ render_id: item.render, status: 'done' }), /CHECK/, 'done without a code from Instagram cannot exist');
    assert.throws(() => insert({ render_id: item.render, status: 'queued', media_code: 'ABC' }), /CHECK/, 'nor a code on a post that has not gone out');

    insert({ render_id: item.render, variant_id: item.variants[0] });
    assert.throws(() => insert({ render_id: item.render, variant_id: item.variants[0] }), /UNIQUE/, 'the same edited video is never promised to one account twice, even while it is only queued');
    insert({ render_id: item.render, variant_id: item.variants[1] }); // another video of the reel is a different video
    w.db.prepare("UPDATE posts SET status='failed', error='x' WHERE variant_id=?").run(item.variants[0]);
    insert({ render_id: item.render, variant_id: item.variants[0] }); // a failed post may be tried again
    insert({ clip: 'x.mp4', status: 'scheduled', due_at: w.t });
    assert.throws(() => insert({ clip: 'x.mp4', status: 'queued' }), /UNIQUE/, 'a clip too');
  } finally {
    w.done();
  }
});

test('a project that is removed takes everything of its own, moves its files aside, and its number is not given out again', () => {
  const w = world();
  try {
    const [first] = w.projects.all();
    const keep = w.fill(first, 'a');
    const second = w.projects.create({ name: 'Second' });
    const gone = w.fill(second, 'b');
    const acct = w.account('one');
    w.db.prepare("INSERT INTO posts (project_id, account_id, render_id, variant_id, code, status, created_at) VALUES (?,?,?,?,?,'queued',?)").run(second.id, acct, gone.render, gone.variants[0], gone.code, w.t);
    w.db.prepare("INSERT INTO activity (day, actor, kind, project_id, n) VALUES ('2026-01-01','@one','post',?,1)").run(second.id);

    assert.equal(w.projects.remove(second.id), true);
    for (const table of ['reels', 'songs', 'found', 'runs', 'captions', 'variants', 'posts', 'activity']) {
      assert.equal(w.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id=?`).get(second.id).n, 0, `${table}: nothing of the removed project is left`);
    }
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM renders').get().n, 1, 'its made video went, the other project\'s stayed');
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM variants WHERE project_id=?').get(first.id).n, 2, 'the other project kept its edited videos');
    assert.deepEqual([w.db.prepare('SELECT COUNT(*) AS n FROM reels WHERE project_id=?').get(first.id).n, w.db.prepare('SELECT COUNT(*) AS n FROM captions WHERE project_id=?').get(first.id).n], [1, 1]);
    assert.ok(fs.existsSync(path.join(w.outputDir, keep.reel, 'variants', 'typed.mp4')), 'the other project\'s files are where they were');

    // Its files were moved into the archive, not deleted.
    const [stamp] = fs.readdirSync(path.join(w.dataDir, 'backups', 'deleted-projects'));
    const archive = path.join(w.dataDir, 'backups', 'deleted-projects', stamp);
    assert.ok(fs.existsSync(path.join(archive, 'output', gone.reel, 'variants', 'typed.mp4')), 'its edited video is in the archive');
    assert.ok(fs.existsSync(path.join(archive, 'data', 'songs', 'b.wav')), 'its song too');
    assert.ok(fs.existsSync(path.join(archive, 'downloads', 'b.mp4')), 'and its downloads folder');
    assert.ok(!fs.existsSync(path.join(w.outputDir, gone.reel)) || !fs.existsSync(path.join(w.outputDir, gone.reel, 'variants', 'typed.mp4')), 'nothing is left in the live folders');

    assert.ok(w.projects.create({ name: 'Third' }).id > second.id, 'a removed project\'s number is not reused');
  } finally {
    w.done();
  }
});

test('deleting an edited video removes its row, its file and its waiting post, and keeps the record of a post that went out', () => {
  const w = world();
  try {
    const [first] = w.projects.all();
    const item = w.fill(first, 'a');
    const acct = w.account('one');
    const post = (variant, status, extra = {}) =>
      w.db.prepare("INSERT INTO posts (project_id, account_id, render_id, variant_id, code, status, media_code, created_at) VALUES (?,?,?,?,?,?,?,?)").run(first.id, acct, item.render, variant, item.code, status, extra.media || null, w.t);
    post(item.variants[0], 'scheduled');
    const ctx = { pid: first.id, studio: { db: w.db, outputDir: w.outputDir } };
    const left = quote.discard(ctx, item.variants[0]);
    assert.equal(left.left, 1);
    assert.ok(!fs.existsSync(path.join(w.outputDir, item.reel, 'variants', 'typed.mp4')), 'the file is gone');
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM posts').get().n, 0, 'its scheduled post was cancelled');

    post(item.variants[1], 'done', { media: 'LIVE1' });
    quote.discard(ctx, item.variants[1]);
    const kept = w.db.prepare('SELECT status, variant_id FROM posts').get();
    assert.deepEqual({ ...kept }, { status: 'done', variant_id: null }, 'a post that went out keeps its record');

    const row = w.db.prepare("INSERT INTO variants (project_id, code, render_id, recipe, quote, n, file, at) VALUES (?,?,?,'typed','q',1,'../../etc/passwd',?) RETURNING id").get(first.id, item.code, item.render, w.t);
    assert.throws(() => quote.discard(ctx, row.id), /Bad path/, 'a file name that leaves the output folder is refused');
  } finally {
    w.done();
  }
});

test('after a crash: what was waiting is failed, what was going out is unknown until a person looks', () => {
  const w = world();
  try {
    const [first] = w.projects.all();
    const item = w.fill(first, 'a');
    const acct = w.account('one');
    const acct2 = w.account('two');
    const add = (account, variant, status) => w.db.prepare("INSERT INTO posts (project_id, account_id, render_id, variant_id, code, status, created_at) VALUES (?,?,?,?,?,?,?)").run(first.id, account, item.render, variant, item.code, status, w.t).lastInsertRowid;
    const waiting = add(acct, item.variants[0], 'queued');
    const going = add(acct2, item.variants[1], 'posting');
    assert.equal(publish.recover(w.db), 2);
    const status = (id) => w.db.prepare('SELECT status FROM posts WHERE id=?').get(id).status;
    assert.equal(status(waiting), 'failed', 'nothing went out: it can be posted again');
    assert.equal(status(going), 'unknown', 'it may be live');

    // An unknown post still counts as taken, so the same video is not offered to that account again.
    assert.throws(() => w.db.prepare("INSERT INTO posts (project_id, account_id, render_id, variant_id, code, status, created_at) VALUES (?,?,?,?,?,'queued',?)").run(first.id, acct2, item.render, item.variants[1], item.code, w.t), /UNIQUE/);

    publish.settle(w.db, going, true);
    assert.equal(w.db.prepare('SELECT status, media_code IS NOT NULL AS coded FROM posts WHERE id=?').get(going).coded, 1, 'looked at, and it was there: it is posted');
    assert.throws(() => publish.settle(w.db, going, true), /not waiting to be checked/, 'only an unknown post can be settled');
    const second = add(acct, item.variants[1], 'posting');
    publish.recover(w.db);
    publish.settle(w.db, second, false);
    assert.equal(status(second), 'failed', 'looked at, and it was not there: it can be posted again');
  } finally {
    w.done();
  }
});

test('the migration copies the database before it changes it, and keeps only the last three copies', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-backup-'));
  try {
    const file = path.join(dir, 'studio.db');
    openDb(file, { upTo: 11 }).close();
    assert.ok(!fs.existsSync(path.join(dir, 'backups')), 'a database that is brand new is not copied');
    for (const name of ['studio-v1-20200101000000.auto.db', 'studio-v2-20200102000000.auto.db', 'studio-v3-20200103000000.auto.db']) {
      fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'backups', name), 'old');
    }
    const db = openDb(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 14);
    db.close();
    const copies = fs.readdirSync(path.join(dir, 'backups')).sort();
    assert.equal(copies.length, 3, 'three copies are kept');
    assert.ok(copies.some((name) => name.startsWith('studio-v11-')), 'the newest is the one just made, of version 11');
    assert.ok(!copies.includes('studio-v1-20200101000000.auto.db'), 'the oldest was removed');
    const back = openDb(path.join(dir, 'backups', copies.find((name) => name.startsWith('studio-v11-'))), { upTo: 11 });
    assert.equal(back.prepare('PRAGMA user_version').get().user_version, 11, 'the copy is a working database of the old version');
    back.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
