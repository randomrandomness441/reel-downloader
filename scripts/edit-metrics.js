#!/usr/bin/env node
/**
 * How long does editing take, per video and per style?
 *
 *   node scripts/edit-metrics.js [--project 2] [--max 3] [--code DhBFIRZTdVj] [--under 60] [--over 100] [--json out.json]
 *
 * Read-only on your data: it reads the list of finished videos from the database and the videos themselves,
 * and writes every edited copy and every quote frame into a temporary folder that is deleted at the end.
 * It runs the app's own drawing and ffmpeg code, one style after the other, the way the app does.
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const media = require('../src/studio/media');
const quote = require('../src/studio/quote');

const args = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const root = path.join(__dirname, '..');
const project = Number(opt('project', 2));
const max = Number(opt('max', 3));
const only = opt('code');
const under = Number(opt('under', Infinity));
const over = Number(opt('over', 0));
const jsonOut = opt('json');
const { framesFor, compose, END } = quote.internals;
const secs = (ms) => ms / 1000;
const fmt = (n) => n.toFixed(1).padStart(6);

(async () => {
  const db = new DatabaseSync(path.join(root, 'data', 'studio.db'), { readOnly: true });
  let rows = db
    .prepare("SELECT re.code, r.output, r.mode, r.out_duration AS total, re.duration AS reel FROM renders r JOIN reels re ON re.id = r.reel_id WHERE r.status='done' AND r.output IS NOT NULL AND re.project_id = ? ORDER BY re.code")
    .all(project);
  db.close();
  if (only) rows = rows.filter((r) => r.code === only);
  rows = rows.filter((r) => r.total < under && r.total >= over);
  rows = rows.filter((r) => fs.existsSync(path.join(root, 'output', r.output))).slice(0, max);
  if (!rows.length) throw new Error(`No finished videos found for project ${project}.`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-metrics-'));
  const t0 = Date.now();
  const browser = await require('playwright').chromium.launch({ channel: 'chrome', chromiumSandbox: true, headless: true });
  const launch = secs(Date.now() - t0);
  const results = [];
  try {
    for (const row of rows) {
      const source = path.join(root, 'output', row.output);
      const info = await media.probe(source);
      const length = media.reelLength(info);
      const closing = row.mode === 'extend' && row.total > row.reel ? { start: row.reel, seconds: row.total - row.reel } : null;
      let endFrames = null;
      let endDraw = 0;
      if (closing) {
        const s = Date.now();
        const text = quote.END_BANK.find((t) => t.split(/\s+/).length * END.step + 1.2 <= closing.seconds - 0.25) || quote.END_BANK[0];
        endFrames = await framesFor(browser, 'end', text, path.join(tmp, 'q'));
        endDraw = secs(Date.now() - s);
      }
      let n = 0;
      for (const id of ['typed', 'words']) {
        n += 1;
        const text = quote.BANK[(n + results.length) % quote.BANK.length];
        const a = Date.now();
        const frames = await framesFor(browser, id, text, path.join(tmp, 'q'));
        const draw = secs(Date.now() - a) + (n === 1 ? endDraw : 0);
        const b = Date.now();
        await compose({ source, target: path.join(tmp, `${row.code}-${id}.mp4`), frames, recipe: quote.RECIPES[id], info, closing: closing ? { start: closing.start, frames: endFrames } : null });
        const encode = secs(Date.now() - b);
        results.push({ code: row.code, style: id, video: Number(length.toFixed(1)), closing: Boolean(closing), draw: Number(draw.toFixed(2)), encode: Number(encode.toFixed(2)), total: Number((draw + encode).toFixed(2)) });
      }
    }
  } finally {
    await browser.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nChrome start-up (once per run): ${launch.toFixed(1)} s\n`);
  console.log('reel          style   video(s)  closing  draw(s)  ffmpeg(s)  total(s)  x real time');
  for (const r of results) {
    console.log(`${r.code.padEnd(13)} ${r.style.padEnd(7)} ${fmt(r.video)}  ${String(r.closing).padEnd(7)} ${fmt(r.draw)}  ${fmt(r.encode)}    ${fmt(r.total)}   ${(r.video / r.total).toFixed(1).padStart(6)}x`);
  }
  const sum = (k) => results.reduce((a, r) => a + r[k], 0);
  const videos = new Set(results.map((r) => r.code)).size;
  console.log(`\n${videos} videos, ${results.length} edits. Per edit: ${fmt(sum('total') / results.length)} s on average (drawing ${fmt(sum('draw') / results.length)}, ffmpeg ${fmt(sum('encode') / results.length)}).`);
  console.log(`Per video (both styles): ${fmt(sum('total') / videos)} s. Whole run: ${fmt(sum('total') + launch)} s.`);
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ launch, results }, null, 2));
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
