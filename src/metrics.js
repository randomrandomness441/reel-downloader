'use strict';

/*
 * What each Instagram account has been asked to do, counted per day, so it is clear which account
 * carries how much. `finder` is the login in data/chrome-profile (searching, view counts, downloads
 * that go through yt-dlp); every posting account is its own actor. One row per (day, actor, kind).
 */

const day = () => new Intl.DateTimeFormat('sv-SE').format(new Date()); // local date, YYYY-MM-DD

/** Counts `n` more of `kind` for `actor`, today. Never throws: counting must not break the work. */
function hit(db, actor, kind, n = 1, project = 0) {
  try {
    db.q('INSERT INTO activity (day, actor, kind, project_id, n) VALUES (?,?,?,?,?) ON CONFLICT(day, actor, kind, project_id) DO UPDATE SET n = n + excluded.n').run(day(), actor, kind, project, n);
  } catch {
    /* the database is closing */
  }
}

/** The last `days` days of counts, and who the finder account is, when that was seen. */
function summary(db, days = 7) {
  const since = new Intl.DateTimeFormat('sv-SE').format(new Date(Date.now() - (days - 1) * 86400000));
  const finder = db.q("SELECT value FROM settings WHERE key='finder_username'").get();
  return {
    today: day(),
    since,
    finder: finder ? finder.value : null,
    rows: db.q('SELECT day, actor, kind, SUM(n) AS n FROM activity WHERE day >= ? GROUP BY day, actor, kind ORDER BY day DESC, actor, kind').all(since),
  };
}

function setFinder(db, username) {
  db.q("INSERT INTO settings (key, value) VALUES ('finder_username', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(username);
}

module.exports = { hit, summary, setFinder };
