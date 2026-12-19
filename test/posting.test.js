'use strict';

/*
 * Posting, round and round, and never losing track of what went out: an even spread over the
 * accounts, a broken post that does not stop the batch, posts written down before they are sent,
 * a crash that leaves the truth in the list, a post that cannot be told apart from an old one.
 */

process.env.REEL_POSTER = 'fake';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../src/studio/db');
const publish = require('../src/studio/publish');
const { newReelCode } = require('../src/studio/composer');
const { UserError } = require('../src/studio/worker');

/** A real database in a temp folder, finished videos on disk, and the accounts named. */
function world(t, accounts, videos) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'posting-test-'));
  const studio = { db: openDb(path.join(root, 'data', 'studio.db')), dataDir: path.join(root, 'data'), downloadDir: path.join(root, 'dl'), outputDir: path.join(root, 'out') };
  fs.mkdirSync(studio.outputDir, { recursive: true });
  t.after(() => {
    studio.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { db } = studio;
  db.q('INSERT INTO songs (name, file, duration, created_at, updated_at, project_id) VALUES (?,?,?,?,?,1)').run('Song', 'song.mp3', 40, 1, 1);
  for (const name of accounts) db.q('INSERT INTO accounts (username, profile_dir, created_at) VALUES (?,?,?)').run(name, `accounts/${name}`, 1);
  for (let i = 1; i <= videos; i += 1) {
    db.q('INSERT INTO reels (id, source, code, project_id, file_size, file_mtime, added_at, updated_at) VALUES (?,?,?,1,?,?,?,?)').run(`clip_${i}`, `clip_${i}.mp4`, `clip_${i}`, 1, 1, 1, 1);
    db.q("INSERT INTO renders (reel_id, song_id, status, mode, output, seed, reel_rev, song_rev, created_at, finished_at) VALUES (?,?,'done','exact',?,1,1,1,1,1)").run(`clip_${i}`, 1, `out_${i}.mp4`);
    fs.writeFileSync(path.join(studio.outputDir, `out_${i}.mp4`), 'video');
  }
  const rows = () => db.q('SELECT p.status, p.media_code, p.permalink, p.error, a.username FROM posts p JOIN accounts a ON a.id=p.account_id ORDER BY p.id').all();
  const ids = db.q('SELECT id FROM renders ORDER BY id').all().map((r) => r.id);
  return { studio, db, rows, ids };
}

const go = (studio, job, deps = {}) => publish.postBatch(studio, job, { cooldownMs: 1, ...deps });

test('videos go round and round over the accounts, each pass moving on, until every account had each', async (t) => {
  const { studio, rows, ids } = world(t, ['acc1', 'acc2', 'acc3'], 4);
  const first = go(studio, { renderIds: ids, caption: 'hi' });
  assert.equal(first.queued, 4);
  await first.done;
  assert.deepEqual(rows().map((r) => r.username), ['acc1', 'acc2', 'acc3', 'acc1'], 'first to the first account, second to the next, and around again');
  assert.ok(rows().every((r) => r.status === 'done' && r.permalink.startsWith('https://www.instagram.com/reel/')), 'every post carries its link');
  for (let pass = 0; pass < 2; pass += 1) await go(studio, { renderIds: ids }).done;
  const pairs = new Set(rows().map((r) => `${r.permalink}:${r.username}`));
  assert.equal(rows().length, 12);
  assert.equal(pairs.size, 12, 'every video reached every account exactly once');
  assert.throws(() => go(studio, { renderIds: ids }), (err) => err instanceof UserError && /already posted to every account/.test(err.message));
});

test('a broken post does not stop the batch, and always leaves a reason', async (t) => {
  const { studio, rows, ids } = world(t, ['acc1', 'acc2'], 3);
  let n = 0;
  const poster = async () => {
    n += 1;
    if (n === 1) throw new Error('Instagram refused the upload');
    if (n === 2) throw new Error(''); // even a message-less failure must not leave a blank
    return { code: 'OK1', permalink: 'https://www.instagram.com/reel/OK1/' };
  };
  await go(studio, { renderIds: ids }, { poster }).done;
  const got = rows();
  assert.deepEqual(got.map((r) => r.status), ['failed', 'failed', 'done'], 'the third went out after two failed');
  assert.match(got[0].error, /^@acc1: Instagram refused the upload/);
  assert.match(got[1].error, /^@acc2: the post failed/);
  assert.equal(publish.publishState(studio).posting, null, 'the batch is over');
});

test('posts are written down before they go out, and a crash leaves the truth in the list', async (t) => {
  const { studio, db, rows, ids } = world(t, ['acc1', 'acc2'], 2);
  let during;
  const plan = go(studio, { renderIds: ids, caption: 'hello', accounts: [1] }, {
    poster: async () => {
      during = db.q("SELECT status, caption FROM posts WHERE status='posting'").get();
      return { code: 'C1', permalink: 'https://www.instagram.com/reel/C1/' };
    },
  });
  assert.deepEqual(rows().map((r) => r.status), ['posting', 'queued'], 'the first is under way and the second is written down, waiting its turn');
  await plan.done;
  assert.deepEqual({ ...during }, { status: 'posting', caption: 'hello' });

  // A crash: two posts that never finished.
  db.q("INSERT INTO posts (render_id, account_id, status, created_at, project_id, code) VALUES (?,2,'queued',1,1,'clip_1')").run(ids[0]);
  db.q("INSERT INTO posts (render_id, account_id, status, created_at, project_id, code) VALUES (?,2,'posting',1,1,'clip_2')").run(ids[1]);
  assert.equal(publish.recover(db), 2);
  const stuck = Object.fromEntries(db.q('SELECT code, status, error, media_code FROM posts WHERE created_at=1').all().map((r) => [r.code, r]));
  assert.ok(stuck.clip_1.status === 'failed' && /stopped before this was posted/.test(stuck.clip_1.error) && stuck.clip_1.media_code === null, 'one that never started: failed, with the reason, and not sent again');
  assert.ok(stuck.clip_2.status === 'unknown' && /Check Instagram/.test(stuck.clip_2.error) && stuck.clip_2.media_code === null, 'one that was going out: unknown, because it may be live');
  assert.equal(publish.recover(db), 0);
});

test('a post whose link cannot be read still counts as posted, so it is never sent twice', async (t) => {
  const { studio, db, rows, ids } = world(t, ['acc1'], 1);
  await go(studio, { renderIds: ids }, { poster: async () => ({ code: null, permalink: null }) }).done;
  const [row] = rows();
  assert.equal(row.status, 'done');
  assert.match(row.media_code, /^unverified-\d+$/);
  assert.equal(row.permalink, 'https://www.instagram.com/acc1/', 'it points at the profile');
  assert.throws(() => go(studio, { renderIds: ids }), /already posted to every account/);
  assert.equal(db.q('SELECT COUNT(*) AS n FROM posts').get().n, 1);
});

test('the Chrome window is closed when a post fails, and when the account is signed out', async (t) => {
  const { studio, rows, ids } = world(t, ['acc1', 'acc2'], 2);
  let opened = 0;
  let closed = 0;
  const window = (loggedIn) => () => {
    opened += 1;
    return { async open() { return {}; }, async isLoggedIn() { return loggedIn; }, async close() { closed += 1; } };
  };
  await go(studio, { renderIds: ids }, { openBrowser: window(true), poster: async () => { throw new Error('the composer broke'); } }).done;
  assert.deepEqual([opened, closed], [2, 2], 'a window per post, every one closed');
  await go(studio, { renderIds: ids }, { openBrowser: window(false), poster: async () => ({ code: 'X' }) }).done;
  assert.deepEqual([opened, closed], [4, 4]);
  assert.ok(rows().slice(2).every((r) => /not signed in any more/.test(r.error)), 'a signed-out account says so');
});

test('the new reel is told from a pinned or older one', () => {
  const before = new Set(['PINNED', 'OLD1', 'OLD2']);
  assert.equal(newReelCode(['PINNED', 'NEW', 'OLD1', 'OLD2'], before), 'NEW', 'a pinned reel comes first in the grid, but it was there already');
  assert.equal(newReelCode(['PINNED', 'OLD1', 'OLD2'], before), null, 'nothing new yet: keep looking');
  assert.equal(newReelCode(['A', 'B'], null), 'A', 'with no earlier look, the first one');
});
