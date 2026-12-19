'use strict';

/*
 * The studio's tables, in SQLite (node:sqlite, built into Node 22).
 *
 *   reels    one row per downloaded video; stage new → separating → ready.
 *            `queued` is 1 once it was picked in the Studio (or Make pressed on it); plan() clears it
 *            once that reel's videos are planned, so later songs or song edits make nothing for it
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
  `
  -- One record per reel from the moment it is found: the downloader's shortcode is kept on the
  -- studio's row, so the page never has to guess which file belongs to which reel.
  ALTER TABLE reels ADD COLUMN code TEXT;
  CREATE INDEX reels_code ON reels(code);

  -- A queued post is written down before it goes out, so an interrupted batch is visible.
  ALTER TABLE posts ADD COLUMN status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('queued','posting','done','failed'));
  ALTER TABLE posts ADD COLUMN caption TEXT;
  UPDATE posts SET status = CASE WHEN media_code IS NOT NULL THEN 'done' ELSE 'failed' END;

  -- The flow (which steps, in which order) and any other small saved choice.
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  -- Reels found on Instagram. Only changed rows are written; the rest of the record is JSON.
  CREATE TABLE found (
    code     TEXT PRIMARY KEY,
    added_at INTEGER NOT NULL,
    data     TEXT NOT NULL
  );
  `,
  `
  -- What each account did, counted per day: one row per (day, account, kind), however many requests.
  CREATE TABLE activity (
    day   TEXT NOT NULL,
    actor TEXT NOT NULL,
    kind  TEXT NOT NULL,
    n     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, actor, kind)
  );
  `,
  toProjects,
  `
  -- A reel that has had a quote put on it: which style and which words, how many times, and when.
  CREATE TABLE edits (
    project_id INTEGER NOT NULL,
    code       TEXT NOT NULL,
    recipe     TEXT NOT NULL,
    quote      TEXT NOT NULL,
    n          INTEGER NOT NULL DEFAULT 1,
    at         INTEGER NOT NULL,
    PRIMARY KEY (project_id, code)
  );
  `,
  `
  -- The caption written for one reel, used when it is posted.
  CREATE TABLE captions (
    project_id INTEGER NOT NULL,
    code       TEXT NOT NULL,
    caption    TEXT NOT NULL,
    PRIMARY KEY (project_id, code)
  );
  `,
  `
  -- The closing quote, over the part after the reel ends while the song plays on.
  ALTER TABLE edits ADD COLUMN end_quote TEXT;
  `,
  `
  -- One edited video per editing style of a made video: its own file, its own words. The made video is never changed.
  CREATE TABLE variants (
    id         INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL,
    code       TEXT NOT NULL,
    render_id  INTEGER NOT NULL,
    recipe     TEXT NOT NULL,
    quote      TEXT NOT NULL,
    end_quote  TEXT,
    n          INTEGER NOT NULL DEFAULT 1,
    file       TEXT NOT NULL,
    at         INTEGER NOT NULL,
    UNIQUE (render_id, recipe)
  );
  CREATE INDEX variants_code ON variants(project_id, code);
  ALTER TABLE posts ADD COLUMN variant_id INTEGER;
  `,
  tidy,
  rebuildWithKeys,
  rebuildPosts,
  keepPostHistory,
  `
  -- A song can be cut to a part: End at, and the file cut from the original (which is never changed).
  ALTER TABLE songs ADD COLUMN end_offset REAL;
  ALTER TABLE songs ADD COLUMN slice_file TEXT;
  `,
  `
  -- One edited video per reel and editing style: the same reel is never edited the same way twice, so it cannot be posted twice.
  CREATE UNIQUE INDEX variants_once ON variants(project_id, code, recipe);
  `,
];

/** Migration 12: rows no longer pointed at by anything go; (project, code) becomes a real key; the dead `edits` table goes. */
function tidy(db) {
  db.exec(`
    DELETE FROM variants WHERE render_id NOT IN (SELECT id FROM renders) OR project_id NOT IN (SELECT id FROM projects);
    DELETE FROM captions WHERE project_id NOT IN (SELECT id FROM projects);
    DELETE FROM runs     WHERE project_id NOT IN (SELECT id FROM projects);
    DELETE FROM found    WHERE project_id NOT IN (SELECT id FROM projects);
    DELETE FROM posts    WHERE project_id NOT IN (SELECT id FROM projects);
    DELETE FROM reels    WHERE project_id NOT IN (SELECT id FROM projects);
    DELETE FROM songs    WHERE project_id NOT IN (SELECT id FROM projects);
    DELETE FROM photos   WHERE project_id NOT IN (SELECT id FROM projects);
    UPDATE posts SET variant_id=NULL WHERE variant_id IS NOT NULL AND variant_id NOT IN (SELECT id FROM variants);
    DROP TABLE IF EXISTS edits;
    UPDATE reels SET code='f_'||id WHERE code IS NULL;
    -- A second reel with the same code in one project keeps its row; its code is made different.
    UPDATE reels SET code=code||'~'||id WHERE rowid NOT IN (SELECT MIN(rowid) FROM reels GROUP BY project_id, code);
    DROP INDEX IF EXISTS reels_code;
    CREATE UNIQUE INDEX reels_project_code ON reels(project_id, code);
    CREATE UNIQUE INDEX accounts_profile ON accounts(profile_dir);
  `);
}
tidy.rebuild = false;

