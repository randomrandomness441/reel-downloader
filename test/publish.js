'use strict';

/**
 * Checks the posting code against a fake composer (REEL_POSTER=fake, so no Chrome opens):
 * accounts and their profile folders, the round-robin mapping of videos onto accounts,
 * the guard against posting the same video to the same account twice, and going on after
 * one account fails. Usage: node test/publish.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb, tx } = require('../src/studio/db');

process.env.REEL_POSTER = 'fake';
const publish = require('../src/studio/publish');
const { UserError } = require('../src/studio/worker');

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`ok  ${name}`);
};

const USER_ERROR = (err) => (err instanceof UserError ? 'a UserError' : `not a UserError (${err.constructor.name})`);
const assertUserError = (err, part) => {
  assert.ok(err, `expected a UserError, but the call succeeded`);
  assert.equal(USER_ERROR(err), 'a UserError', `expected a UserError, got: ${err.message}`);
  assert.match(err.message, part);
};

/** A stand-in studio: a real database in a temp folder, and finished videos on disk. */
function makeStudio(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-test-'));
  const studio = {
    db: openDb(path.join(root, 'data', 'studio.db')),
    dataDir: path.join(root, 'data'),
    downloadDir: path.join(root, 'downloads'),
    outputDir: path.join(root, 'output'),
  };
  fs.mkdirSync(studio.outputDir, { recursive: true });
  t.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return studio;
}

