'use strict';

/*
 * The studio's tables, in SQLite (node:sqlite, built into Node 22).
 *
 *   reels    one row per downloaded video; stage new → separating → ready.
 *            `queued` is 1 once it was picked in the Studio: nothing is made from it before
 *   songs    the song parts the user uploaded; `rev` goes up on every change
 *   photos   the pool the extension and backgrounds are drawn from
 *   renders  one row per reel × song; remembers the revisions it was made from,
 *            so a change to either side re-queues exactly the affected rows
 *
 * Paths are stored relative to their root folder (downloads, data, output), so the
 * folders can move.
 */

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const MIGRATIONS = [
  `
  CREATE TABLE reels (
    id             TEXT PRIMARY KEY,
    source         TEXT NOT NULL,
    file_size      INTEGER NOT NULL,
    file_mtime     INTEGER NOT NULL,
    rev            INTEGER NOT NULL DEFAULT 1,
    duration       REAL,
    width          INTEGER,
    height         INTEGER,
    has_audio      INTEGER,
    voice_activity REAL,
    voice_mode     TEXT NOT NULL DEFAULT 'keep' CHECK (voice_mode IN ('keep','mute')),
    stage          TEXT NOT NULL DEFAULT 'new' CHECK (stage IN ('new','separating','ready','failed','missing')),
    vocals         TEXT,
    attempts       INTEGER NOT NULL DEFAULT 0,
    error          TEXT,
    added_at       INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
  );
  CREATE INDEX reels_stage ON reels(stage);

  CREATE TABLE songs (
    id           INTEGER PRIMARY KEY,
    name         TEXT NOT NULL,
    file         TEXT NOT NULL UNIQUE,
    duration     REAL NOT NULL CHECK (duration > 0),
    start_offset REAL NOT NULL DEFAULT 0 CHECK (start_offset >= 0),
    volume       REAL NOT NULL DEFAULT 1 CHECK (volume > 0 AND volume <= 4),
    lyrics       TEXT NOT NULL DEFAULT '',
    rev          INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );

  CREATE TABLE photos (
    id         INTEGER PRIMARY KEY,
    file       TEXT NOT NULL UNIQUE,
    width      INTEGER NOT NULL,
    height     INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE renders (
    id           INTEGER PRIMARY KEY,
    reel_id      TEXT NOT NULL REFERENCES reels(id) ON DELETE CASCADE,
    song_id      INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
    status       TEXT NOT NULL CHECK (status IN ('pending','rendering','done','skipped','failed')),
    mode         TEXT CHECK (mode IN ('extend','exact','trim')),
    out_duration REAL,
    reason       TEXT,
    output       TEXT,
    error        TEXT,
    attempts     INTEGER NOT NULL DEFAULT 0,
    seed         INTEGER NOT NULL,
    reel_rev     INTEGER NOT NULL,
    song_rev     INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    started_at   INTEGER,
    finished_at  INTEGER,
    UNIQUE (reel_id, song_id)
  );
  CREATE INDEX renders_status ON renders(status, id);
  CREATE INDEX renders_song ON renders(song_id);
  `,
  `
  -- A reel is worked on only once it is picked in the Studio. What is already in stays in.
  ALTER TABLE reels ADD COLUMN queued INTEGER NOT NULL DEFAULT 0 CHECK (queued IN (0,1));
  UPDATE reels SET queued = 1;
  `,
  `
  -- Instagram accounts to post to, and what has been posted where.
  CREATE TABLE accounts (
    id         TEXT PRIMARY KEY, -- the Instagram account's id
    username   TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('facebook','instagram')), -- which login gave the token
    page_id    TEXT,
    token      TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE posts (
    id          INTEGER PRIMARY KEY,
    render_id   INTEGER NOT NULL REFERENCES renders(id) ON DELETE CASCADE,
    account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    ig_media_id TEXT,
    permalink   TEXT,
    error       TEXT,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX posts_render ON posts(render_id);
  -- A finished video goes to each account once; failed attempts may be repeated.
  CREATE UNIQUE INDEX posts_once ON posts(render_id, account_id) WHERE ig_media_id IS NOT NULL;
  `,
  `
  -- The token bench is out. An account is now a Chrome profile whose login was done once by
  -- hand; posting goes through Instagram's web composer. Nothing was ever posted through the
  -- API, so the old rows can go.
  DROP TABLE posts;
  DROP TABLE accounts;

  CREATE TABLE accounts (
    id          INTEGER PRIMARY KEY,
    username    TEXT NOT NULL UNIQUE,
    profile_dir TEXT NOT NULL, -- relative to the data dir, e.g. accounts/login-1731...
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE posts (
    id         INTEGER PRIMARY KEY,
    render_id  INTEGER NOT NULL REFERENCES renders(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    media_code TEXT, -- the code in instagram.com/reel/<code>/
    permalink  TEXT,
    error      TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX posts_render ON posts(render_id);
  -- A finished video goes to each account once; failed attempts may be repeated.
  CREATE UNIQUE INDEX posts_once ON posts(render_id, account_id) WHERE media_code IS NOT NULL;
  `,
];

function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = version; v < MIGRATIONS.length; v += 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

/** Runs fn inside one transaction. */
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { openDb, tx };