/**
 * Migration 13: every table that belongs to a project gets a real foreign key to it, so deleting a project
 * (or a render) takes what hangs on it along. Tables are rebuilt the way SQLite documents: build the new one,
 * copy, drop the old, rename. Runs with foreign keys off; the runner checks them before it commits.
 */
function rebuildWithKeys(db) {
  db.exec(`
    CREATE TABLE projects2 (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      slug       TEXT NOT NULL UNIQUE,
      template   TEXT,
      flow       TEXT NOT NULL CHECK (json_valid(flow)),
      created_at INTEGER NOT NULL
    );
    INSERT INTO projects2 (id, name, slug, template, flow, created_at) SELECT id, name, slug, template, flow, created_at FROM projects;
    DROP TABLE projects;
    ALTER TABLE projects2 RENAME TO projects;

    CREATE TABLE reels2 (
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
      updated_at     INTEGER NOT NULL,
      queued         INTEGER NOT NULL DEFAULT 0 CHECK (queued IN (0,1)),
      code           TEXT NOT NULL,
      project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE
    );
    INSERT INTO reels2 (id, source, file_size, file_mtime, rev, duration, width, height, has_audio, voice_activity, voice_mode, stage, vocals, attempts, error, added_at, updated_at, queued, code, project_id)
      SELECT id, source, file_size, file_mtime, rev, duration, width, height, has_audio, voice_activity, voice_mode, stage, vocals, attempts, error, added_at, updated_at, queued, code, project_id FROM reels;
    DROP TABLE reels;
    ALTER TABLE reels2 RENAME TO reels;
    CREATE INDEX reels_stage ON reels(stage);
    CREATE INDEX reels_project ON reels(project_id);
    CREATE UNIQUE INDEX reels_project_code ON reels(project_id, code);

    CREATE TABLE songs2 (
      id           INTEGER PRIMARY KEY,
      name         TEXT NOT NULL,
      file         TEXT NOT NULL UNIQUE,
      duration     REAL NOT NULL CHECK (duration > 0),
      start_offset REAL NOT NULL DEFAULT 0 CHECK (start_offset >= 0),
      volume       REAL NOT NULL DEFAULT 1 CHECK (volume > 0 AND volume <= 4),
      lyrics       TEXT NOT NULL DEFAULT '',
      rev          INTEGER NOT NULL DEFAULT 1,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE
    );
    INSERT INTO songs2 (id, name, file, duration, start_offset, volume, lyrics, rev, created_at, updated_at, project_id)
      SELECT id, name, file, duration, start_offset, volume, lyrics, rev, created_at, updated_at, project_id FROM songs;
    DROP TABLE songs;
    ALTER TABLE songs2 RENAME TO songs;
    CREATE INDEX songs_project ON songs(project_id);

    CREATE TABLE photos2 (
      id         INTEGER PRIMARY KEY,
      file       TEXT NOT NULL UNIQUE,
      width      INTEGER NOT NULL,
      height     INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE
    );
    INSERT INTO photos2 (id, file, width, height, created_at, project_id) SELECT id, file, width, height, created_at, project_id FROM photos;
    DROP TABLE photos;
    ALTER TABLE photos2 RENAME TO photos;
    CREATE INDEX photos_project ON photos(project_id);

    CREATE TABLE found2 (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      code       TEXT NOT NULL,
      added_at   INTEGER NOT NULL,
      data       TEXT NOT NULL CHECK (json_valid(data)),
      PRIMARY KEY (project_id, code)
    );
    INSERT INTO found2 (project_id, code, added_at, data) SELECT project_id, code, added_at, data FROM found;
    DROP TABLE found;
    ALTER TABLE found2 RENAME TO found;

    CREATE TABLE runs2 (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      code       TEXT NOT NULL,
      step_key   TEXT NOT NULL,
      status     TEXT NOT NULL CHECK (status IN ('passed','rejected','failed')),
      reason     TEXT,
      at         INTEGER NOT NULL,
      PRIMARY KEY (project_id, code, step_key)
    );
    INSERT INTO runs2 (project_id, code, step_key, status, reason, at) SELECT project_id, code, step_key, status, reason, at FROM runs;
    DROP TABLE runs;
    ALTER TABLE runs2 RENAME TO runs;

    CREATE TABLE captions2 (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      code       TEXT NOT NULL,
      caption    TEXT NOT NULL,
      PRIMARY KEY (project_id, code)
    );
    INSERT INTO captions2 (project_id, code, caption) SELECT project_id, code, caption FROM captions;
    DROP TABLE captions;
    ALTER TABLE captions2 RENAME TO captions;

    CREATE TABLE variants2 (
      id         INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      code       TEXT NOT NULL,
      render_id  INTEGER NOT NULL REFERENCES renders(id) ON DELETE CASCADE,
      recipe     TEXT NOT NULL,
      quote      TEXT NOT NULL,
      end_quote  TEXT,
      n          INTEGER NOT NULL DEFAULT 1 CHECK (n >= 1),
      file       TEXT NOT NULL,
      at         INTEGER NOT NULL,
      UNIQUE (render_id, recipe)
    );
    INSERT INTO variants2 (id, project_id, code, render_id, recipe, quote, end_quote, n, file, at) SELECT id, project_id, code, render_id, recipe, quote, end_quote, n, file, at FROM variants;
    DROP TABLE variants;
    ALTER TABLE variants2 RENAME TO variants;
    CREATE INDEX variants_code ON variants(project_id, code);
  `);
}
rebuildWithKeys.rebuild = true;

