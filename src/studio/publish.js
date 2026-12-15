'use strict';

/*
 * Posting finished reels to Instagram accounts, round and round.
 *
 * An account is one Chrome profile folder (data/accounts/...): its login was done once by
 * hand in its own window and is reused from then on. A batch maps the ticked videos onto
 * the accounts round-robin — first video to the first account, second to the next, and
 * around again — then posts them one at a time, each in its own composer window.
 *
 * REEL_POSTER=fake (tests) swaps the composer for stand-ins, so nothing touches Chrome.
 */

const fs = require('node:fs');
const path = require('node:path');
const { tx } = require('./db');
const { UserError } = require('./worker');
const { InstagramBrowser } = require('../browser');
const composer = require('./composer');

const VIEWPORT = { width: 560, height: 950 }; // the layout whose + opens the composer
const ADD_TIMEOUT_MS = 10 * 60 * 1000; // how long a sign-in window stays open
const COOLDOWN_MS = Number(process.env.POST_COOLDOWN_MS) || 5000;

const now = () => Date.now();

/* ---------- accounts ---------- */

const listAccounts = (db) =>
  db.prepare('SELECT id, username, profile_dir AS profileDir, created_at AS createdAt FROM accounts ORDER BY username').all();

/**
 * Opens a fresh Chrome window; once the user signs into it, the account is saved with the
 * profile folder it signed in from. One window at a time; the outcome is left in `note`
 * for the page to show.
 */
