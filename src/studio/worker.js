'use strict';

/*
 * The studio workflow. One worker, one job at a time:
 *
 *   ingest    videos in downloads/ that are not in `reels` yet (or whose file changed);
 *             they wait there until they are picked in the Studio
 *   separate  picked reels in stage `new` → Demucs → `ready`
 *   plan      every ready reel × song gets a `renders` row: pending or skipped
 *   render    pending → rendering → done | failed
 *
 * It wakes up when something changes (upload, edit, a finished download) and also
 * looks at the downloads folder every 30 seconds.
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { openDb, tx, HISTORY } = require('./db');
const media = require('./media');

const VIDEO_EXT = /\.(mp4|mov|webm|mkv)$/i;
const SONG_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg']);
const PHOTO_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const MAX_ATTEMPTS = 3;
const CHANGED_WHILE_MAKING = 'The song was changed while this video was being made. Press Edit to make it again.';

const now = () => Date.now();
const seed = () => crypto.randomInt(1, 2 ** 31 - 1);
const safeId = (name) =>
  String(name)
    .replace(/\.[^.]+$/, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^[_.]+|_+$/g, '')
    .slice(0, 80) || 'video';
const slug = (s) => safeId(s).toLowerCase().slice(0, 30);

/** Resolves `rel` under `root` and refuses anything that would leave it. */
function inside(root, rel) {
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('Bad path');
  return abs;
}

/** Refuses (before anything is changed) when a post of these videos is going out right now: its record would be lost. `where` is a condition on posts. */
function refuseIfPosting(db, where, args) {
  if (db.q(`SELECT 1 FROM posts WHERE status='posting' AND (${where})`).get(...args)) throw new UserError('A post of this video is going out right now. Try again when it has gone out.');
}

/** Waiting and failed posts of these videos go in the same step as the videos: they are not history and cannot outlive them. */
function dropNotHistory(db, where, args) {
  db.q(`DELETE FROM posts WHERE status IN ('scheduled','queued','failed') AND (${where})`).run(...args);
}

/**
 * Finished posts of these videos stay on record once their videos are gone. Two finished posts of one reel to one account
 * (made with two songs, before the guard against it) would collide on record: the earliest is kept, the others are removed.
 */
function keepOneHistory(db, where, args) {
  const rows = db.q(`SELECT id, project_id, code, account_id FROM posts WHERE status IN ${HISTORY} AND render_id IS NOT NULL AND clip IS NULL AND (${where}) ORDER BY (status='done') DESC, created_at, id`).all(...args);
  const kept = new Set();
  for (const r of rows) {
    const key = `${r.project_id}|${r.code}|${r.account_id}`;
    const onRecord = db.q(`SELECT 1 FROM posts WHERE render_id IS NULL AND clip IS NULL AND status IN ${HISTORY} AND project_id=? AND code=? AND account_id=?`).get(r.project_id, r.code, r.account_id);
    if (onRecord || kept.has(key)) db.q('DELETE FROM posts WHERE id=?').run(r.id);
    else kept.add(key);
  }
}

/** Removes the waiting posts of videos that are about to go, in the same step as the videos (refused while one is going out). */
function dropWaitingPosts(db, where, args) {
  refuseIfPosting(db, where, args);
  dropNotHistory(db, where, args);
}

class Studio {
  /**
   * `db`: a shared database (the app owns it); without one the studio opens and owns its own.
   * `projects`: where each project's files are read from. `codeOf(projectId, fileName)`: the shortcode
   * a downloaded file belongs to. `hooks`: { arrived(pid, code), rendered(pid, code) }, set by the app.
   */
  constructor({ dataDir, downloadDir, outputDir, bus, db = null, codeOf = null, projects = null }) {
    this.dataDir = path.resolve(dataDir);
    this.downloadDir = path.resolve(downloadDir);
    this.outputDir = path.resolve(outputDir);
    this.bus = bus;
    this.ownsDb = !db;
    this.db = db || openDb(path.join(this.dataDir, 'studio.db'));
    this.codeOf = codeOf || (() => null);
    this.projects = projects || { all: () => [{ id: 1, slug: 'reel-remix' }], dir: () => this.downloadDir, rel: (_p, name) => name };
    this.hooks = { arrived() {}, rendered() {}, unmade() {} }; // unmade(pid, codes, stepIds): forget these steps
    this.ingesting = null;
    this.dirs = {
      songs: path.join(this.dataDir, 'songs'),
      photos: path.join(this.dataDir, 'photos'),
      stems: path.join(this.dataDir, 'stems'),
      work: path.join(this.dataDir, 'work'),
    };
    for (const dir of Object.values(this.dirs)) fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(this.outputDir, { recursive: true });
    this.closed = false;
    this.current = null; // { kind, id, songId, text, controller }
    this.songQueue = new Map(); // song id → the last save or removal of it that is still going (see inSongQueue)
    this.wakeup = null;
    this.awake = null; // a caffeinate process while there is work
    this.changedTimer = null;
    this.reconcile();
  }

  /* ---------- startup ---------- */

