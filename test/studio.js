'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planTiming, parseLyrics, scheduleLyrics, rng } = require('../src/studio/media');
const { openDb } = require('../src/studio/db');

let passed = 0;
const test = (name, fn) => {
  fn();
  passed += 1;
  console.log(`ok  ${name}`);
};

test('song longer than the reel: extend to the song', () => {
  const p = planTiming(30, 45);
  assert.equal(p.mode, 'extend');
  assert.equal(p.duration, 45);
  assert.equal(p.reelPart, 30);
});

test('start offset shortens the song part', () => {
  const p = planTiming(30, 60, 20); // 40s part
  assert.equal(p.mode, 'extend');
  assert.equal(p.duration, 40);
});

test('within a second: same length, the shorter wins', () => {
  assert.deepEqual(planTiming(30, 30.6), { status: 'pending', mode: 'exact', duration: 30, reelPart: 30 });
  assert.equal(planTiming(30.5, 30).duration, 30);
});

test('reel up to 3s longer: trimmed to the song', () => {
  const p = planTiming(33, 30);
  assert.equal(p.mode, 'trim');
  assert.equal(p.duration, 30);
  assert.equal(p.reelPart, 30);
});

test('reel more than 3s longer: skipped with a reason', () => {
  const p = planTiming(40, 30);
  assert.equal(p.status, 'skipped');
  assert.match(p.reason, /10\.0s longer/);
});

test('start offset past the end: skipped', () => {
  assert.equal(planTiming(30, 40, 39.5).status, 'skipped');
});

test('lyrics: LRC stamps, several per line, metadata ignored', () => {
  const { timed, plain } = parseLyrics('[ar:Someone]\n[00:10.5][00:40.0] hook\n[00:20] verse\nplain line');
  assert.deepEqual(timed.map((l) => [l.t, l.text]), [[10.5, 'hook'], [20, 'verse'], [40, 'hook']]);
  assert.deepEqual(plain, ['plain line']);
});

test('timed lyrics: offset subtracted, the line playing at the reel end carries on', () => {
  // Song part starts at 10s of the file; reel ends at 25s output time; output is 40s.
  const lines = scheduleLyrics('[00:30] a\n[00:38] b\n[00:45] c\n[00:60] d', 10, 25, 40);
  // a starts at 20 (before the reel ends): carried in at 25, capped at 6s after its start (26), kept at least 1.5s
  assert.deepEqual(lines.map((l) => [l.text, +l.a.toFixed(2), +l.b.toFixed(2)]), [['a', 25, 26.5], ['b', 28, 34], ['c', 35, 40]]);
});

test('untimed lyrics are spread over the photo part only', () => {
  const lines = scheduleLyrics('one\ntwo\nthree', 0, 30, 45);
  assert.equal(lines.length, 3);
  assert.ok(lines[0].a >= 30 && lines[2].b <= 45);
});

test('untimed lyrics: no more lines than fit at 1.5s each', () => {
  const lines = scheduleLyrics(Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n'), 0, 30, 34);
  assert.ok(lines.length <= 2);
});

test('seeded randomness repeats', () => {
  const a = rng(7);
  const b = rng(7);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
});

test('tables: migrations run once, constraints hold, cascade deletes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));
  const file = path.join(dir, 'studio.db');
  let db = openDb(file);
  db.close();
  db = openDb(file); // second open must not re-run migrations
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
  const t = Date.now();
  db.prepare("INSERT INTO reels (id, source, file_size, file_mtime, added_at, updated_at) VALUES ('r1','r1.mp4',1,1,?,?)").run(t, t);
  assert.equal(db.prepare('SELECT queued FROM reels').get().queued, 0, 'a downloaded reel waits to be picked');
  db.prepare("INSERT INTO songs (id, name, file, duration, created_at, updated_at) VALUES (1,'s','songs/s.mp3',40,?,?)").run(t, t);
  db.prepare("INSERT INTO renders (reel_id, song_id, status, seed, reel_rev, song_rev, created_at) VALUES ('r1',1,'pending',1,1,1,?)").run(t);
  assert.throws(() => db.prepare("UPDATE renders SET status='bogus'").run());
  assert.throws(() => db.prepare('UPDATE songs SET start_offset=-1').run());
  db.prepare('DELETE FROM songs WHERE id=1').run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM renders').get().n, 0);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(`\n${passed} studio tests passed`);
