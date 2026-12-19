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
const { UserError } = require('./worker');
const { InstagramBrowser } = require('../browser');
const composer = require('./composer');
const metrics = require('../metrics');
const { buildCaption } = require('./caption');

const VIEWPORT = { width: 560, height: 950 }; // the layout whose + opens the composer
const ADD_TIMEOUT_MS = 10 * 60 * 1000; // how long a sign-in window stays open
const COOLDOWN_MS = Number(process.env.POST_COOLDOWN_MS) || 5000;

const now = () => Date.now();

/* ---------- accounts ---------- */

const listAccounts = (db) =>
  db.q('SELECT id, username, profile_dir AS profileDir, created_at AS createdAt FROM accounts ORDER BY username').all();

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
      // Signing in needs no phone-shaped layout (that one is for the composer when posting): a normal, maximised window,
      // so Instagram's own checks (a captcha, a code) can be read and clicked.
      const browser = new InstagramBrowser({ profileDir: dir });
      addJob.browser = browser;
      try {
        const page = await browser.open();
        username = await api.awaitLogin({ browser, page, timeoutMs: ADD_TIMEOUT_MS });
      } finally {
        await browser.close().catch(() => {});
      }
    }
    const wasJob = addJob;
    addJob = null;
    if (!username) {
      note = wasJob.timedOut ? 'No sign-in in the window; it closed. Try again.' : 'The window closed without a sign-in.';
      return null;
    }
    const rel = path.relative(studio.dataDir, dir);
    const { changes } = studio.db
      .q('INSERT INTO accounts (username, profile_dir, created_at) VALUES (?,?,?) ON CONFLICT(username) DO NOTHING')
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

/**
 * Removes an account and, with it, every post to it: its history goes too (the database cascades from the account).
 * Deleting a project or a song does not do this; their finished posts are kept.
 */
function removeAccount(db, id) {
  db.q('DELETE FROM accounts WHERE id=?').run(Number(id));
}

/* ---------- posting, round and round ---------- */

/** Accounts a job may use: the ones it names, or all of them. */
function accountsFor(db, wanted) {
  const all = listAccounts(db);
  const ids = new Set((Array.isArray(wanted) ? wanted : []).map(Number));
  const accounts = ids.size ? all.filter((a) => ids.has(a.id)) : all;
  if (!accounts.length) throw new UserError('Add an Instagram account first.');
  return accounts;
}

/**
 * The things to post: finished videos (`renderIds`) and clips posted as they are (`clips`: reels
 * of a project, by shortcode). Each carries the file to send.
 */
function resolveItems(studio, job) {
  const { db, outputDir, downloadDir } = studio;
  const items = [];
  const renderIds = [...new Set((Array.isArray(job.renderIds) ? job.renderIds : []).map(Number).filter(Boolean))];
  for (const id of renderIds) {
    const r = db.q("SELECT r.id, r.output, re.id AS reel_id, re.code, re.project_id, s.name AS song_name FROM renders r JOIN reels re ON re.id=r.reel_id JOIN songs s ON s.id=r.song_id WHERE r.id=? AND r.status='done' AND r.output IS NOT NULL").get(id);
    if (r) items.push({ renderId: r.id, reelId: r.reel_id, code: r.code, projectId: r.project_id, file: path.join(outputDir, r.output), songName: r.song_name, caption: captionOf(db, r.project_id, r.code) });
  }
  for (const id of [...new Set((Array.isArray(job.variants) ? job.variants : []).map(Number).filter(Boolean))]) {
    // An edited video: its own file, made from a finished video.
    const v = db.q("SELECT v.id, v.code, v.project_id, v.render_id, v.file, v.quote, re.id AS reel_id, s.name AS song_name FROM variants v JOIN renders r ON r.id=v.render_id JOIN reels re ON re.id=r.reel_id JOIN songs s ON s.id=r.song_id WHERE v.id=? AND r.status='done'").get(id);
    if (v && fs.existsSync(path.join(outputDir, v.file))) items.push({ renderId: v.render_id, variantId: v.id, reelId: v.reel_id, code: v.code, projectId: v.project_id, file: path.join(outputDir, v.file), songName: v.song_name, quote: v.quote, caption: captionOf(db, v.project_id, v.code) });
  }
  for (const clip of Array.isArray(job.clips) ? job.clips : []) {
    const r = db.q("SELECT id, source, code, project_id FROM reels WHERE project_id=? AND code=? AND stage!='missing'").get(Number(clip.projectId) || 1, String(clip.code));
    if (r) items.push({ renderId: null, reelId: r.id, code: r.code, projectId: r.project_id, clip: r.source, file: path.join(downloadDir, r.source), songName: null, caption: captionOf(db, r.project_id, r.code) });
  }
  // A reel with no caption typed for it gets one built: its own words, the credits, and hashtags (the Post step's, then the original reel's).
  const d = job.describe;
  if (d && (d.tags || d.credit)) {
    for (const item of items) {
      if (item.caption != null) continue;
      const info = (typeof job.reelInfo === 'function' && job.reelInfo(item.projectId, item.code)) || {};
      item.caption = buildCaption({ description: job.caption, quote: item.quote, credit: d.credit, tags: d.tags, username: info.username, original: info.caption });
    }
  }
  return items;
}