  /** Puts the tables and the folders back in agreement after a crash or restart. */
  reconcile() {
    const db = this.db;
    tx(db, () => {
      db.q("UPDATE reels SET stage='new' WHERE stage='separating'").run();
      db.q("UPDATE renders SET status='pending' WHERE status='rendering'").run();
      for (const r of db.q("SELECT id, vocals FROM reels WHERE stage='ready' AND has_audio=1").all()) {
        if (!r.vocals || !fs.existsSync(path.join(this.dataDir, r.vocals))) db.q("UPDATE reels SET stage='new', vocals=NULL WHERE id=?").run(r.id);
      }
      for (const r of db.q("SELECT id, output FROM renders WHERE status='done'").all()) {
        if (!r.output || !fs.existsSync(path.join(this.outputDir, r.output))) {
          db.q("UPDATE renders SET status='pending', output=NULL, attempts=0 WHERE id=?").run(r.id);
        }
      }
    });
    fs.rmSync(this.dirs.work, { recursive: true, force: true });
    fs.mkdirSync(this.dirs.work, { recursive: true });
    // A slice cut that a crash cut short: its temporary name is never a row's file, so it can go.
    const songsDir = path.join(this.dataDir, 'songs');
    for (const name of fs.existsSync(songsDir) ? fs.readdirSync(songsDir) : []) {
      if (/-slice\.part\./.test(name)) fs.rmSync(path.join(songsDir, name), { force: true });
    }
    // Half-written outputs and files no row points at.
    const known = new Set(db.q('SELECT output FROM renders WHERE output IS NOT NULL').all().map((r) => r.output));
    const edited = new Set(db.q('SELECT file FROM variants').all().map((v) => v.file));
    for (const reelDir of fs.existsSync(this.outputDir) ? fs.readdirSync(this.outputDir) : []) {
      const dir = path.join(this.outputDir, reelDir);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const name of fs.readdirSync(dir)) {
        const rel = `${reelDir}/${name}`;
        if (name.includes('.part.') || (name.endsWith('.mp4') && !known.has(rel))) fs.rmSync(path.join(dir, name), { force: true });
      }
      // Edited videos no row points at, and half-written ones.
      const vdir = path.join(dir, 'variants');
      for (const name of fs.existsSync(vdir) ? fs.readdirSync(vdir) : []) {
        if (name.startsWith('.quote-') || (name.endsWith('.mp4') && !edited.has(`${reelDir}/variants/${name}`))) fs.rmSync(path.join(vdir, name), { force: true });
      }
    }
  }

  /* ---------- the loop ---------- */

  start() {
    this.loop().catch((err) => console.error('studio worker stopped:', err));
  }

  wake() {
    if (this.wakeup) this.wakeup();
  }

  async loop() {
    while (!this.closed) {
      let worked = false;
      this.keepAwake();
      try {
        worked = await this.step();
      } catch (err) {
        if (!this.closed) console.error('studio:', err); // a step cut short by closing is not an error
      }
      if (this.closed) break;
      if (!worked) {
        this.awake?.kill();
        this.awake = null;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 30000);
          this.wakeup = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.wakeup = null;
      }
    }
  }

  /**
   * On a Mac, holds the computer awake while there is work. A laptop on battery otherwise
   * sleeps after a minute, and the queue only moves for a few seconds every ten minutes.
   */
  keepAwake() {
    if (process.platform !== 'darwin' || this.awake) return;
    const child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    // Without caffeinate the work goes on all the same; only the computer may sleep.
    const gone = () => {
      if (this.awake === child) this.awake = null;
    };
    child.on('error', gone);
    child.on('exit', gone);
    this.awake = child;
  }

  async step() {
    await this.ingest();
    if (await this.separateNext()) return true;
    this.plan();
    return this.renderNext();
  }

  changed() {
    clearTimeout(this.changedTimer);
    this.changedTimer = setTimeout(() => this.bus.emit({ type: 'studio' }), 150);
  }

  progress(text) {
    if (!this.current) return;
    this.current.text = text;
    this.bus.emit({ type: 'studio:progress', current: this.currentInfo() });
  }

  currentInfo() {
    if (!this.current) return null;
    const { kind, id, text, startedAt } = this.current;
    return { kind, id, text, startedAt };
  }

  /* ---------- 1. ingest ---------- */

  /** Looks at the downloads folder. Callers that arrive while a look is under way share it. */
  ingest() {
    if (!this.ingesting) this.ingesting = this.scanDownloads().finally(() => (this.ingesting = null));
    return this.ingesting;
  }

  async scanDownloads() {
    for (const project of this.projects.all()) await this.scanProject(project);
  }

  /** Does this project's Make step cut a reel that is longer than the song down to the song? */
  cutLong(projectId) {
    const project = this.projects.get ? this.projects.get(projectId) : null;
    const inst = project && project.flow ? project.flow.find((i) => i.step === 'make') : null;
    return Boolean(inst && inst.config && inst.config.cutLong);
  }

  async scanProject(project) {
    const dir = this.projects.dir(project);
    if (!fs.existsSync(dir)) return;
    const db = this.db;
    const seen = new Set();
    // One read of what is known, instead of one query per file.
    const known = new Map(db.q('SELECT id, source, file_size, file_mtime, stage, vocals, code FROM reels WHERE project_id=?').all(project.id).map((r) => [r.id, r]));
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('.') || !VIDEO_EXT.test(name)) continue;
      const file = path.join(dir, name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size < 10 * 1024) continue;
      const source = this.projects.rel(project, name); // stored relative to the downloads folder
      const id = safeId(source);
      seen.add(id);
      const row = known.get(id);
      const mtime = Math.round(stat.mtimeMs);
      // A file nobody found on Instagram is an item of its own, named after its id.
      const found = this.codeOf(project.id, name);
      const code = found || `f_${id}`;
      if (!row) {
        // A new reel starts muted (the song replaces its sound) and waits to be picked. Its
        // length and size are read now, so it can be listed before anything is made from it.
        const info = await media.probe(file).catch(() => null);
        db.q("INSERT INTO reels (id, project_id, source, code, file_size, file_mtime, voice_mode, duration, width, height, added_at, updated_at) VALUES (?,?,?,?,?,?,'mute',?,?,?,?,?)").run(
          id, project.id, source, code, stat.size, mtime, info ? media.reelLength(info) : null, info ? info.width : null, info ? info.height : null, now(), now(),
        );
        if (!found) this.hooks.arrived(project.id, code);
        this.changed();
      } else if (row.file_size !== stat.size || row.file_mtime !== mtime || row.source !== source || row.stage === 'missing') {
        // The file was replaced: everything made from it is out of date.
        if (row.vocals) fs.rmSync(path.join(this.dataDir, row.vocals), { force: true });
        const info = await media.probe(file).catch(() => null);
        db.q("UPDATE reels SET source=?, code=COALESCE(?, code), file_size=?, file_mtime=?, rev=rev+1, stage='new', vocals=NULL, duration=?, width=?, height=?, attempts=0, error=NULL, updated_at=? WHERE id=?").run(
          source, code, stat.size, mtime, info ? media.reelLength(info) : null, info ? info.width : null, info ? info.height : null, now(), id,
        );
        this.changed();
      } else if (!row.code) {
        db.q('UPDATE reels SET code=? WHERE id=?').run(code, id);
        if (!found) this.hooks.arrived(project.id, code);
        this.changed();
      }
    }
    // Reels whose file is gone: keep finished videos, drop what was still waiting.
    for (const row of known.values()) {
      if (row.stage === 'missing' || seen.has(row.id)) continue;
      tx(db, () => {
        db.q("UPDATE reels SET stage='missing', error='the video file is gone from downloads/', updated_at=? WHERE id=?").run(now(), row.id);
        // The waiting posts of these renders go with them; one going out right now keeps its render (it is not dropped).
        const gone = "SELECT id FROM renders WHERE reel_id=? AND status IN ('pending','skipped','failed') AND id NOT IN (SELECT render_id FROM posts WHERE status='posting' AND render_id IS NOT NULL)";
        const where = `render_id IN (${gone})`;
        keepOneHistory(db, where, [row.id]);
        dropNotHistory(db, where, [row.id]);
        db.q(`DELETE FROM renders WHERE id IN (${gone})`).run(row.id);
      });
      this.changed();
    }
  }

  /* ---------- 2. separate ---------- */

  async separateNext() {
    const db = this.db;
    const reel = db.q("SELECT * FROM reels WHERE stage='new' AND queued=1 AND attempts<? ORDER BY added_at LIMIT 1").get(MAX_ATTEMPTS);
    if (!reel) return false;
    const controller = new AbortController();
    this.current = { kind: 'reel', id: reel.id, controller, startedAt: now(), text: 'reading' };
    db.q("UPDATE reels SET stage='separating', attempts=attempts+1, error=NULL, updated_at=? WHERE id=?").run(now(), reel.id);
    this.changed();
    const source = inside(this.downloadDir, reel.source);
    const opts = { signal: controller.signal };
    try {
      const info = await media.probe(source, opts);
      const duration = media.reelLength(info);
      if (!info.hasVideo || !(duration > 0)) throw new Error('this file has no readable video');
      let vocalsRel = null;
      let activity = null;
      if (info.hasAudio) {
        this.progress('separating voice from music');
        vocalsRel = path.join('stems', reel.id, 'vocals.wav');
        const vocals = path.join(this.dataDir, vocalsRel);
        await media.separateVoice(source, vocals, path.join(this.dirs.work, `sep-${reel.id}`), { signal: controller.signal, log: (t) => this.progress(t) });
        activity = await media.voiceActivity(vocals, duration, opts);
      }
      const current = db.q('SELECT rev FROM reels WHERE id=?').get(reel.id);
      if (!current || current.rev !== reel.rev) return true; // replaced while we worked
      db.q("UPDATE reels SET stage='ready', duration=?, width=?, height=?, has_audio=?, vocals=?, voice_activity=?, error=NULL, updated_at=? WHERE id=?").run(
        duration, info.width, info.height, info.hasAudio ? 1 : 0, vocalsRel, activity, now(), reel.id,
      );
    } catch (err) {
      if (err instanceof media.Cancelled) {
        if (!this.closed) db.q("UPDATE reels SET stage='new', attempts=MAX(0, attempts-1) WHERE id=? AND stage='separating'").run(reel.id);
      } else {
        db.q("UPDATE reels SET stage=CASE WHEN attempts>=? THEN 'failed' ELSE 'new' END, error=?, updated_at=? WHERE id=?").run(MAX_ATTEMPTS, err.message, now(), reel.id);
        if (/not installed/.test(err.message)) db.q("UPDATE reels SET stage='failed' WHERE id=?").run(reel.id);
      }
    } finally {
      this.current = null;
      this.changed();
    }
    return true;
  }

  /* ---------- 3. plan ---------- */

  plan() {
    const db = this.db;
    const reels = db.q("SELECT * FROM reels WHERE stage='ready' AND queued=1").all();
    const songsBy = new Map();
    for (const song of db.q('SELECT * FROM songs').all()) songsBy.set(song.project_id, [...(songsBy.get(song.project_id) || []), song]);
    if (!reels.length) return;
    const existing = new Map(db.q('SELECT id, reel_id, song_id, reel_rev, song_rev, status FROM renders').all().map((r) => [`${r.reel_id}|${r.song_id}`, r]));
    let changed = false;
    tx(db, () => {
      for (const reel of reels) {
        const songs = songsBy.get(reel.project_id) || [];
        for (const song of songs) {
          const row = existing.get(`${reel.id}|${song.id}`);
          const part = songPart(song);
          const p = media.planTiming(reel.duration, part.duration, part.startOffset, { cutLong: this.cutLong(reel.project_id) });
          // Nothing to do, unless a reel that was too long now fits (the project's setting changed).
          if (row && row.reel_rev === reel.rev && row.song_rev === song.rev && !(row.status === 'skipped' && p.status !== 'skipped')) continue;
          const mode = p.mode || null;
          const outDuration = p.duration || null;
          const reason = p.reason || null;
          if (row) {
            // Out of date: plan again. The old video stays until the new one replaces it.
            db.q('UPDATE renders SET status=?, mode=?, out_duration=?, reason=?, error=NULL, attempts=0, reel_rev=?, song_rev=?, started_at=NULL, finished_at=NULL WHERE id=?').run(
              p.status, mode, outDuration, reason, reel.rev, song.rev, row.id,
            );
          } else {
            db.q('INSERT INTO renders (reel_id, song_id, status, mode, out_duration, reason, seed, reel_rev, song_rev, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
              reel.id, song.id, p.status, mode, outDuration, reason, seed(), reel.rev, song.rev, now(),
            );
          }
          changed = true;
        }
        // The request is used up: a song added or changed later makes nothing for this reel. A project with no song keeps the pick.
        if (songs.length) db.q('UPDATE reels SET queued=0 WHERE id=?').run(reel.id);
      }
    });
    if (changed) this.changed();
  }

  /* ---------- 4. render ---------- */

  async renderNext() {
    const db = this.db;
    // A pending render is made with the reel and song as they are now: its revisions are taken at the start.
    const job = db
      .q(
        "UPDATE renders SET status='rendering', started_at=?, attempts=attempts+1, error=NULL, reel_rev=(SELECT rev FROM reels WHERE id=renders.reel_id), song_rev=(SELECT rev FROM songs WHERE id=renders.song_id) WHERE id=(SELECT id FROM renders WHERE status='pending' AND attempts<? ORDER BY id LIMIT 1) RETURNING *",
      )
      .get(now(), MAX_ATTEMPTS);
    if (!job) return false;
    const reel = db.q('SELECT * FROM reels WHERE id=?').get(job.reel_id);
    const song = db.q('SELECT * FROM songs WHERE id=?').get(job.song_id);
    const controller = new AbortController();
    this.current = { kind: 'render', id: job.id, songId: job.song_id, reelId: job.reel_id, controller, startedAt: now(), text: 'starting' };
    this.changed();
    const rel = `${reel.id}/${reel.id}__${slug(song.name)}-s${song.id}r${song.rev}v${reel.rev}.mp4`;
    try {
      const part = songPart(song);
      const plan = media.planTiming(reel.duration, part.duration, part.startOffset, { cutLong: this.cutLong(reel.project_id) });
      if (plan.status !== 'pending') throw new Error(plan.reason);
      const photos = db.q('SELECT file FROM photos WHERE project_id=? ORDER BY id').all(reel.project_id).map((p) => inside(this.dataDir, p.file));
      const useVoice = reel.has_audio && reel.vocals && reel.voice_mode === 'keep';
      await media.renderJob(
        {
          work: path.join(this.dirs.work, `render-${job.id}`),
          plan,
          seed: job.seed,
          source: inside(this.downloadDir, reel.source),
          reelDuration: reel.duration,
          width: reel.width,
          height: reel.height,
          photos,
          lyrics: song.lyrics,
          startOffset: part.startOffset,
          lyricStart: part.lyricStart,
          volume: song.volume,
          song: inside(this.dataDir, part.file),
          vocals: useVoice ? inside(this.dataDir, reel.vocals) : null,
          out: inside(this.outputDir, rel),
        },
        { signal: controller.signal, progress: (t) => this.progress(t) },
      );
      // Save only if neither side changed while it rendered.
      const fresh = db.q('SELECT r.reel_rev, r.song_rev, r.output, re.rev AS reel_now, s.rev AS song_now FROM renders r JOIN reels re ON re.id=r.reel_id JOIN songs s ON s.id=r.song_id WHERE r.id=?').get(job.id);
      if (!fresh || fresh.reel_rev !== job.reel_rev || fresh.song_rev !== job.song_rev || fresh.reel_now !== reel.rev || fresh.song_now !== song.rev) {
        fs.rmSync(inside(this.outputDir, rel), { force: true });
        this.settleChanged(job.id, job.reel_id);
        return true;
      }
      db.q("UPDATE renders SET status='done', mode=?, out_duration=?, output=?, finished_at=?, error=NULL WHERE id=?").run(plan.mode, plan.duration, rel, now(), job.id);
      if (reel.code) this.hooks.rendered(reel.project_id, reel.code);
      if (fresh.output && fresh.output !== rel) fs.rmSync(inside(this.outputDir, fresh.output), { force: true });
      if (fresh.output) this.dropVariants(job.id); // the video was made again: edited videos of the old one are stale
    } catch (err) {
      fs.rmSync(inside(this.outputDir, rel), { force: true });
      if (err instanceof media.Cancelled) {
        if (!this.closed) this.settleChanged(job.id, job.reel_id);
      } else {
        console.error(`render ${job.id} failed:`, err.message);
        db.q("UPDATE renders SET status='failed', error=?, finished_at=? WHERE id=?").run(err.message, now(), job.id);
      }
    } finally {
      this.current = null;
      this.changed();
    }
    return true;
  }

  /**
   * A render that was stopped or discarded because its song or reel changed while it was being made. It keeps the video it
   * had (out of date, flagged stale); without one it waits again only while the reel is still picked, else it fails with the reason.
   */
  settleChanged(renderId, reelId) {
    const db = this.db;
    const row = db.q('SELECT output FROM renders WHERE id=?').get(renderId);
    if (!row) return;
    if (row.output) db.q("UPDATE renders SET status='done', error=NULL WHERE id=? AND status='rendering'").run(renderId);
    else if (db.q('SELECT queued FROM reels WHERE id=?').get(reelId)?.queued) db.q("UPDATE renders SET status='pending', attempts=MAX(0, attempts-1) WHERE id=? AND status='rendering'").run(renderId);
    else db.q("UPDATE renders SET status='failed', error=?, finished_at=? WHERE id=? AND status='rendering'").run(CHANGED_WHILE_MAKING, now(), renderId);
  }

  /** Throws away the edited videos of one made video: their rows (and any scheduled posts of them), then their files. */
  dropVariants(renderId) {
    const rows = this.db.q('SELECT id, file FROM variants WHERE render_id=?').all(renderId);
    const owner = this.db.q('SELECT re.project_id, re.code FROM renders r JOIN reels re ON re.id=r.reel_id WHERE r.id=?').get(renderId);
    try {
      tx(this.db, () => {
        for (const v of rows) {
          dropWaitingPosts(this.db, 'variant_id=?', [v.id]);
          this.db.q('DELETE FROM variants WHERE id=?').run(v.id);
        }
      });
    } catch (err) {
      // A post of one of these is going out right now: nothing is removed; the edited videos stay until the next making.
      if (!(err instanceof UserError)) throw err;
      return;
    }
    for (const v of rows) fs.rmSync(inside(this.outputDir, v.file), { force: true });
    // Their quote and approve steps no longer hold: the next Edit quotes the new video.
    if (rows.length && owner && owner.code) this.hooks.unmade(owner.project_id, [owner.code], ['quote', 'approve']);
  }

  /** Stops the running job if it belongs to this song or reel. */
  cancelFor({ songId, reelId }) {
    const c = this.current;
    if (!c) return;
    if ((songId != null && c.songId === songId) || (reelId != null && (c.reelId === reelId || (c.kind === 'reel' && c.id === reelId)))) c.controller.abort();
  }

  /* ---------- what the UI reads ---------- */

  /** Puts downloaded reels into the pipeline: each then gets a video with every song. */
  queueReels(ids, projectId = 1) {
    if (!this.songCount(projectId)) throw new UserError('Add a song first.');
    const db = this.db;
    let count = 0;
    tx(db, () => {
      for (const id of new Set(ids)) count += db.q('UPDATE reels SET queued=1 WHERE id=? AND queued=0').run(String(id)).changes;
    });
    if (count) {
      this.changed();
      this.wake();
    }
    return count;
  }

  /**
   * Puts the reels with these shortcodes into the pipeline, once their files have been seen.
   * Returns { queued: how many are now in it, missing: the shortcodes with no file here }.
   */
  async queueCodes(codes, projectId = 1) {
    await this.ingest();
    const db = this.db;
    const wanted = [...new Set(codes)];
    const missing = [];
    let queued = 0;
    tx(db, () => {
      for (const code of wanted) {
        const row = db.q("SELECT id, queued FROM reels WHERE project_id=? AND code=? AND stage!='missing'").get(projectId, code);
        if (!row) missing.push(code);
        else {
          queued += 1;
          if (!row.queued) db.q('UPDATE reels SET queued=1 WHERE id=?').run(row.id);
        }
      }
    });
    if (queued) {
      this.changed();
      this.wake();
    }
    return { queued, missing };
  }

  /** The file of a reel of a project, found by its shortcode (null when it is not here). */
  async fileOf(projectId, code) {
    await this.ingest();
    const row = this.db.q("SELECT source FROM reels WHERE project_id=? AND code=? AND stage!='missing'").get(projectId, code);
    return row ? inside(this.downloadDir, row.source) : null;
  }

  /** How many songs there are: a reel cannot be made without one. */
  songCount(projectId = 1) {
    return this.db.q('SELECT COUNT(*) AS n FROM songs WHERE project_id=?').get(projectId).n;
  }

  state(projectId = 1) {
    const db = this.db;
    // A reel with videos planned counts as picked too: its request is used up once planned, but it stays on the board.
    const reels = db.q('SELECT id, code, source, duration, width, height, has_audio, voice_activity, voice_mode, (queued OR EXISTS (SELECT 1 FROM renders WHERE reel_id=reels.id)) AS queued, stage, attempts, error, added_at FROM reels WHERE project_id=? ORDER BY added_at DESC').all(projectId);
    const songs = db.q('SELECT id, name, file, duration, start_offset, end_offset, slice_file, volume, lyrics, rev, created_at FROM songs WHERE project_id=? ORDER BY id').all(projectId);
    const photos = db.q('SELECT id, file, width, height FROM photos WHERE project_id=? ORDER BY id DESC').all(projectId);
    const renders = db
      .q(
        `SELECT r.id, r.reel_id, r.song_id, s.name AS song_name, r.status, r.mode, r.out_duration, r.reason, r.output, r.error, r.finished_at,
                (r.reel_rev != re.rev OR r.song_rev != s.rev) AS stale
         FROM renders r JOIN reels re ON re.id=r.reel_id JOIN songs s ON s.id=r.song_id
         WHERE re.project_id=?
         ORDER BY COALESCE(r.finished_at, 0) DESC, r.id DESC`,
      )
      .all(projectId);
    const counts = {};
    for (const r of renders) counts[r.status] = (counts[r.status] || 0) + 1;
    // For a reel that was not picked yet: does a song fit it?
    for (const reel of reels) {
      if (reel.queued || reel.duration == null) continue;
      const plans = songs.map((song) => {
        const part = songPart(song);
        return media.planTiming(reel.duration, part.duration, part.startOffset, { cutLong: this.cutLong(projectId) });
      });
      reel.fits = plans.some((p) => p.status !== 'skipped');
      reel.fitReason = songs.length && !reel.fits ? plans[0].reason : null;
    }
    return { reels, songs, photos, renders, counts, current: this.currentInfo(), sungThreshold: media.SUNG_ACTIVITY };
  }

  /* ---------- changes from the UI ---------- */

  async addSong(tmpFile, { name, ext, startOffset = 0, volume = 1, projectId = 1 }) {
    if (!SONG_EXT.has(ext)) throw new UserError(`Songs must be ${[...SONG_EXT].join(', ')}`);
    const info = await media.probe(tmpFile).catch(() => null);
    const duration = info && info.hasAudio ? media.songLength(info) : null;
    if (!duration) throw new UserError('That file has no audio that could be read.');
    const rel = path.join('songs', `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    fs.renameSync(tmpFile, path.join(this.dataDir, rel));
    const start = clampNum(startOffset, 0, Math.max(0, duration - 1), 0);
    const vol = clampNum(volume, 0.05, 4, 1);
    const id = this.db
      .q('INSERT INTO songs (project_id, name, file, duration, start_offset, volume, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?) RETURNING id')
      .get(projectId, String(name || 'Song').slice(0, 80), rel, duration, start, vol, now(), now()).id;
    this.changed();
    this.wake();
    return { id };
  }

  /** Runs one save or removal of a song after the one before it, so two saves of the same song never interleave. */
  inSongQueue(id, fn) {
    const prev = this.songQueue.get(id) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(
      () => {},
      () => {},
    ).then(() => {
      if (this.songQueue.get(id) === tail) this.songQueue.delete(id);
    });
    this.songQueue.set(id, tail);
    return run;
  }

  /**
   * Saves a song's name, Start and End, volume and lyrics. A change of Start or End cuts the part once into its slice
   * file (before anything is saved, so a failed cut changes nothing). Nothing is made again here: the videos already
   * made keep the old version. A render of this song that is running stops only when its song file changed.
   */
  updateSong(id, patch) {
    return this.inSongQueue(id, () => this.saveSong(id, patch));
  }

  async saveSong(id, patch) {
    const song = this.db.q('SELECT * FROM songs WHERE id=?').get(id);
    if (!song) throw new UserError('No such song.');
    // An empty End means "to the end of the song": no slice, as before. With an End, Start is checked, not clamped.
    const endNext = patch.end_offset === undefined ? song.end_offset : blank(patch.end_offset) ? null : Number(patch.end_offset);
    const startNext =
      patch.start_offset == null ? song.start_offset : endNext == null ? clampNum(patch.start_offset, 0, Math.max(0, song.duration - 1), song.start_offset) : Number(patch.start_offset);
    const next = {
      name: patch.name != null ? String(patch.name).slice(0, 80) || song.name : song.name,
      start_offset: startNext,
      end_offset: endNext,
      volume: patch.volume != null ? clampNum(patch.volume, 0.05, 4, song.volume) : song.volume,
      lyrics: patch.lyrics != null ? String(patch.lyrics).slice(0, 20000) : song.lyrics,
    };
    const partChanged = next.start_offset !== song.start_offset || next.end_offset !== song.end_offset;
    // A new name alone changes no video.
    const affectsVideo = partChanged || next.volume !== song.volume || next.lyrics !== song.lyrics;
    if (partChanged && next.end_offset != null) checkPart(next.start_offset, next.end_offset, song.duration);
    const slice = partChanged ? (next.end_offset == null ? null : await this.cutSlice(song, next.start_offset, next.end_offset)) : song.slice_file;
    this.db
      .q(`UPDATE songs SET name=?, start_offset=?, end_offset=?, slice_file=?, volume=?, lyrics=?, rev=rev+${affectsVideo ? 1 : 0}, updated_at=? WHERE id=?`)
      .run(next.name, next.start_offset, next.end_offset, slice, next.volume, next.lyrics, now(), id);
    // A running render keeps going: it checks the song's revision before it saves, and discards its video if it changed.
    if (song.slice_file && song.slice_file !== slice) fs.rmSync(inside(this.dataDir, song.slice_file), { force: true });
    this.changed();
  }

  /**
   * Writes the slice of a song for [start, end] to songs/<id>-slice.<ext>, through a temporary name so a
   * half-written cut is never picked up. Returns the slice's path, relative to the data folder.
   */
  async cutSlice(song, start, end) {
    const rel = path.join('songs', `${song.id}-slice${media.sliceExt(path.extname(song.file))}`);
    const tmp = inside(this.dataDir, path.join('songs', `${song.id}-slice.part${media.sliceExt(path.extname(song.file))}`));
    try {
      await media.cutSong(inside(this.dataDir, song.file), tmp, { start, end });
      fs.renameSync(tmp, inside(this.dataDir, rel));
    } catch (err) {
      if (err instanceof UserError) throw err;
      console.error(`cutting the part of song ${song.id} failed:`, err.message);
      throw new UserError('The part could not be cut from this song file. Check that the song plays and that Start and End are inside it.');
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return rel;
  }

  deleteSong(id) {
    const song = this.db.q('SELECT * FROM songs WHERE id=?').get(id);
    if (!song) return;
    // A save of this song (a cut in progress) would write its slice after the removal: refused until it is done.
    if (this.songQueue.has(id)) throw new UserError('This song is being saved. Try again in a moment.');
    // Refused before anything is cancelled: a post going out right now keeps the song and its running render.
    const where = 'render_id IN (SELECT id FROM renders WHERE song_id=?)';
    refuseIfPosting(this.db, where, [id]);
    this.cancelFor({ songId: id });
    const outputs = this.db.q('SELECT output FROM renders WHERE song_id=? AND output IS NOT NULL').all(id);
    const edited = this.db.q('SELECT v.file FROM variants v JOIN renders r ON r.id=v.render_id WHERE r.song_id=?').all(id);
    const madeFrom = this.db.q('SELECT DISTINCT re.code FROM renders r JOIN reels re ON re.id=r.reel_id WHERE r.song_id=? AND r.output IS NOT NULL AND re.code IS NOT NULL').all(id).map((r) => r.code);
    // The song's made videos and their edited videos go with it (cascade). Waiting and failed posts go in the same step;
    // finished posts stay on record, with the file and song name they went out with (migration 15), so the history survives.
    tx(this.db, () => {
      keepOneHistory(this.db, where, [id]);
      dropNotHistory(this.db, where, [id]);
      this.db.q('DELETE FROM songs WHERE id=?').run(id);
      // Reels left with no finished video of any song: their make and edit steps are forgotten (same transaction), so the next Edit makes and edits them again.
      const orphaned = madeFrom.filter((code) => !this.db.q("SELECT 1 FROM renders r JOIN reels re ON re.id=r.reel_id WHERE re.project_id=? AND re.code=? AND r.status='done' AND r.output IS NOT NULL LIMIT 1").get(song.project_id, code));
      try {
        if (orphaned.length) this.hooks.unmade(song.project_id, orphaned, ['make', 'quote', 'approve']);
      } catch (err) {
        console.error('studio: could not forget the steps of a deleted song:', err.message); // the song is still deleted
      }
    });
    for (const o of outputs) fs.rmSync(inside(this.outputDir, o.output), { force: true });
    for (const v of edited) fs.rmSync(inside(this.outputDir, v.file), { force: true });
    fs.rmSync(inside(this.dataDir, song.file), { force: true });
    if (song.slice_file) fs.rmSync(inside(this.dataDir, song.slice_file), { force: true });
    this.changed();
  }

  async addPhoto(tmpFile, { ext, projectId = 1 }) {
    if (!PHOTO_EXT.has(ext)) throw new UserError(`Photos must be ${[...PHOTO_EXT].join(', ')}`);
    const info = await media.probe(tmpFile).catch(() => null);
    if (!info || !info.hasVideo || !info.width) throw new UserError('That file is not a readable image.');
    const rel = path.join('photos', `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    fs.renameSync(tmpFile, path.join(this.dataDir, rel));
    const id = this.db.q('INSERT INTO photos (project_id, file, width, height, created_at) VALUES (?,?,?,?,?) RETURNING id').get(projectId, rel, info.width, info.height, now()).id;
    this.changed();
    return { id };
  }

  deletePhoto(id) {
    const photo = this.db.q('SELECT * FROM photos WHERE id=?').get(id);
    if (!photo) return;
    this.db.q('DELETE FROM photos WHERE id=?').run(id);
    fs.rmSync(inside(this.dataDir, photo.file), { force: true });
    this.changed();
  }

  setVoiceMode(reelId, mode) {
    if (mode !== 'keep' && mode !== 'mute') throw new UserError('Voice must be keep or mute.');
    const r = this.db.q('UPDATE reels SET voice_mode=?, rev=rev+1, updated_at=? WHERE id=? AND voice_mode!=?').run(mode, now(), reelId, mode);
    if (r.changes) {
      this.cancelFor({ reelId });
      this.changed();
      this.wake();
    }
  }

  retryReel(reelId) {
    this.db.q("UPDATE reels SET stage='new', attempts=0, error=NULL WHERE id=? AND stage='failed'").run(reelId);
    this.changed();
    this.wake();
  }

  retryRender(id) {
    this.db.q("UPDATE renders SET status='pending', attempts=0, error=NULL WHERE id=? AND status IN ('failed','done')").run(id);
    this.changed();
    this.wake();
  }

  /** Makes every video of this song again, with new random photos. */
  rerenderSong(songId) {
    this.db.q("UPDATE renders SET status='pending', attempts=0, error=NULL, seed=1+abs(random()%2147483646) WHERE song_id=? AND status IN ('done','failed')").run(songId);
    this.changed();
    this.wake();
  }

  /** For serving files: absolute path of a stored relative path in one of the roots. */
  filePath(kind, rel) {
    if (kind === 'output') return inside(this.outputDir, rel);
    if (kind === 'songs' || kind === 'photos') return inside(this.dirs[kind], rel);
    throw new UserError('Unknown file kind');
  }

  async close() {
    this.closed = true;
    if (this.current) this.current.controller.abort();
    media.killAll();
    this.awake?.kill();
    this.wake();
    clearTimeout(this.changedTimer);
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        /* already closed */
      }
    }
  }
}