/**
 * Migration 14: the posts table says what a post is. It aims at a render (or one edited video of it) or at a clip,
 * never both and never neither; it is `done` exactly when Instagram gave a code; `unknown` is a post that may
 * have gone out but was not seen to (a person checks). The "never twice to one account" rule is a unique index
 * over every live post, not only finished ones.
 */
function rebuildPosts(db) {
  db.exec(`
    UPDATE posts SET status='failed', error=COALESCE(error, 'No link was recorded.') WHERE status='done' AND media_code IS NULL;
    UPDATE posts SET status='done' WHERE media_code IS NOT NULL AND status!='done';
    UPDATE posts SET clip=NULL WHERE render_id IS NOT NULL AND clip IS NOT NULL;
    DELETE FROM posts WHERE render_id IS NULL AND clip IS NULL;
    CREATE TABLE posts2 (
      id         INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      render_id  INTEGER REFERENCES renders(id) ON DELETE CASCADE,
      variant_id INTEGER REFERENCES variants(id) ON DELETE SET NULL,
      code       TEXT,
      clip       TEXT,
      status     TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('scheduled','queued','posting','done','failed','unknown')),
      media_code TEXT,
      permalink  TEXT,
      caption    TEXT,
      error      TEXT,
      due_at     INTEGER,
      created_at INTEGER NOT NULL,
      CHECK ((render_id IS NOT NULL) <> (clip IS NOT NULL)),
      CHECK ((status = 'done') = (media_code IS NOT NULL))
    );
    INSERT INTO posts2 (id, project_id, account_id, render_id, variant_id, code, clip, status, media_code, permalink, caption, error, due_at, created_at)
      SELECT id, project_id, account_id, render_id, variant_id, code, clip, status, media_code, permalink, caption, error, due_at, created_at FROM posts;
    DROP TABLE posts;
    ALTER TABLE posts2 RENAME TO posts;
    CREATE UNIQUE INDEX posts_once_render  ON posts(render_id, account_id)  WHERE render_id IS NOT NULL AND variant_id IS NULL AND status IN ('scheduled','queued','posting','done','unknown');
    CREATE UNIQUE INDEX posts_once_variant ON posts(variant_id, account_id) WHERE variant_id IS NOT NULL AND status IN ('scheduled','queued','posting','done','unknown');
    CREATE UNIQUE INDEX posts_once_clip    ON posts(project_id, code, account_id) WHERE render_id IS NULL AND status IN ('scheduled','queued','posting','done','unknown');
    CREATE INDEX posts_render  ON posts(render_id);
    CREATE INDEX posts_account ON posts(account_id, status, due_at);
    CREATE INDEX posts_due     ON posts(status, due_at);
    CREATE INDEX posts_item    ON posts(project_id, code);
  `);
}
rebuildPosts.rebuild = true;