/** The caption written for this one reel, or null when none was (the batch's caption is used then). */
const captionOf = (db, projectId, code) => db.q('SELECT caption FROM captions WHERE project_id=? AND code=?').get(projectId, code)?.caption ?? null;

/** For each reel of a job: how many of these accounts have had it, or been promised it (the fewest, over its videos). */
function coverage(studio, job, accounts) {
  const out = new Map();
  for (const item of resolveItems(studio, job)) {
    // How many of the reel's videos have gone out: the fewest posts any one of its videos has (a reel is done when each has one).
    out.set(item.code, Math.min(out.get(item.code) ?? Infinity, livePosts(studio.db, item)));
  }
  return out;
}

const LIVE = "(media_code IS NOT NULL OR status IN ('scheduled','queued','posting','unknown'))";

/**
 * Has this reel, in any of its videos (made with any song, edited or a clip), gone to this account, or been promised it?
 * The same reel is never posted to one account twice; a finished post stays on record after its video is removed, so
 * it still counts.
 */
const reelTaken = (db, item, account) => Boolean(db.q(`SELECT 1 FROM posts WHERE project_id=? AND code=? AND account_id=? AND ${LIVE}`).get(item.projectId, item.code, account.id));

/** How many posts (done, or on their way) this very video has, on any account. A video goes out once. */
function livePosts(db, item) {
  if (item.variantId) return db.q(`SELECT COUNT(*) AS n FROM posts WHERE variant_id=? AND ${LIVE}`).get(item.variantId).n;
  if (item.renderId) return db.q(`SELECT COUNT(*) AS n FROM posts WHERE render_id=? AND variant_id IS NULL AND ${LIVE}`).get(item.renderId).n;
  return db.q(`SELECT COUNT(*) AS n FROM posts WHERE project_id=? AND code=? AND render_id IS NULL AND ${LIVE}`).get(item.projectId, item.code).n;
}

/** Has any video made from this item's render gone, or been promised, to this account? */
function renderTaken(db, item, account) {
  return item.renderId ? reelTaken(db, item, account) : false;
}

/** Has this item already gone, or been promised, to this account? */
function promised(db, item, account) {
  return reelTaken(db, item, account);
}

/**
 * Round and round: the account with the fewest posts takes the next item (ties go to the first in
 * order), so batches stay even and a restart changes nothing.
 */
function assign(db, items, accounts) {
  const counts = new Map(accounts.map((a) => [a.id, db.q(`SELECT COUNT(*) AS n FROM posts WHERE account_id=? AND ${LIVE}`).get(a.id).n]));
  const jobs = [];
  const skipped = [];
  // What this batch has already given away: the posts are written only after this loop, so the database does not know them yet.
  const given = new Set();
  const key = (item, account) => `${item.projectId}|${item.code}|${account.id}`;
  for (const item of items) {
    // A video that already went out (or is on its way) to any account is never sent again.
    if (livePosts(db, item) > 0) {
      skipped.push(item.renderId || item.code);
      continue;
    }
    // An edited video also stays off an account that already has another video made from the same reel and song.
    const [account] = accounts.filter((a) => !given.has(key(item, a)) && !promised(db, item, a) && !renderTaken(db, item, a)).sort((a, b) => counts.get(a.id) - counts.get(b.id) || a.username.localeCompare(b.username));
    if (!account) {
      skipped.push(item.renderId || item.code);
      continue;
    }
    counts.set(account.id, counts.get(account.id) + 1);
    given.add(key(item, account));
    jobs.push({ item, account });
  }
  return { jobs, skipped };
}