class UserError extends Error {}

/**
 * The part of a song a reel is made with. A song with an End has a slice file that starts at 0, so nothing is
 * cut per reel. lyricStart is where the slice starts in the song: lyric times are in the song's own time.
 */
function songPart(song) {
  if (song.slice_file) return { file: song.slice_file, duration: song.end_offset - song.start_offset, startOffset: 0, lyricStart: song.start_offset };
  return { file: song.file, duration: song.duration, startOffset: song.start_offset, lyricStart: song.start_offset };
}

const blank = (v) => v === '' || v == null;
// A part is at least this long: planTiming needs more than 1 s of song. End may sit this far past the length, as typed values are rounded.
const MIN_PART = 1.5;
const END_SLACK = 0.05;

/** Start and End of a part, in seconds: plain messages for what is wrong. */
function checkPart(start, end, length) {
  if (!Number.isFinite(start) || start < 0 || start >= length) throw new UserError(`Start must be inside the song (0 to ${length.toFixed(1)} s).`);
  if (!Number.isFinite(end)) throw new UserError('End must be a number of seconds.');
  if (end > length + END_SLACK) throw new UserError(`End cannot be later than the song's length (${length.toFixed(1)} s).`);
  if (end < start + MIN_PART) throw new UserError(`End must be at least ${MIN_PART} s later than Start.`);
}

function clampNum(value, min, max, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

module.exports = { Studio, UserError, SONG_EXT, PHOTO_EXT, inside, dropWaitingPosts };