function addAccount(studio) {
  if (addJob) throw new UserError('A sign-in window is already open. Finish that one first.');
  const api = composer.pick();
  const dir = path.join(studio.dataDir, 'accounts', `login-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  addJob = { since: now() };
  note = null;
  addJob.done = (async () => {
    let username = null;
    if (api === composer.fake) {
      username = await api.awaitLogin({});
    } else {
      const browser = new InstagramBrowser({ profileDir: dir, viewport: VIEWPORT });
      addJob.browser = browser;
      const page = await browser.open();
      username = await api.awaitLogin({ browser, page, timeoutMs: ADD_TIMEOUT_MS });
      await browser.close();
    }
    const wasJob = addJob;
    addJob = null;
    if (!username) {
      note = wasJob.timedOut ? 'No sign-in in the window; it closed. Try again.' : 'The window closed without a sign-in.';
      return null;
    }
    const rel = path.relative(studio.dataDir, dir);
    const { changes } = studio.db
      .prepare('INSERT INTO accounts (username, profile_dir, created_at) VALUES (?,?,?) ON CONFLICT(username) DO NOTHING')
      .run(username, rel.split(path.sep).join('/'), now());
    note = changes ? `Added @${username}.` : `@${username} was already in the list.`;
    return username;
  })();
  addJob.done.catch((err) => {
    addJob = null;
    note = err.message;
  });
  return { since: addJob.since };
}

/** Marks the open sign-in window as timed out and closes it. */
async function cancelAddAccount() {
  if (!addJob) return;
  addJob.timedOut = true;
  const { browser } = addJob;
  if (browser) await browser.close().catch(() => {});
}

function removeAccount(db, id) {
  db.prepare('DELETE FROM accounts WHERE id=?').run(Number(id));
}

/* ---------- posting, round and round ---------- */

/**
 * Maps the ticked videos onto the accounts and starts posting. Returns at once with the
 * plan; `done` resolves when the whole batch went out (the route ignores it, tests await it).
 */
function postBatch(studio, job, { poster, cooldownMs = COOLDOWN_MS } = {}) {
  const { db, outputDir, dataDir } = studio;
  // A poster handed in replaces the composer outright (tests); otherwise the composer picks
  // real Chrome or the fake, from REEL_POSTER.
  const post = poster || composer.pick().postVideo;
  const real = !poster && composer.pick() !== composer.fake;
  const accounts = listAccounts(db);
  if (!accounts.length) throw new UserError('Add an Instagram account first.');
  if (batch.running) throw new UserError('A batch is already going out. Wait for it.');

  const ids = [...new Set((Array.isArray(job.renderIds) ? job.renderIds : []).map(Number).filter(Boolean))];
  const renders = ids
    .map((id) => db.prepare("SELECT id, output, reel_id FROM renders WHERE id=? AND status='done' AND output IS NOT NULL").get(id))
    .filter(Boolean);
  if (!renders.length) throw new UserError('Tick some finished videos first.');

  const caption = String(job.caption || '').trim();
  const jobs = [];
  const skipped = [];
  const counts = new Map(accounts.map((a) => [a.id, db.prepare('SELECT COUNT(*) AS n FROM posts WHERE account_id=? AND media_code IS NOT NULL').get(a.id).n]));
  for (const render of renders) {
    // Round and round: the account with the fewest posts takes the next video (ties go to
    // the first in order), so the batches stay even and a restart changes nothing.
    const [account] = accounts
      .filter((a) => !db.prepare('SELECT 1 FROM posts WHERE render_id=? AND account_id=? AND media_code IS NOT NULL').get(render.id, a.id))
      .sort((a, b) => counts.get(a.id) - counts.get(b.id) || a.username.localeCompare(b.username));
    if (!account) {
      skipped.push(render.id);
      continue;
    }
    counts.set(account.id, counts.get(account.id) + 1);
    jobs.push({ render, account });
  }
  if (!jobs.length) throw new UserError('Every ticked video was already posted to every account.');

  batch = { running: true, total: jobs.length, done: 0, failed: 0, current: null, startedAt: now() };
  const done = (async () => {
    for (const [i, j] of jobs.entries()) {
      batch.current = { username: j.account.username, reel: j.render.reel_id };
      const { lastInsertRowid: postId } = db
        .prepare('INSERT INTO posts (render_id, account_id, created_at) VALUES (?,?,?)')
        .run(j.render.id, j.account.id, now());
      try {
        const file = path.join(outputDir, j.render.output);
        let result;
        if (real) {
          const browser = new InstagramBrowser({ profileDir: path.join(dataDir, j.account.profileDir), viewport: VIEWPORT });
          const page = await browser.open();
          if (!(await browser.isLoggedIn().catch(() => false))) {
            await browser.close().catch(() => {});
            throw new UserError(`@${j.account.username} is not signed in any more. Remove the account and add it again.`);
          }
          result = await post({ browser, page, videoPath: file, caption });
          await browser.close().catch(() => {});
        } else {
          result = await post({ videoPath: file, caption });
        }
        db.prepare('UPDATE posts SET media_code=?, permalink=?, error=NULL WHERE id=?').run(result.code || null, result.permalink || null, postId);
      } catch (err) {
        batch.failed += 1;
        db.prepare('UPDATE posts SET error=? WHERE id=?').run(`@${j.account.username}: ${err.message}`, postId);
      }
      batch.done += 1;
      batch.current = null;
      if (i < jobs.length - 1) await new Promise((resolve) => setTimeout(resolve, cooldownMs));
    }
    batch.running = false;
  })();
  done.catch(() => {
    batch.running = false;
  });
  return { queued: jobs.length, skipped, done };
}

/* ---------- what the page shows ---------- */

function publishState(studio) {
  const { db } = studio;
  return {
    accounts: listAccounts(db),
    videos: db
      .prepare(
        `SELECT r.id, r.output, re.id AS reel_id, re.source, s.name AS song_name,
          (SELECT COUNT(*) FROM posts p WHERE p.render_id = r.id AND p.media_code IS NOT NULL) AS posted
         FROM renders r JOIN reels re ON re.id = r.reel_id JOIN songs s ON s.id = r.song_id
         WHERE r.status = 'done' AND r.output IS NOT NULL
         ORDER BY r.finished_at DESC LIMIT 200`,
      )
      .all(),
    posts: db
      .prepare(
        `SELECT p.id, p.render_id, p.account_id, a.username, p.media_code, p.permalink, p.error, p.created_at
         FROM posts p JOIN accounts a ON a.id = p.account_id ORDER BY p.id DESC LIMIT 50`,
      )
      .all(),
    adding: addJob ? { since: addJob.since } : null,
    note,
    posting: batch.running ? { ...batch } : null,
  };
}

/** Closes a sign-in window that is still open, for the app shutting down. */
async function close() {
  const job = addJob;
  if (job && job.browser) await job.browser.close().catch(() => {});
}

let addJob = null; // the one open sign-in window, if any
let note = null; // how the last add ended, for the page
let batch = { running: false, total: 0, done: 0, failed: 0, current: null };

module.exports = { addAccount, cancelAddAccount, removeAccount, listAccounts, postBatch, publishState, close };