/** Two accounts and `n` finished videos, each with its output file on disk. */
function seed(studio, n) {
  tx(studio.db, () => {
    const haveSong = studio.db.prepare('SELECT 1 FROM songs WHERE file=?').get('song.mp3');
    if (!haveSong) {
      studio.db.prepare('INSERT INTO songs (name, file, duration, created_at, updated_at) VALUES (?,?,?,?,?)').run('Rihaayi', 'song.mp3', 40, Date.now(), Date.now());
    }
    const start = studio.db.prepare('SELECT COUNT(*) AS c FROM reels').get().c;
    for (let i = start + 1; i <= start + n; i += 1) {
      studio.db
        .prepare('INSERT INTO reels (id, source, file_size, file_mtime, added_at, updated_at) VALUES (?,?,?,?,?,?)')
        .run(`clip_${i}`, `clip_${i}.mp4`, 1000, Date.now(), Date.now(), Date.now());
      studio.db
        .prepare('INSERT INTO renders (reel_id, song_id, status, mode, output, seed, reel_rev, song_rev, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(`clip_${i}`, 1, 'done', 'exact', `out_${i}.mp4`, 1, 1, 1, Date.now(), Date.now());
      fs.writeFileSync(path.join(studio.outputDir, `out_${i}.mp4`), 'video');
    }
  });
}

/** Waits out the background batch, then returns every post row. */
async function settle(plan) {
  await plan.done;
  return studio.db.prepare('SELECT p.media_code, p.permalink, p.error, a.username FROM posts p JOIN accounts a ON a.id = p.account_id ORDER BY p.id').all();
}

let studio = null;
const cleanups = [];

async function main() {
  studio = makeStudio(cleanups);
  const add = async (fn) => {
    try {
      await fn();
      return null;
    } catch (err) {
      return err;
    }
  };

  await check('a fake sign-in adds @fake_user with its profile folder', async () => {
    publish.addAccount(studio);
    for (let i = 0; i < 100 && publish.publishState(studio).adding; i += 1) await new Promise((r) => setTimeout(r, 20));
    const state = publish.publishState(studio);
    assert.equal(state.accounts.length, 1);
    assert.equal(state.accounts[0].username, 'fake_user');
    assert.match(state.accounts[0].profileDir, /^accounts[\\/]login-\d+$/, 'the profile folder sits under the data dir');
    assert.ok(fs.existsSync(path.join(studio.dataDir, state.accounts[0].profileDir)), 'the folder was made');
    assert.match(state.note, /Added @fake_user/);
    assert.equal(state.adding, null);
  });

  await check('a second sign-in cannot start while the window is open, and duplicates are refused by name', async () => {
    const err = await add(() => {
      publish.addAccount(studio);
      publish.addAccount(studio);
    });
    assertUserError(err, /already open/);
    await publish.cancelAddAccount();
  });

  await check('two more accounts are added by hand for the mapping test', async () => {
    for (const name of ['acc1', 'acc2']) {
      studio.db.prepare('INSERT INTO accounts (username, profile_dir, created_at) VALUES (?,?,?)').run(name, `accounts/${name}`, Date.now());
      fs.mkdirSync(path.join(studio.dataDir, 'accounts', name), { recursive: true });
    }
  });

  await check('a batch with no accounts or no videos is refused', async () => {
    assertUserError(await add(() => publish.postBatch({ ...studio, db: openDb(':memory:') }, { renderIds: [1] })), /Add an Instagram account/);
    assertUserError(await add(() => publish.postBatch(studio, { renderIds: [] })), /Tick some finished videos/);
    assertUserError(await add(() => publish.postBatch(studio, { renderIds: [999] })), /Tick some finished videos/);
  });

  await check('videos map round and round over the accounts, and wrap', async () => {
    seed(studio, 4); // accounts in order: acc1, acc2, fake_user
    const plan = publish.postBatch(studio, { renderIds: [1, 2, 3, 4], caption: 'Rihaayi 🎶' }, { cooldownMs: 1 });
    assert.equal(plan.queued, 4);
    assert.deepEqual(plan.skipped, []);
    const rows = await settle(plan);
    assert.deepEqual(
      rows.map((r) => [r.username, r.media_code && 'code', r.error]),
      [
        ['acc1', 'code', null],
        ['acc2', 'code', null],
        ['fake_user', 'code', null],
        ['acc1', 'code', null], // the fourth video wraps around to the first account
      ],
      'first video to the first account, second to the next, and around again',
    );
    assert.ok(rows.every((r) => (r.permalink || '').startsWith('https://www.instagram.com/reel/')), 'every post carries its link');
  });

  await check('each further pass moves every video on to the next account, until all had each', async () => {
    for (const want of [4, 4]) {
      const plan = publish.postBatch(studio, { renderIds: [1, 2, 3, 4] }, { cooldownMs: 1 });
      assert.equal(plan.queued, want, 'each video goes to the next account that has not had it');
      assert.deepEqual(plan.skipped, []);
      await settle(plan);
    }
    const rows = await settle({ done: Promise.resolve() });
    assert.equal(rows.length, 12, 'every video reached every account exactly once');
    const pairs = new Set(rows.map((r) => `${r.media_code}:${r.username}`));
    assert.equal(pairs.size, 12, 'no pair repeats');
    assertUserError(await add(() => publish.postBatch(studio, { renderIds: [1, 2, 3, 4] }, { cooldownMs: 1 })), /already posted to every account/);
  });

  await check('one broken video does not stop the batch, and its failure is recorded', async () => {
    seed(studio, 1); // clip_5
    fs.rmSync(path.join(studio.outputDir, 'out_5.mp4')); // the fake refuses a missing file
    const plan = publish.postBatch(studio, { renderIds: [5] }, { cooldownMs: 1 });
    const rows = await settle(plan);
    assert.match(rows[rows.length - 1].error, /not on disk/);
    assert.equal(rows[rows.length - 1].media_code, null);
    assert.equal(publish.publishState(studio).posting, null, 'the batch is over');
  });

  await check('a custom poster is used as it is given', async () => {
    seed(studio, 1); // clip_6
    const seen = [];
    const plan = publish.postBatch(
      studio,
      { renderIds: [6] },
      {
        poster: async (job) => {
          seen.push(job);
          return { code: 'MINE', permalink: 'https://example.com/reel/MINE/' };
        },
        cooldownMs: 1,
      },
    );
    await settle(plan);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].caption, '', 'no caption was sent');
    const rows = studio.db.prepare('SELECT media_code FROM posts ORDER BY id DESC LIMIT 1').all();
    assert.equal(rows[0].media_code, 'MINE');
  });

  await check('removing an account leaves its folder and posts alone', async () => {
    const state = publish.publishState(studio);
    const acc = state.accounts.find((a) => a.username === 'acc2');
    publish.removeAccount(studio.db, acc.id);
    assert.equal(publish.publishState(studio).accounts.length, 2, 'acc1 and fake_user are left');
    assert.ok(fs.existsSync(path.join(studio.dataDir, acc.profileDir)), 'the profile folder stays on disk');
  });

  await check('the state has everything the page draws', async () => {
    const state = publish.publishState(studio);
    for (const key of ['accounts', 'videos', 'posts', 'adding', 'note', 'posting']) assert.ok(key in state, `${key} is there`);
    assert.ok(state.videos.every((v) => v.song_name && v.reel_id && 'posted' in v), 'videos carry what the list shows');
  });

  console.log(`\n${passed} checks passed`);
}

main()
  .then(() => {
    for (const fn of cleanups.splice(0)) fn();
  })
  .catch((err) => {
    for (const fn of cleanups.splice(0)) fn();
    console.error('\nPUBLISH TEST FAILED');
    console.error(err);
    process.exit(1);
  });
