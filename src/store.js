'use strict';

const fs = require('node:fs');
const { mergeReel } = require('./harvest');
const { tx } = require('./studio/db');

/** Fans events out to whoever is listening (the server forwards them to the UI). */
class Bus {
  constructor() {
    this.listeners = new Set();
  }
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(event) {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch (err) {
        console.error('event listener failed:', err.message);
      }
    }
  }
}

/** Same text for equal records whatever order their keys are in. */
const stable = (record) =>
  JSON.stringify(Object.keys(record).sort().reduce((out, key) => ((out[key] = record[key]), out), {}));

/**
 * The reels found on Instagram. The records live in memory (every search step reads them) and
 * in the `found` table; only rows that changed are written, in one transaction, a moment after
 * the change. The sorted list, the per-hashtag counts and the file index are kept up to date
 * as records change, so the hot paths of a search never rebuild or re-sort anything.
 */
class Store {
  /** One store per project. `legacyFile`: the old state.json, read once into an empty table and then set aside. */
  constructor(db, bus, { projectId = 1, legacyFile = null } = {}) {
    this.db = db;
    this.bus = bus;
    this.pid = projectId;
    this.reels = new Map();
    this.dirty = new Set(); // codes to write
    this.removed = new Set(); // codes to delete
    this.timer = null;
    this.sorted = null; // cached list(), dropped when the set of reels or an order key changes
    this.tagCounts = new Map(); // hashtag -> how many reels carry it
    this.byFileName = new Map(); // downloaded file name -> code
    this.load(legacyFile);
    this.onExit = () => this.flush();
    process.once('exit', this.onExit);
  }

  /** Saves now and stops saving on exit. Call once nothing will change any more. */
  dispose() {
    process.removeListener('exit', this.onExit);
    this.flush();
  }

  load(legacyFile) {
    const rows = this.db.q('SELECT data FROM found WHERE project_id=?').all(this.pid);
    if (!rows.length && this.pid === 1 && legacyFile && fs.existsSync(legacyFile)) {
      try {
        const old = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
        for (const row of Array.isArray(old) ? old : []) if (row && row.code) this.index(row, true);
        this.flush();
        fs.renameSync(legacyFile, `${legacyFile}.imported`);
      } catch (err) {
        console.warn(`Could not import ${legacyFile}: ${err.message}`);
      }
    }
    for (const { data } of rows) this.index(JSON.parse(data), false);
    // A download that was interrupted last time is simply back to "found".
    for (const reel of this.reels.values()) {
      if (reel.status === 'downloading' || reel.status === 'queued') reel.status = 'found';
    }
  }

  /** Puts a record in the map and in every index. */
  index(reel, mark) {
    const prev = this.reels.get(reel.code);
    if (prev) this.unindex(prev);
    this.reels.set(reel.code, reel);
    for (const tag of reel.hashtags || []) this.tagCounts.set(tag, (this.tagCounts.get(tag) || 0) + 1);
    if (reel.file) this.byFileName.set(reel.file, reel.code);
    this.sorted = null;
    if (mark) this.touch(reel.code);
  }

  unindex(reel) {
    for (const tag of reel.hashtags || []) this.tagCounts.set(tag, (this.tagCounts.get(tag) || 1) - 1);
    if (reel.file && this.byFileName.get(reel.file) === reel.code) this.byFileName.delete(reel.file);
  }

  touch(code) {
    this.removed.delete(code);
    this.dirty.add(code);
    this.save();
  }

  list() {
    return this.sorted || (this.sorted = [...this.reels.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)));
  }

  get(code) {
    return this.reels.get(code) || null;
  }

  /** How many reels carry this hashtag. */
  countTag(tag) {
    return this.tagCounts.get(tag) || 0;
  }

  /** The shortcode of a downloaded file, or null. */
  codeForFile(name) {
    return this.byFileName.get(name) || null;
  }

  /** Add a found reel, or merge new details into the existing record. Returns false if nothing changed. */
  upsert(item, source, hashtag) {
    const prev = this.reels.get(item.code) || null;
    const reel = mergeReel(prev, item, source);
    if (prev) {
      // Keep what the user already knows about it.
      for (const key of ['status', 'file', 'error', 'progress', 'downloadedAt']) {
        if (prev[key] !== undefined) reel[key] = prev[key];
        else delete reel[key];
      }
    }
    reel.url = `https://www.instagram.com/reel/${reel.code}/`;
    reel.hashtags = [...new Set([...(prev && prev.hashtags ? prev.hashtags : []), ...(hashtag ? [hashtag] : [])])];
    reel.addedAt = prev && prev.addedAt ? prev.addedAt : Date.now();
    const same = prev && stable({ ...prev, updatedAt: 0 }) === stable({ ...reel, updatedAt: 0 });
    if (same) return false;
    reel.updatedAt = Date.now();
    this.index(reel, true);
    this.bus.emit({ type: 'reel', reel, project: this.pid });
    return true;
  }

  /** Fields the downloader owns. */
  update(code, patch) {
    const reel = this.reels.get(code);
    if (!reel) return null;
    if (reel.file) this.byFileName.delete(reel.file);
    Object.assign(reel, patch, { updatedAt: Date.now() });
    if (reel.file) this.byFileName.set(reel.file, code);
    this.touch(code);
    this.bus.emit({ type: 'reel', reel, project: this.pid });
    return reel;
  }

  remove(code) {
    const reel = this.reels.get(code);
    if (!reel) return false;
    this.unindex(reel);
    this.reels.delete(code);
    this.sorted = null;
    this.dirty.delete(code);
    this.removed.add(code);
    this.save();
    this.bus.emit({ type: 'reel:remove', code, project: this.pid });
    return true;
  }

  /** Forget everything that has not been downloaded. Downloaded reels stay listed. Returns the codes forgotten. */
  clearFound() {
    const gone = [];
    for (const reel of [...this.reels.values()]) {
      if (reel.status !== 'downloaded' && this.remove(reel.code)) gone.push(reel.code);
    }
    return gone;
  }

  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 400);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty.size && !this.removed.size) return;
    try {
      tx(this.db, () => {
        const put = this.db.q('INSERT INTO found (project_id, code, added_at, data) VALUES (?,?,?,?) ON CONFLICT(project_id, code) DO UPDATE SET data=excluded.data');
        for (const code of this.dirty) {
          const reel = this.reels.get(code);
          if (reel) put.run(this.pid, code, reel.addedAt || 0, JSON.stringify(reel));
        }
        const del = this.db.q('DELETE FROM found WHERE project_id=? AND code=?');
        for (const code of this.removed) del.run(this.pid, code);
      });
      this.dirty.clear();
      this.removed.clear();
    } catch (err) {
      console.warn(`Could not save the reel list: ${err.message}`);
    }
  }
}

module.exports = { Bus, Store };