function insertPosts(db, jobs, status, caption, dueFor = () => null) {
  // The file and song are written on the post too, so the post still says what it was after its video is removed.
  const insert = db.q('INSERT INTO posts (render_id, account_id, status, caption, due_at, project_id, code, clip, created_at, variant_id, file_name, song_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const j of jobs) j.postId = insert.run(j.item.renderId, j.account.id, status, j.item.caption ?? caption, dueFor(j), j.item.projectId, j.item.code, j.item.clip || null, now(), j.item.variantId || null, path.basename(j.item.file), j.item.songName ?? null).lastInsertRowid;
}

/**
 * Sends posts that are already written down as `queued`, one at a time, each in its own window.
 * `done` resolves when the whole batch went out. Every outcome is written to the post's row.
 */
function send(studio, jobs, caption, { poster, cooldownMs = COOLDOWN_MS, openBrowser = null, gapMs = null } = {}) {
  const { db, dataDir } = studio;
  // A poster handed in replaces the composer outright (tests); otherwise the composer picks
  // real Chrome or the fake, from REEL_POSTER.
  const post = poster || composer.pick().postVideo;
  // Real Chrome windows are used when a way to open one is given, or when no poster was handed in and the composer is not the fake.
  const real = Boolean(openBrowser) || (!poster && composer.pick() !== composer.fake);
  // A full-size window (maximised), not a fixed phone-sized one: what is on screen is what a person would see.
  const open = openBrowser || ((profileDir) => new InstagramBrowser({ profileDir }));
  // One line for the poster: posts sent while it is busy join the end of it, and it works through them one by one.
  for (const j of jobs) pending.push({ j, caption, post, real, open, cooldownMs, gapMs });
  if (drain) {
    batch.total += jobs.length;
    return drain;
  }
  batch = { running: true, total: jobs.length, done: 0, failed: 0, current: null, startedAt: now() };
  drain = (async () => {
    while (pending.length) {
      // The first post whose account has rested long enough; when every account is still resting, wait for the soonest one.
      const t = now();
      const at = pending.findIndex((p) => readyAt(db, p) <= t);
      if (at < 0) {
        const soonest = Math.min(...pending.map((p) => readyAt(db, p)));
        batch.waiting = { until: soonest };
        studio.changed?.();
        await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(soonest - t, 50), 5000)));
        continue;
      }
      batch.waiting = null;
      const { j, caption: batchCaption, post: poster1, real: real1, open: open1, cooldownMs: pause, gapMs: gap } = pending.splice(at, 1)[0];
      const who = `@${j.account.username}`;
      // Re-read before it goes out: a post deleted while it waited (its video was removed) or changed is not sent.
      if (db.q('SELECT status FROM posts WHERE id=?').get(j.postId)?.status !== 'queued') {
        batch.done += 1; // counted as handled, not sent
        continue;
      }
      batch.current = { username: j.account.username, reel: j.item.reelId };
      db.q("UPDATE posts SET status='posting' WHERE id=?").run(j.postId);
      studio.changed?.();
      let browser = null;
      let shotPage = null;
      let result = null;
      let failure = null;
      try {
        const text = j.caption != null ? j.caption : j.item.caption ?? batchCaption;
        if (real1) {
          browser = open1(path.join(dataDir, j.account.profileDir));
          metrics.hit(db, who, 'window_open', 1, j.item.projectId);
          const page = await browser.open();
          shotPage = page;
          if (!(await browser.isLoggedIn().catch(() => false))) {
            throw new UserError(`${who} is not signed in any more. Remove the account and add it again.`);
          }
          result = await poster1({ browser, page, videoPath: j.item.file, caption: text, username: j.account.username });
        } else {
          result = await poster1({ videoPath: j.item.file, caption: text, username: j.account.username });
        }
      } catch (err) {
        failure = err;
        // What Instagram was showing when it failed, so the reason can be seen and not guessed.
        if (shotPage) {
          try {
            const dir = path.join(dataDir, 'failures');
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, `post-${j.postId}-${j.account.username}.png`);
            await shotPage.screenshot({ path: file, timeout: 8000 });
            failure.message = `${failure.message} (screenshot: data/failures/${path.basename(file)})`;
          } catch {}
        }
      } finally {
        if (browser) await browser.close().catch(() => {});
      }
      if (failure) {
        // Nothing went out: the post is failed, and may be tried again.
        batch.failed += 1;
        metrics.hit(db, who, 'post_failed', 1, j.item.projectId);
        db.q("UPDATE posts SET status='failed', error=? WHERE id=?").run(`${who}: ${failure.message || 'the post failed'}`, j.postId);
      } else {
        // The post went out. If its link could not be read, it still counts as posted, so it is never sent twice.
        // If writing that down fails, the post is `unknown` (it is live; a person checks), never `failed`, which would invite a second post.
        const code = result.code || `unverified-${j.postId}`;
        const link = result.permalink || `https://www.instagram.com/${j.account.username}/`;
        try {
          db.q("UPDATE posts SET status='done', media_code=?, permalink=?, error=NULL WHERE id=?").run(code, link, j.postId);
          metrics.hit(db, who, 'post', 1, j.item.projectId);
        } catch (err) {
          batch.failed += 1;
          try {
            db.q("UPDATE posts SET status='unknown', error=? WHERE id=?").run(`${who}: it went out, but could not be written down (${err.message}). Check Instagram before posting it again.`, j.postId);
          } catch {}
        }
      }
      // This account rests before its next post: a random time within the gap (when there is one).
      if (gap) accountRest.set(j.account.id, now() + gap[0] + Math.random() * Math.max(0, gap[1] - gap[0]));
      batch.done += 1;
      batch.current = null;
      studio.changed?.(); // the page learns each post as it lands
      if (pending.length) await new Promise((resolve) => setTimeout(resolve, pause));
    }
    // Cleared in the same tick as the loop's last look at `pending`, so a post sent a moment later starts a new run
    // and is never left waiting for one that has already finished.
    batch.running = false;
    drain = null;
  })();
  return drain;
}