/**
 * Migration 15: a post that went out outlives the made video it was of. When a song or a reel goes, its made
 * videos go, but a `done` or `unknown` post stays as a record with render_id cleared; the file and song name it
 * went out with are kept on the row. Waiting and failed posts (scheduled, queued, failed) are removed by the code that
 * removes the video, before the video goes; a posting one refuses the removal. The CHECK below makes any that were missed fail loudly, not orphan.
 * Deleting an account still removes its posts. Deleting a project removes its posts.
 */
function keepPostHistory(db) {
  const before = db.prepare('SELECT COUNT(*) AS n FROM posts').get().n;
  db.exec(`
    CREATE TABLE posts2 (
      id         INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      render_id  INTEGER REFERENCES renders(id) ON DELETE SET NULL,
      variant_id INTEGER REFERENCES variants(id) ON DELETE SET NULL,
      code       TEXT,
      clip       TEXT,
      status     TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('scheduled','queued','posting','done','failed','unknown')),
      media_code TEXT,
      permalink  TEXT,
      caption    TEXT,
      error      TEXT,
      due_at     INTEGER,
      file_name  TEXT, -- the file that went out (its base name), kept when the made video is removed
      song_name  TEXT, -- the song it was made with, kept the same way
      created_at INTEGER NOT NULL,
      CHECK (((render_id IS NULL AND clip IS NULL) AND status IN ('done','unknown')) OR ((render_id IS NOT NULL) <> (clip IS NOT NULL))),
      CHECK ((status = 'done') = (media_code IS NOT NULL))
    );
    INSERT INTO posts2 (id, project_id, account_id, render_id, variant_id, code, clip, status, media_code, permalink, caption, error, due_at, created_at)
      SELECT id, project_id, account_id, render_id, variant_id, code, clip, status, media_code, permalink, caption, error, due_at, created_at FROM posts;
    DROP TABLE posts;
    ALTER TABLE posts2 RENAME TO posts;
    CREATE UNIQUE INDEX posts_once_render   ON posts(render_id, account_id)  WHERE render_id IS NOT NULL AND variant_id IS NULL AND status IN ('scheduled','queued','posting','done','unknown');
    CREATE UNIQUE INDEX posts_once_variant  ON posts(variant_id, account_id) WHERE variant_id IS NOT NULL AND status IN ('scheduled','queued','posting','done','unknown');
    CREATE UNIQUE INDEX posts_once_clip     ON posts(project_id, code, account_id) WHERE clip IS NOT NULL AND status IN ('scheduled','queued','posting','done','unknown');
    CREATE UNIQUE INDEX posts_once_detached ON posts(project_id, code, account_id) WHERE render_id IS NULL AND clip IS NULL AND status IN ('done','unknown');
    CREATE INDEX posts_render  ON posts(render_id);
    CREATE INDEX posts_account ON posts(account_id, status, due_at);
    CREATE INDEX posts_due     ON posts(status, due_at);
    CREATE INDEX posts_item    ON posts(project_id, code);
  `);
  // The snapshot for the posts already there: the file and song they were made from, while they still point at them.
  const made = db.prepare(`SELECT p.id, p.clip, r.output, v.file AS variant_file, s.name AS song
    FROM posts p LEFT JOIN renders r ON r.id = p.render_id LEFT JOIN songs s ON s.id = r.song_id LEFT JOIN variants v ON v.id = p.variant_id`).all();
  const fill = db.prepare('UPDATE posts SET file_name = ?, song_name = ? WHERE id = ?');
  for (const row of made) fill.run((row.variant_file || row.output || row.clip) ? path.basename(row.variant_file || row.output || row.clip) : null, row.song ?? null, row.id);
  const after = db.prepare('SELECT COUNT(*) AS n FROM posts').get().n;
  if (after !== before) throw new Error(`Migration 15 changed the number of posts (${before} became ${after}); nothing was changed.`);
}
keepPostHistory.rebuild = true;


