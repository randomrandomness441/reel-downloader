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
const { openDb, tx } = require('./db');
const media = require('./media');

const VIDEO_EXT = /\.(mp4|mov|webm|mkv)$/i;
const SONG_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg']);
const PHOTO_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const MAX_ATTEMPTS = 3;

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

class Studio {
  constructor({ dataDir, downloadDir, outputDir, bus }) {
    this.dataDir = path.resolve(dataDir);
    this.downloadDir = path.resolve(downloadDir);
    this.outputDir = path.resolve(outputDir);
    this.bus = bus;
    this.db = openDb(path.join(this.dataDir, 'studio.db'));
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
      db.prepare("UPDATE reels SET stage='new' WHERE stage='separating'").run();
      db.prepare("UPDATE renders SET status='pending' WHERE status='rendering'").run();
      for (const r of db.prepare("SELECT id, vocals FROM reels WHERE stage='ready' AND has_audio=1").all()) {
        if (!r.vocals || !fs.existsSync(path.join(this.dataDir, r.vocals))) db.prepare("UPDATE reels SET stage='new', vocals=NULL WHERE id=?").run(r.id);
      }
      for (const r of db.prepare("SELECT id, output FROM renders WHERE status='done'").all()) {
        if (!r.output || !fs.existsSync(path.join(this.outputDir, r.output))) {
          db.prepare("UPDATE renders SET status='pending', output=NULL, attempts=0 WHERE id=?").run(r.id);
        }
      }
    });
    fs.rmSync(this.dirs.work, { recursive: true, force: true });
    fs.mkdirSync(this.dirs.work, { recursive: true });
    // Half-written outputs and files no row points at.
    const known = new Set(db.prepare('SELECT output FROM renders WHERE output IS NOT NULL').all().map((r) => r.output));
    for (const reelDir of fs.existsSync(this.outputDir) ? fs.readdirSync(this.outputDir) : []) {
      const dir = path.join(this.outputDir, reelDir);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const name of fs.readdirSync(dir)) {
        const rel = `${reelDir}/${name}`;
        if (name.includes('.part.') || (name.endsWith('.mp4') && !known.has(rel))) fs.rmSync(path.join(dir, name), { force: true });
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
        console.error('studio:', err);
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

  async ingest() {
    if (!fs.existsSync(this.downloadDir)) return;
    const db = this.db;
    const seen = new Set();
    for (const name of fs.readdirSync(this.downloadDir)) {
      if (name.startsWith('.') || !VIDEO_EXT.test(name)) continue;
      const file = path.join(this.downloadDir, name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size < 10 * 1024) continue;
      const id = safeId(name);
      seen.add(id);
      const row = db.prepare('SELECT * FROM reels WHERE id=?').get(id);
      const mtime = Math.round(stat.mtimeMs);
      if (!row) {
        // A new reel starts muted (the song replaces its sound) and waits to be picked. Its
        // length and size are read now, so it can be listed before anything is made from it.
        const info = await media.probe(file).catch(() => null);
        db.prepare("INSERT INTO reels (id, source, file_size, file_mtime, voice_mode, duration, width, height, added_at, updated_at) VALUES (?,?,?,?,'mute',?,?,?,?,?)").run(
          id, name, stat.size, mtime, info ? media.reelLength(info) : null, info ? info.width : null, info ? info.height : null, now(), now(),
        );
        this.changed();
      } else if (row.file_size !== stat.size || row.file_mtime !== mtime || row.source !== name || row.stage === 'missing') {
        // The file was replaced: everything made from it is out of date.
        if (row.vocals) fs.rmSync(path.join(this.dataDir, row.vocals), { force: true });
        const info = await media.probe(file).catch(() => null);
        db.prepare("UPDATE reels SET source=?, file_size=?, file_mtime=?, rev=rev+1, stage='new', vocals=NULL, duration=?, width=?, height=?, attempts=0, error=NULL, updated_at=? WHERE id=?").run(
          name, stat.size, mtime, info ? media.reelLength(info) : null, info ? info.width : null, info ? info.height : null, now(), id,
        );
        this.changed();
      }
    }
    // Reels whose file is gone: keep finished videos, drop what was still waiting.
    for (const row of db.prepare("SELECT id FROM reels WHERE stage!='missing'").all()) {
      if (seen.has(row.id)) continue;
      tx(db, () => {
        db.prepare("UPDATE reels SET stage='missing', error='the video file is gone from downloads/', updated_at=? WHERE id=?").run(now(), row.id);
        db.prepare("DELETE FROM renders WHERE reel_id=? AND status IN ('pending','skipped','failed')").run(row.id);
      });
      this.changed();
    }
  }

  /* ---------- 2. separate ---------- */

  async separateNext() {
    const db = this.db;
    const reel = db.prepare("SELECT * FROM reels WHERE stage='new' AND queued=1 AND attempts<? ORDER BY added_at LIMIT 1").get(MAX_ATTEMPTS);
    if (!reel) return false;
    const controller = new AbortController();
    this.current = { kind: 'reel', id: reel.id, controller, startedAt: now(), text: 'reading' };
    db.prepare("UPDATE reels SET stage='separating', attempts=attempts+1, error=NULL, updated_at=? WHERE id=?").run(now(), reel.id);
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
      const current = db.prepare('SELECT rev FROM reels WHERE id=?').get(reel.id);
      if (!current || current.rev !== reel.rev) return true; // replaced while we worked
      db.prepare("UPDATE reels SET stage='ready', duration=?, width=?, height=?, has_audio=?, vocals=?, voice_activity=?, error=NULL, updated_at=? WHERE id=?").run(
        duration, info.width, info.height, info.hasAudio ? 1 : 0, vocalsRel, activity, now(), reel.id,
      );
    } catch (err) {
      if (err instanceof media.Cancelled) {
        if (!this.closed) db.prepare("UPDATE reels SET stage='new', attempts=MAX(0, attempts-1) WHERE id=? AND stage='separating'").run(reel.id);
      } else {
        db.prepare("UPDATE reels SET stage=CASE WHEN attempts>=? THEN 'failed' ELSE 'new' END, error=?, updated_at=? WHERE id=?").run(MAX_ATTEMPTS, err.message, now(), reel.id);
        if (/not installed/.test(err.message)) db.prepare("UPDATE reels SET stage='failed' WHERE id=?").run(reel.id);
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
    const reels = db.prepare("SELECT * FROM reels WHERE stage='ready' AND queued=1").all();
    const songs = db.prepare('SELECT * FROM songs').all();
    if (!reels.length || !songs.length) return;
    const existing = new Map(db.prepare('SELECT id, reel_id, song_id, reel_rev, song_rev FROM renders').all().map((r) => [`${r.reel_id}|${r.song_id}`, r]));
    let changed = false;
    tx(db, () => {
      for (const reel of reels) {
        for (const song of songs) {
          const row = existing.get(`${reel.id}|${song.id}`);
          if (row && row.reel_rev === reel.rev && row.song_rev === song.rev) continue;
          const p = media.planTiming(reel.duration, song.duration, song.start_offset);
          const mode = p.mode || null;
          const outDuration = p.duration || null;
          const reason = p.reason || null;
          if (row) {
            // Out of date: plan again. The old video stays until the new one replaces it.
            db.prepare('UPDATE renders SET status=?, mode=?, out_duration=?, reason=?, error=NULL, attempts=0, reel_rev=?, song_rev=?, started_at=NULL, finished_at=NULL WHERE id=?').run(
              p.status, mode, outDuration, reason, reel.rev, song.rev, row.id,
            );
          } else {
            db.prepare('INSERT INTO renders (reel_id, song_id, status, mode, out_duration, reason, seed, reel_rev, song_rev, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
              reel.id, song.id, p.status, mode, outDuration, reason, seed(), reel.rev, song.rev, now(),
            );
          }
          changed = true;
        }
      }
    });
    if (changed) this.changed();
  }

  /* ---------- 4. render ---------- */

  async renderNext() {
    const db = this.db;
    const job = db
      .prepare(
        "UPDATE renders SET status='rendering', started_at=?, attempts=attempts+1, error=NULL WHERE id=(SELECT id FROM renders WHERE status='pending' AND attempts<? ORDER BY id LIMIT 1) RETURNING *",
      )
      .get(now(), MAX_ATTEMPTS);
    if (!job) return false;
    const reel = db.prepare('SELECT * FROM reels WHERE id=?').get(job.reel_id);
    const song = db.prepare('SELECT * FROM songs WHERE id=?').get(job.song_id);
    const controller = new AbortController();
    this.current = { kind: 'render', id: job.id, songId: job.song_id, reelId: job.reel_id, controller, startedAt: now(), text: 'starting' };
    this.changed();
    const rel = `${reel.id}/${reel.id}__${slug(song.name)}-s${song.id}r${song.rev}v${reel.rev}.mp4`;
    try {
      const plan = media.planTiming(reel.duration, song.duration, song.start_offset);
      if (plan.status !== 'pending') throw new Error(plan.reason);
      const photos = db.prepare('SELECT file FROM photos ORDER BY id').all().map((p) => inside(this.dataDir, p.file));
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
          startOffset: song.start_offset,
          volume: song.volume,
          song: inside(this.dataDir, song.file),
          vocals: useVoice ? inside(this.dataDir, reel.vocals) : null,
          out: inside(this.outputDir, rel),
        },
        { signal: controller.signal, progress: (t) => this.progress(t) },
      );
      // Save only if neither side changed while it rendered.
      const fresh = db.prepare('SELECT r.reel_rev, r.song_rev, r.output, re.rev AS reel_now, s.rev AS song_now FROM renders r JOIN reels re ON re.id=r.reel_id JOIN songs s ON s.id=r.song_id WHERE r.id=?').get(job.id);
      if (!fresh || fresh.reel_rev !== job.reel_rev || fresh.song_rev !== job.song_rev || fresh.reel_now !== reel.rev || fresh.song_now !== song.rev) {
        fs.rmSync(inside(this.outputDir, rel), { force: true });
        return true;
      }
      db.prepare("UPDATE renders SET status='done', mode=?, out_duration=?, output=?, finished_at=?, error=NULL WHERE id=?").run(plan.mode, plan.duration, rel, now(), job.id);
      if (fresh.output && fresh.output !== rel) fs.rmSync(inside(this.outputDir, fresh.output), { force: true });
    } catch (err) {
      fs.rmSync(inside(this.outputDir, rel), { force: true });
      if (err instanceof media.Cancelled) {
        if (!this.closed) db.prepare("UPDATE renders SET status='pending', attempts=MAX(0, attempts-1) WHERE id=? AND status='rendering'").run(job.id);
      } else {
        console.error(`render ${job.id} failed:`, err.message);
        db.prepare("UPDATE renders SET status='failed', error=?, finished_at=? WHERE id=?").run(err.message, now(), job.id);
      }
    } finally {
      this.current = null;
      this.changed();
    }
    return true;
  }

  /** Stops the running job if it belongs to this song or reel. */
  cancelFor({ songId, reelId }) {
    const c = this.current;
    if (!c) return;
    if ((songId != null && c.songId === songId) || (reelId != null && (c.reelId === reelId || (c.kind === 'reel' && c.id === reelId)))) c.controller.abort();
  }

  /* ---------- what the UI reads ---------- */

  /** Puts downloaded reels into the pipeline: each then gets a video with every song. */
  queueReels(ids) {
    const db = this.db;
    let count = 0;
    tx(db, () => {
      for (const id of new Set(ids)) count += db.prepare('UPDATE reels SET queued=1 WHERE id=? AND queued=0').run(String(id)).changes;
    });
    if (count) {
      this.changed();
      this.wake();
    }
    return count;
  }

  state() {
    const db = this.db;
    const reels = db.prepare('SELECT id, source, duration, width, height, has_audio, voice_activity, voice_mode, queued, stage, attempts, error, added_at FROM reels ORDER BY added_at DESC').all();
    const songs = db.prepare('SELECT id, name, file, duration, start_offset, volume, lyrics, rev, created_at FROM songs ORDER BY id').all();
    const photos = db.prepare('SELECT id, file, width, height FROM photos ORDER BY id DESC').all();
    const renders = db
      .prepare(
        `SELECT r.id, r.reel_id, r.song_id, s.name AS song_name, r.status, r.mode, r.out_duration, r.reason, r.output, r.error, r.finished_at,
                (r.reel_rev != re.rev OR r.song_rev != s.rev) AS stale
         FROM renders r JOIN reels re ON re.id=r.reel_id JOIN songs s ON s.id=r.song_id
         ORDER BY COALESCE(r.finished_at, 0) DESC, r.id DESC`,
      )
      .all();
    const counts = {};
    for (const r of renders) counts[r.status] = (counts[r.status] || 0) + 1;
    // For a reel that was not picked yet: does a song fit it?
    for (const reel of reels) {
      if (reel.queued || reel.duration == null) continue;
      const plans = songs.map((song) => media.planTiming(reel.duration, song.duration, song.start_offset));
      reel.fits = plans.some((p) => p.status !== 'skipped');
      reel.fitReason = songs.length && !reel.fits ? plans[0].reason : null;
    }
    return { reels, songs, photos, renders, counts, current: this.currentInfo(), sungThreshold: media.SUNG_ACTIVITY };
  }

  /* ---------- changes from the UI ---------- */

  async addSong(tmpFile, { name, ext, startOffset = 0, volume = 1 }) {
    if (!SONG_EXT.has(ext)) throw new UserError(`Songs must be ${[...SONG_EXT].join(', ')}`);
    const info = await media.probe(tmpFile).catch(() => null);
    const duration = info && info.hasAudio ? media.songLength(info) : null;
    if (!duration) throw new UserError('That file has no audio that could be read.');
    const rel = path.join('songs', `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    fs.renameSync(tmpFile, path.join(this.dataDir, rel));
    const start = clampNum(startOffset, 0, Math.max(0, duration - 1), 0);
    const vol = clampNum(volume, 0.05, 4, 1);
    const id = this.db
      .prepare('INSERT INTO songs (name, file, duration, start_offset, volume, created_at, updated_at) VALUES (?,?,?,?,?,?,?) RETURNING id')
      .get(String(name || 'Song').slice(0, 80), rel, duration, start, vol, now(), now()).id;
    this.changed();
    this.wake();
    return { id };
  }

  updateSong(id, patch) {
    const song = this.db.prepare('SELECT * FROM songs WHERE id=?').get(id);
    if (!song) throw new UserError('No such song.');
    const next = {
      name: patch.name != null ? String(patch.name).slice(0, 80) || song.name : song.name,
      start_offset: patch.start_offset != null ? clampNum(patch.start_offset, 0, Math.max(0, song.duration - 1), song.start_offset) : song.start_offset,
      volume: patch.volume != null ? clampNum(patch.volume, 0.05, 4, song.volume) : song.volume,
      lyrics: patch.lyrics != null ? String(patch.lyrics).slice(0, 20000) : song.lyrics,
    };
    // A new name alone changes no video.
    const affectsVideo = next.start_offset !== song.start_offset || next.volume !== song.volume || next.lyrics !== song.lyrics;
    this.db.prepare(`UPDATE songs SET name=?, start_offset=?, volume=?, lyrics=?, rev=rev+${affectsVideo ? 1 : 0}, updated_at=? WHERE id=?`).run(next.name, next.start_offset, next.volume, next.lyrics, now(), id);
    if (affectsVideo) this.cancelFor({ songId: id });
    this.changed();
    this.wake();
  }

  deleteSong(id) {
    const song = this.db.prepare('SELECT * FROM songs WHERE id=?').get(id);
    if (!song) return;
    this.cancelFor({ songId: id });
    const outputs = this.db.prepare('SELECT output FROM renders WHERE song_id=? AND output IS NOT NULL').all(id);
    this.db.prepare('DELETE FROM songs WHERE id=?').run(id);
    for (const o of outputs) fs.rmSync(inside(this.outputDir, o.output), { force: true });
    fs.rmSync(inside(this.dataDir, song.file), { force: true });
    this.changed();
  }

  async addPhoto(tmpFile, { ext }) {
    if (!PHOTO_EXT.has(ext)) throw new UserError(`Photos must be ${[...PHOTO_EXT].join(', ')}`);
    const info = await media.probe(tmpFile).catch(() => null);
    if (!info || !info.hasVideo || !info.width) throw new UserError('That file is not a readable image.');
    const rel = path.join('photos', `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    fs.renameSync(tmpFile, path.join(this.dataDir, rel));
    const id = this.db.prepare('INSERT INTO photos (file, width, height, created_at) VALUES (?,?,?,?) RETURNING id').get(rel, info.width, info.height, now()).id;
    this.changed();
    return { id };
  }

  deletePhoto(id) {
    const photo = this.db.prepare('SELECT * FROM photos WHERE id=?').get(id);
    if (!photo) return;
    this.db.prepare('DELETE FROM photos WHERE id=?').run(id);
    fs.rmSync(inside(this.dataDir, photo.file), { force: true });
    this.changed();
  }

  setVoiceMode(reelId, mode) {
    if (mode !== 'keep' && mode !== 'mute') throw new UserError('Voice must be keep or mute.');
    const r = this.db.prepare('UPDATE reels SET voice_mode=?, rev=rev+1, updated_at=? WHERE id=? AND voice_mode!=?').run(mode, now(), reelId, mode);
    if (r.changes) {
      this.cancelFor({ reelId });
      this.changed();
      this.wake();
    }
  }

  retryReel(reelId) {
    this.db.prepare("UPDATE reels SET stage='new', attempts=0, error=NULL WHERE id=? AND stage='failed'").run(reelId);
    this.changed();
    this.wake();
  }

  retryRender(id) {
    this.db.prepare("UPDATE renders SET status='pending', attempts=0, error=NULL WHERE id=? AND status IN ('failed','done')").run(id);
    this.changed();
    this.wake();
  }

  /** Makes every video of this song again, with new random photos. */
  rerenderSong(songId) {
    this.db.prepare("UPDATE renders SET status='pending', attempts=0, error=NULL, seed=1+abs(random()%2147483646) WHERE song_id=? AND status IN ('done','failed')").run(songId);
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
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}

class UserError extends Error {}

function clampNum(value, min, max, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

module.exports = { Studio, UserError, SONG_EXT, PHOTO_EXT };
