# Reel Studio: backend design review and proposal

Four reviewers read the backend independently (schema, migrations and file safety, state machines and
concurrency, API and architecture). This is their merged result. Nothing here has been built yet.

## Verdict

The foundations follow good patterns: versioned migrations in transactions, foreign keys switched on,
check constraints on status columns, composite keys with idempotent upserts, relative stored paths,
a step registry with declared `needs` and `gives`, temp-file-then-rename writes, honest crash recovery,
and Host/Origin checks. The problems are almost all in what was added later (variants, captions,
posting by variant) and in rules kept only in application code that the database should enforce.

## Findings all four agreed on or that matter most

| # | Problem | Where | Why it matters |
|---|---|---|---|
| 1 | No foreign keys on `variants`, `captions`, `runs`, `posts.variant_id`, `posts.project_id`, and `project_id` on `reels`/`songs`/`photos` | db.js m3-m11 | Orphans form; project delete is a hand-written list that misses `captions`, `variants`, `edits`, clip posts |
| 2 | `projects.id` is not AUTOINCREMENT | db.js | After deleting the newest project, a new one reuses its id and inherits the leftover rows and folder |
| 3 | "Never post the same video twice to one account" is only partly in the database: the unique indexes cover finished posts only; queued/scheduled rely on SELECT-then-INSERT | publish.js, db.js m7 | Two overlapping batches can both pass; found by a real test failure (second variant hit `UNIQUE render_id, account_id`) |
| 4 | Three kinds of post (render, variant, clip) in one table told apart by nullable columns, with no CHECK | posts | Illegal rows are possible |
| 5 | `(project_id, code)` is not unique on `reels`, yet every table joins on it | reels | Silent duplicates |
| 6 | No backup before migrations that drop tables | db.js openDb | No way back after commit |
| 7 | Variant files outlive their rows: song delete, re-make, startup sweep ignores `variants/`, `discard` has no path guard and deletes the file before the row | worker.js, quote.js | Disk leaks and stale postable videos |
| 8 | A crash between "Instagram accepted the post" and "row marked done" is marked failed and offered for retry | publish.js recover | Can double-post |
| 9 | `runs` is one row per (reel, step); Approve and Post are really per edited video | engine, builtin | The "second video" confusion |
| 10 | `server.js` is one ~600-line if-chain; `/api/p/:pid` is rewritten onto unscoped routes (hidden default project); `/api/review` and `/api/run` each do several jobs; errors sometimes `200 {error}`; bad JSON read as `{}` | server.js | Hard to extend and test |
| 11 | Steps read each other's tables (`Post` queries `variants` and `renders`); `ctx` is a grab-bag | builtin.js | Coupling the engine promises to avoid |
| 12 | Stage grouping and variant expansion are computed in the page although the server holds the data | board.js | Two places to keep right |
| 13 | `publish.js` keeps module-level singletons | publish.js | One app per process; tests share state |
| 14 | Dead code: `edits` table, `data/edits/`, old comments | db.js, quote.js | Confusion and possible lost originals |

## Proposed design

### A. Schema (migrations 12 to 15, each in one transaction, after an automatic backup)

0. **Before any pending migration**: `VACUUM INTO data/backups/studio-v<N>-<time>.db`, keep the last 3.
   Inside each migration, count rows before and after and run `PRAGMA foreign_key_check`; throw to roll back.
1. **m12, cleanup and keys**: delete existing orphans (log how many); drop `edits`; give null `reels.code`
   a value; `UNIQUE(project_id, code)` on `reels`; `UNIQUE(profile_dir)` on `accounts`.
2. **m13, rebuild with cascades**: `projects` with AUTOINCREMENT and `CHECK(json_valid(flow))`;
   `variants`, `captions`, `runs` with `project_id REFERENCES projects ON DELETE CASCADE`, and
   `variants.render_id REFERENCES renders ON DELETE CASCADE`; `reels`, `songs`, `photos`, `found` with a real
   `project_id` foreign key and no default. Afterwards `Projects.remove` is one `DELETE FROM projects`
   plus file cleanup after commit.
3. **m14, rebuild `posts`**:
   - `variant_id REFERENCES variants ON DELETE SET NULL`.
   - `CHECK ((render_id IS NOT NULL) <> (clip IS NOT NULL))`.
   - `CHECK ((status='done') = (media_code IS NOT NULL))`.
   - Status gains `unknown` (the app died or errored after the click; a person confirms).
   - Live-status unique indexes, so the database enforces the rule:
     `UNIQUE(variant_id, account_id)` for variant posts, `UNIQUE(render_id, account_id)` for plain renders,
     `UNIQUE(project_id, code, account_id)` for clips, each `WHERE status IN ('scheduled','queued','posting','done','unknown')`.
     A `failed` row can be retried.
   - Indexes `posts(account_id, status, due_at)`, `posts(status, due_at)`, `posts(project_id, code)`.
   - Decision to record: **one post per variant per account.** Two variants of one reel may go to the same
     account only if the owner wants that; today the app keeps them on different accounts.