/**
 * Projects. Everything that was one global bucket becomes project 1 ("Reel remix"); nothing is moved
 * on disk and no id changes. Each item's place in the flow is written down in `runs`, so the page can
 * draw a board from the flow instead of guessing from file names and flags.
 */
function toProjects(db) {
  const now = Date.now();
  const flow = ['find', 'download', 'make', 'post'].map((step) => ({ key: step, step, gate: null, config: {} }));
  db.exec(`
    CREATE TABLE projects (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      slug       TEXT NOT NULL UNIQUE,
      template   TEXT,
      flow       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  db.prepare("INSERT INTO projects (id, name, slug, template, flow, created_at) VALUES (1, 'Reel remix', 'reel-remix', 'remix', ?, ?)").run(JSON.stringify(flow), now);

  db.exec(`
    ALTER TABLE reels  ADD COLUMN project_id INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE songs  ADD COLUMN project_id INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE photos ADD COLUMN project_id INTEGER NOT NULL DEFAULT 1;
    CREATE INDEX reels_project  ON reels(project_id);
    CREATE INDEX songs_project  ON songs(project_id);
    CREATE INDEX photos_project ON photos(project_id);

    CREATE TABLE found2 (
      project_id INTEGER NOT NULL DEFAULT 1,
      code       TEXT NOT NULL,
      added_at   INTEGER NOT NULL,
      data       TEXT NOT NULL,
      PRIMARY KEY (project_id, code)
    );
    INSERT INTO found2 (project_id, code, added_at, data) SELECT 1, code, added_at, data FROM found;
    DROP TABLE found;
    ALTER TABLE found2 RENAME TO found;

    CREATE TABLE activity2 (
      day        TEXT NOT NULL,
      actor      TEXT NOT NULL,
      kind       TEXT NOT NULL,
      project_id INTEGER NOT NULL DEFAULT 0,
      n          INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, actor, kind, project_id)
    );
    INSERT INTO activity2 (day, actor, kind, project_id, n) SELECT day, actor, kind, 1, n FROM activity;
    DROP TABLE activity;
    ALTER TABLE activity2 RENAME TO activity;

    -- Where each item is in its project's flow: one row per (item, step instance) once it has been through it.
    CREATE TABLE runs (
      project_id INTEGER NOT NULL,
      code       TEXT NOT NULL,
      step_key   TEXT NOT NULL,
      status     TEXT NOT NULL CHECK (status IN ('passed','rejected','failed')),
      reason     TEXT,
      at         INTEGER NOT NULL,
      PRIMARY KEY (project_id, code, step_key)
    );

    -- posts: a scheduled status and its time (a CHECK cannot be widened in place, so the table is rebuilt).
    CREATE TABLE posts2 (
      id         INTEGER PRIMARY KEY,
      render_id  INTEGER REFERENCES renders(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      media_code TEXT,
      permalink  TEXT,
      error      TEXT,
      created_at INTEGER NOT NULL,
      status     TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('scheduled','queued','posting','done','failed')),
      caption    TEXT,
      due_at     INTEGER,
      project_id INTEGER NOT NULL DEFAULT 1,
      code       TEXT,   -- the reel this is a post of
      clip       TEXT    -- set when the clip itself is posted (no song under it): its file, relative to downloads/
    );
    INSERT INTO posts2 (id, render_id, account_id, media_code, permalink, error, created_at, status, caption, project_id, code)
      SELECT p.id, p.render_id, p.account_id, p.media_code, p.permalink, p.error, p.created_at, p.status, p.caption,
             COALESCE((SELECT re.project_id FROM renders r JOIN reels re ON re.id=r.reel_id WHERE r.id=p.render_id), 1),
             (SELECT re.code FROM renders r JOIN reels re ON re.id=r.reel_id WHERE r.id=p.render_id)
      FROM posts p;
    DROP TABLE posts;
    ALTER TABLE posts2 RENAME TO posts;
    CREATE INDEX posts_render ON posts(render_id);
    CREATE UNIQUE INDEX posts_once ON posts(render_id, account_id) WHERE media_code IS NOT NULL AND render_id IS NOT NULL;
    CREATE UNIQUE INDEX posts_clip_once ON posts(project_id, code, account_id) WHERE media_code IS NOT NULL AND render_id IS NULL;
    CREATE INDEX posts_due ON posts(status, due_at);
  `);

  // Files that were dropped in the folder have no shortcode: each becomes an item of its own ("f_<id>").
  const put = db.prepare('INSERT OR IGNORE INTO found (project_id, code, added_at, data) VALUES (1, ?, ?, ?)');
  const pass = db.prepare("INSERT OR IGNORE INTO runs (project_id, code, step_key, status, at) VALUES (1, ?, ?, 'passed', ?)");
  for (const r of db.prepare('SELECT id, code, source, added_at FROM reels WHERE code IS NULL').all()) {
    const code = `f_${r.id}`;
    put.run(code, r.added_at, JSON.stringify({ code, status: 'downloaded', file: r.source, source: 'file', hashtags: [], addedAt: r.added_at }));
    db.prepare('UPDATE reels SET code=? WHERE id=?').run(code, r.id);
  }
  for (const row of db.prepare('SELECT code, data FROM found WHERE project_id=1').all()) {
    pass.run(row.code, 'find', now);
    if (JSON.parse(row.data).status === 'downloaded') pass.run(row.code, 'download', now);
  }
  for (const r of db.prepare("SELECT DISTINCT re.code FROM reels re JOIN renders r ON r.reel_id=re.id WHERE r.status='done' AND re.code IS NOT NULL").all()) {
    for (const key of ['find', 'download', 'make']) pass.run(r.code, key, now);
  }
}

/** The posts that are history: they went out (or may have). They stay on record once their video is gone. SQL list of statuses. */
const HISTORY = "('done','unknown')";

function openDb(file, { upTo = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  // Every statement is compiled once and reused: db.q(sql) is db.prepare(sql) without the repeat cost.
  const compiled = new Map();
  db.q = (sql) => {
    let statement = compiled.get(sql);
    if (!statement) compiled.set(sql, (statement = db.prepare(sql)));
    return statement;
  };
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const last = upTo ?? MIGRATIONS.length;
  if (version > 0 && version < last) backUp(db, file, version);
  for (let v = version; v < last; v += 1) {
    const rebuild = typeof MIGRATIONS[v] === 'function' && MIGRATIONS[v].rebuild;
    if (rebuild) db.exec('PRAGMA foreign_keys = OFF'); // cannot be changed inside a transaction
    db.exec('BEGIN IMMEDIATE');
    try {
      if (typeof MIGRATIONS[v] === 'function') MIGRATIONS[v](db);
      else db.exec(MIGRATIONS[v]);
      // Nothing is committed that points at a row that is not there.
      const broken = db.prepare('PRAGMA foreign_key_check').all();
      if (broken.length) throw new Error(`Migration ${v + 1} left ${broken.length} broken reference(s), first in ${broken[0].table}; nothing was changed.`);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    } finally {
      if (rebuild) db.exec('PRAGMA foreign_keys = ON');
    }
  }
  return db;
}

/** A copy of the database before it is changed, beside it in backups/; the last three are kept. */
function backUp(db, file, version) {
  const dir = path.join(path.dirname(file), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const target = path.join(dir, `studio-v${version}-${stamp}.auto.db`);
  if (!fs.existsSync(target)) db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  const old = fs.readdirSync(dir).filter((name) => name.endsWith('.auto.db')).sort();
  for (const name of old.slice(0, Math.max(0, old.length - 3))) fs.rmSync(path.join(dir, name), { force: true });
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

module.exports = { openDb, tx, HISTORY };