/**
 * Maps the ticked items onto the accounts and starts posting. Returns at once with the plan;
 * `done` resolves when the whole batch went out (the route ignores it, tests await it).
 */
function postBatch(studio, job, opts = {}) {
  const { db } = studio;
  const accounts = accountsFor(db, job.accounts);
  const items = resolveItems(studio, job);
  if (!items.length) throw new UserError('Tick some finished videos first.');
  const caption = String(job.caption || '').trim();
  const { jobs, skipped } = assign(db, items, accounts);
  if (!jobs.length) throw new UserError('Every ticked video was already posted to every account.');
  // Every post is written down before anything goes out, so a stopped app leaves a clear trace.
  insertPosts(db, jobs, 'queued', caption);
  studio.changed?.();
  const gapMs = job.gap && Number(job.gap.max) > 0 ? [Math.max(0, Number(job.gap.min) || 0) * 60000, Math.max(Number(job.gap.min) || 0, Number(job.gap.max)) * 60000] : null;
  const done = send(studio, jobs, caption, { gapMs, ...opts });
  return { queued: jobs.length, skipped, done };
}

/** Local time of day, in minutes, that scheduled posts start from on a new day. */
const DAY_START = 9 * 60;

/**
 * Gives each item a time on an account: at least `everyMinutes` after that account's last
 * scheduled post, and no more than `perDay` posts on any one local day (the rest roll to the
 * next morning). Nothing is sent now; sendDue() sends each when its time comes.
 */