4. **m15, tidy**: `variants.at` to `created_at`; `posts.updated_at`; `CHECK (status != 'done' OR output IS NOT NULL)`
   on `renders`; a CHECK on `activity.kind`. Leave `projects.flow` as JSON (nothing queries into it).

Run rebuilds with foreign keys off outside the transaction, then check.

### B. Delete and file policy

Rows go in one transaction; files are collected and removed after commit; the startup sweep removes anything
no row points to (including `variants/` and `.quote-*` temps). Every path goes through `inside()`.

| Action | Rows | Files |
|---|---|---|
| Delete variant | its posts (scheduled ones cancelled), then the variant | its file |
| Delete render | cascades posts and variants | output and its variant files |
| Delete song | its renders (cascade) | song, renders, variant files |
| Delete reel | renders, variants, captions, runs, found, clip posts | download, `originals/`, vocals, `output/<reel>/` |
| Delete project | everything for the project, then the project | its files; default is to move the folder to `data/backups/deleted-projects/` |

Re-making a render deletes the old variant file after the new one is in place, and variants older than their
render are not shown or postable until re-quoted. `data/edits/` is checked against current files, then
archived, not deleted.

### C. State model

Reel progress (`runs`, one row per reel and step): `running, passed, rejected, failed`. `record()` refuses
backwards moves; `passed -> rejected` only through the explicit ignore action, inside one transaction.
`runs[post]` is a cache of a rule written once: a reel is done with Post when every non-discarded variant has
at least `need` live posts. Per-variant state lives on `posts`, not on `runs`.

Post jobs: `scheduled -> queued -> posting -> done`; `queued/posting -> failed` (error before the click);
`posting -> unknown` (died, or error after the click); `unknown -> done/failed` only by a person.
Retry only from `failed`. The `done` write sits outside the try that handles post failure. The poster queue
clears its `drain` flag in the same tick as its last check. Overdue scheduled posts are re-paced after downtime.

### D. API and structure

- Layers: `http/` (router, validation, `HttpError`), `services/` (finder, flows, review, posting, projects,
  media, board read models), `repo/` (db, migrations, queries). Steps use capability facades on `ctx`
  (`ctx.files`, `ctx.posting`, `ctx.media`), never raw SQL.
- Everything under `/api/projects/:pid/...`, no implicit project 1. Errors are non-2xx with
  `{error: {code, message}}`; bad JSON is 400; the body limit counts bytes and closes the connection.
- Resources: projects, steps, templates; `board` (read model); reels (reject, caption, retry); variants
  (list, regenerate, delete); runs (`POST .../steps/:key/runs` with `items:[{code, variantId?}]`); songs; photos;
  posts (create or schedule, delete); accounts and the sign-in session; events; metrics; files.
- The server builds `GET .../board` (stages, reels, variants, posted flags). The page renders it and keeps only
  the selection, sent as `{code, variantId?}`. This removes `varied()`, `videoCardId` and the
  `renderIds`/`variantIds` branching from the page and the Post step.
- A step may declare `produces: 'variant'`; later steps ask for ready artifacts instead of querying tables.
- `Publisher` becomes a class owned by `createApp`.

## Suggested order (each step ships on its own, tests green)

1. m12 plus backup plus delete-policy fixes (data safety; no behaviour change).
2. m13 and m14 (foreign keys, post rules, `unknown` state), then the state-model fixes in `publish.js`/`engine.js`.
3. `HttpError`, router, split `/api/run` and `/api/review`; `Publisher` class.
4. Server-built `/board`; slim `board.js`; `produces` contract.

## Already fixed during this review

A second edited video of one reel was assigned to the account that already had the first, and the database
refused it. `publish.js` now keeps it off that account (`renderTaken`), and `test/review.test.js` covers posting
the leftover video later.

## Open decisions for the owner

- One post per variant per account, or per render per account (see m14)?
- Project delete: move files to `backups/deleted-projects/` (suggested) or remove them?
- Keep `data/edits/` archived, or delete it once every original is confirmed present?

## Status (built after this proposal)

Done: backup before migrating (`VACUUM INTO`, last three kept); migrations 12 to 14 (tidy and unique reel codes,
foreign keys and AUTOINCREMENT on `projects`/`reels`/`songs`/`photos`/`found`/`runs`/`captions`/`variants`, the
`posts` rebuild with its checks and live-status unique indexes, `edits` dropped); the `unknown` post state with
`settle` and two buttons on the card; the poster queue's drain race; the `done` write outside the failure path;
project delete as one transaction with files moved to `data/backups/deleted-projects/`; variant, song and re-made
video file cleanup and the startup sweep of `variants/`; `discard` guarded and ordered rows-then-file; atomic
`engine.reject`; failed steps recorded; bad JSON and oversize bodies refused; "Nothing is selected" is a 400.
Tests: `test/integrity.test.js` (new) plus updated posting, steps and projects tests.

Not done yet (larger refactors, each its own piece of work): the router and `/api/projects/:pid` resource model,
splitting `/api/review` and `/api/run`, the `Publisher` class, the server-built `/board` read model and slimmer
`board.js`, the `produces` artifact contract, `renders` CHECK and `updated_at` columns, re-pacing overdue scheduled
posts after downtime, and archiving `data/edits/`.
