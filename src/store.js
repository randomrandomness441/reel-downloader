'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { mergeReel } = require('./harvest');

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

/** The reel list. Kept in memory, saved to JSON, every change announced on the bus. */
class Store {
  constructor(file, bus) {
    this.file = file;
    this.bus = bus;
    this.reels = new Map();
    this.timer = null;
    this.load();
    this.onExit = () => this.flush();
    process.once('exit', this.onExit);
  }

  /** Saves now and stops saving on exit. Call once nothing will change any more. */
  dispose() {
    process.removeListener('exit', this.onExit);
    this.flush();
  }

  load() {
    let rows = [];
    try {
      rows = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`Could not read ${this.file}: ${err.message}`);
      return;
    }
    if (Array.isArray(rows)) {
      for (const row of rows) if (row && row.code) this.reels.set(row.code, row);
    }
    // A download that was interrupted last time is simply back to "found".
    for (const reel of this.reels.values()) {
      if (reel.status === 'downloading' || reel.status === 'queued') reel.status = 'found';
    }
  }

  list() {
    return [...this.reels.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  }

  get(code) {
    return this.reels.get(code) || null;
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
    this.reels.set(reel.code, reel);
    this.save();
    this.bus.emit({ type: 'reel', reel });
    return true;
  }

  /** Fields the downloader owns. */
  update(code, patch) {
    const reel = this.reels.get(code);
    if (!reel) return null;
    Object.assign(reel, patch, { updatedAt: Date.now() });
    this.save();
    this.bus.emit({ type: 'reel', reel });
    return reel;
  }

  remove(code) {
    if (!this.reels.delete(code)) return false;
    this.save();
    this.bus.emit({ type: 'reel:remove', code });
    return true;
  }

  /** Forget everything that has not been downloaded. Downloaded reels stay listed. */
  clearFound() {
    let n = 0;
    for (const [code, reel] of this.reels) {
      if (reel.status !== 'downloaded' && !this.reels.delete(code)) continue;
      if (reel.status !== 'downloaded') {
        n += 1;
        this.bus.emit({ type: 'reel:remove', code });
      }
    }
    this.save();
    return n;
  }

  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 400);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.list(), null, 1));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.warn(`Could not save ${this.file}: ${err.message}`);
    }
  }
}

module.exports = { Bus, Store };