function schedulePosts(studio, job, { everyMinutes = 60, perDay = 3, at = now() } = {}) {
  const { db } = studio;
  const accounts = accountsFor(db, job.accounts);
  const items = resolveItems(studio, job);
  if (!items.length) throw new UserError('Nothing to schedule.');
  const caption = String(job.caption || '').trim();
  const { jobs, skipped } = assign(db, items, accounts);
  const step = Math.max(1, everyMinutes) * 60000;
  const last = new Map(accounts.map((a) => [a.id, db.q("SELECT MAX(due_at) AS t FROM posts WHERE account_id=? AND status='scheduled'").get(a.id).t || 0]));
  const dayKey = (t) => new Date(t).toDateString();
  const load = new Map(); // account id + day -> posts already on that day
  const onDay = (a, t) => {
    const key = `${a.id}|${dayKey(t)}`;
    if (!load.has(key)) {
      const start = new Date(t).setHours(0, 0, 0, 0);
      load.set(key, db.q("SELECT COUNT(*) AS n FROM posts WHERE account_id=? AND due_at>=? AND due_at<? AND status IN ('scheduled','queued','posting','done')").get(a.id, start, start + 86400000).n);
    }
    return key;
  };
  const dueOf = new Map();
  for (const j of jobs) {
    let t = Math.max(at, last.get(j.account.id) ? last.get(j.account.id) + step : at);
    for (;;) {
      const key = onDay(j.account, t);
      if (load.get(key) < Math.max(1, perDay)) {
        load.set(key, load.get(key) + 1);
        break;
      }
      const next = new Date(t);
      next.setDate(next.getDate() + 1);
      next.setHours(Math.floor(DAY_START / 60), DAY_START % 60, 0, 0);
      t = next.getTime();
    }
    last.set(j.account.id, t);
    dueOf.set(j, t);
  }
  insertPosts(db, jobs, 'scheduled', caption, (j) => dueOf.get(j));
  studio.changed?.();
  return { scheduled: jobs.length, skipped, times: jobs.map((j) => ({ code: j.item.code, username: j.account.username, dueAt: dueOf.get(j) })) };
}

/** Sends the scheduled posts whose time has come. Called on a timer; does nothing while a batch is going out. */
function sendDue(studio, opts = {}) {
  const { db } = studio;
  if (batch.running || studio.closed) return null;
  const rows = db
    .q("SELECT p.id, p.render_id, p.variant_id, p.account_id, p.caption, p.project_id, p.code, p.clip, a.username, a.profile_dir AS profileDir FROM posts p JOIN accounts a ON a.id=p.account_id WHERE p.status='scheduled' AND p.due_at<=? ORDER BY p.due_at LIMIT 20")
    .all(now());
  const jobs = [];
  for (const r of rows) {
    const item = r.variant_id ? resolveItems(studio, { variants: [r.variant_id] })[0] : r.render_id ? resolveItems(studio, { renderIds: [r.render_id] })[0] : resolveItems(studio, { clips: [{ projectId: r.project_id, code: r.code }] })[0];
    if (!item) {
      db.q("UPDATE posts SET status='failed', error='The video is gone, so it was not posted.' WHERE id=?").run(r.id);
      continue;
    }
    db.q("UPDATE posts SET status='queued' WHERE id=?").run(r.id);
    jobs.push({ postId: r.id, item, account: { id: r.account_id, username: r.username, profileDir: r.profileDir }, caption: r.caption || '' });
  }
  return jobs.length ? send(studio, jobs, '', opts) : null;
}

/* ---------- what the page shows ---------- */

function publishState(studio, projectId = null) {
  const { db } = studio;
  return {
    accounts: listAccounts(db),
    videos: db
      .q(
        `SELECT r.id, r.output, re.id AS reel_id, re.source, s.name AS song_name
         FROM renders r JOIN reels re ON re.id = r.reel_id JOIN songs s ON s.id = r.song_id
         WHERE r.status = 'done' AND r.output IS NOT NULL AND (? IS NULL OR re.project_id = ?)
         ORDER BY r.finished_at DESC LIMIT 200`,
      )
      .all(projectId, projectId),
    // Accounts a reel has been posted to, keyed `project_id|code`, over every post of the project (the list below is only the latest 50).
    posted: Object.fromEntries(
      db.q('SELECT project_id, code, COUNT(DISTINCT account_id) AS n FROM posts WHERE media_code IS NOT NULL AND (? IS NULL OR project_id = ?) GROUP BY project_id, code').all(projectId, projectId).map((r) => [`${r.project_id}|${r.code}`, r.n]),
    ),
    // A post keeps its file and song name, so one whose made video was removed still says what it was.
    posts: db
      .q(
        `SELECT p.id, p.render_id, p.variant_id, p.account_id, a.username, p.status, p.media_code, p.permalink, p.error, p.created_at, p.due_at, p.project_id, p.code,
           COALESCE(s.name, p.song_name, p.file_name, p.code) AS song
         FROM posts p JOIN accounts a ON a.id = p.account_id
           LEFT JOIN renders r ON r.id = p.render_id LEFT JOIN songs s ON s.id = r.song_id
         WHERE (? IS NULL OR p.project_id = ?) ORDER BY p.id DESC LIMIT 50`,
      )
      .all(projectId, projectId),
    adding: addJob ? { since: addJob.since } : null,
    note,
    posting: batch.running ? { ...batch } : null,
  };
}

/**
 * Posts that were waiting when the app stopped are marked failed (nothing went out; post again). One that was
 * going out is `unknown`: it may be live, so it is never offered for a second post until a person has looked.
 */
function recover(db) {
  const failed = db.q("UPDATE posts SET status='failed', error='The app stopped before this was posted. Tick the video and post it again.' WHERE status='queued'").run().changes;
  const unknown = db.q("UPDATE posts SET status='unknown', error='The app stopped while this was going out. Check Instagram, then say whether it is there.' WHERE status='posting'").run().changes;
  return failed + unknown;
}/** A person has looked at Instagram: a post that was `unknown` went out (it counts as posted) or did not (it may be tried again). */
function settle(db, id, posted) {
  const row = db.q("SELECT id, render_id, clip FROM posts WHERE id=? AND status='unknown'").get(Number(id));
  if (!row) throw new UserError('That post is not waiting to be checked.');
  if (posted) db.q("UPDATE posts SET status='done', media_code=?, error=NULL WHERE id=?").run(`checked-${row.id}`, row.id);
  // A post whose video is gone is only a record: when it did not go out, the record goes (it is not failed, which needs a video).
  else if (row.render_id == null && row.clip == null) db.q('DELETE FROM posts WHERE id=?').run(row.id);
  else db.q("UPDATE posts SET status='failed', error='Checked on Instagram: it was not posted.' WHERE id=?").run(row.id);
}

/**
 * Startup check (logs, changes nothing): activity counts a `post` for each post that went out, so for each day and
 * project it cannot be more than the finished posts written down. A day with more is logged once. (A post is dated by
 * the day it was written down, so one that was queued before midnight and went out after it can show here.)
 */
function auditPosts(db, log = console.log) {
  const dayOf = (t) => new Intl.DateTimeFormat('sv-SE').format(new Date(t));
  const written = new Map();
  for (const r of db.q('SELECT project_id, created_at FROM posts WHERE media_code IS NOT NULL').all()) {
    const key = `${dayOf(r.created_at)}|${r.project_id}`;
    written.set(key, (written.get(key) || 0) + 1);
  }
  const short = [];
  for (const r of db.q("SELECT day, project_id, SUM(n) AS n FROM activity WHERE kind='post' GROUP BY day, project_id").all()) {
    const have = written.get(`${r.day}|${r.project_id}`) || 0;
    if (r.n > have) short.push(`${r.day} project ${r.project_id}: ${r.n} counted, ${have} written down`);
  }
  if (short.length) log(`Post audit: more posts are counted than written down (${short.join('; ')}). Nothing was changed.`);
  return short;
}

/** Closes a sign-in window that is still open, for the app shutting down. */
async function close() {
  const job = addJob;
  if (job && job.browser) await job.browser.close().catch(() => {});
}

/** When each account may post again (account id -> time), set after each of its posts; seeded from the last post on record after a restart. */
const accountRest = new Map();
function readyAt(db, pendingItem) {
  const { j, gapMs } = pendingItem;
  if (!gapMs) return 0;
  const id = j.account.id;
  if (!accountRest.has(id)) {
    const last = db.q("SELECT MAX(created_at) AS t FROM posts WHERE account_id=? AND status IN ('done','unknown','posting')").get(id)?.t || 0;
    accountRest.set(id, last ? last + gapMs[0] : 0);
  }
  return accountRest.get(id);
}

let addJob = null; // the one open sign-in window, if any
let note = null; // how the last add ended, for the page
let batch = { running: false, total: 0, done: 0, failed: 0, current: null };
let pending = []; // posts written down and waiting for the poster
let drain = null; // the poster working through them, while there is something to do

module.exports = { addAccount, cancelAddAccount, removeAccount, listAccounts, accountsFor, coverage, postBatch, schedulePosts, sendDue, publishState, recover, settle, auditPosts, close };
