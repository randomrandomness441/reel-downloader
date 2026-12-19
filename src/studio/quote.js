'use strict';

/*
 * Puts a quote on a reel: the first seconds are dimmed and the quote types itself (or its words
 * come in one by one), then the reel plays as it was. The typing is drawn as transparent frames in
 * a headless Chrome (this ffmpeg has no text filter, and Chrome does Devanagari), kept per
 * (style, text) so a quote used twice is drawn once, and laid over the video with ffmpeg.
 *
 * The reel's own file is kept in data/edits/ before the first edit, and every edit starts from it, so
 * "Re-edit" never stacks one quote on another and the original is never lost.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const media = require('./media');
const { UserError, inside, dropWaitingPosts } = require('./worker');
const { tx } = require('./db');

const sha = (text) => crypto.createHash('sha1').update(text).digest('hex');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const BASE_CSS = 'html,body{margin:0;background:transparent;width:1080px;height:1920px}';

/** Two looks. `step` is seconds per letter (or per word); `hold` how long the finished quote stays. */
const RECIPES = {
  typed: {
    label: 'typed',
    mode: 'char',
    step: 0.045,
    cursor: true,
    hold: 1.6,
    dim: 0.55,
    css: `${BASE_CSS}.q{position:absolute;left:90px;right:90px;top:640px;color:#fff;text-shadow:0 4px 24px rgba(0,0,0,.7);font:700 64px/1.35 Menlo,Courier,monospace}.cur{color:#ffd54a}`,
  },
  words: {
    label: 'words',
    mode: 'word',
    step: 0.32,
    cursor: false,
    hold: 1.3,
    dim: 0.35,
    css: `${BASE_CSS}.q{position:absolute;left:80px;right:80px;top:230px;text-align:center;color:#fff;text-shadow:0 4px 24px rgba(0,0,0,.8);font:italic 800 84px/1.15 Georgia,'Times New Roman',serif;letter-spacing:2px}`,
  },
};

/** The closing card: where the reel has ended and the song plays on. One look, a dimmed picture, the words in the middle. */
const END = {
  label: 'closing',
  mode: 'word',
  step: 0.3,
  cursor: false,
  hold: 0,
  dim: 0.55,
  css: `${BASE_CSS}.q{position:absolute;left:90px;right:90px;top:780px;text-align:center;color:#fff;text-shadow:0 4px 28px rgba(0,0,0,.85);font:italic 800 88px/1.2 Georgia,'Times New Roman',serif;letter-spacing:2px}`,
};
const STYLES = { ...RECIPES, end: END };

/** Closing lines: short and strong. Ours too, so nothing is misattributed. */
const END_BANK = [
  'Discipline is the loudest flex.',
  'Walk like the work is already done.',
  'Greatness is built where nobody is clapping.',
  "Legends don't chase. They become the standard.",
  'Do it so well they cannot look away.',
  'Make it look easy. They never saw the years.',
  'Your silence scares them more than your words.',
  'Stay hungry. Stay humble. Stay unbothered.',
];
const wordsIn = (text) => text.split(/\s+/).filter(Boolean).length;

/** Lines that fit any reel of the aura / mindset kind. Nobody's words but ours, so nothing is misattributed. */
const BANK = [
  "Aura isn't loud. It walks in and the room goes quiet.",
  'Nobody saw the work. Everybody saw the aura.',
  'Silence is the loudest answer.',
  'Stay calm. Let the results do the talking.',
  "Real ones don't announce. They arrive.",
  'Pressure is a privilege. Walk in like you earned it.',
  'Hard work is silent. Success makes the noise.',
  'Some people are born with it. Some people build it.',
  "Don't explain yourself. Let the aura speak.",
  'Confidence is quiet. Insecurity is loud.',
  'Make them wonder how you stay so calm.',
  'Be so good the doubt goes quiet.',
];

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** The frames of one quote in one style, drawn once and kept: { list (ffmpeg concat file), typing (seconds) }. */
async function framesFor(browser, recipeId, text, cacheDir) {
  const recipe = STYLES[recipeId];
  const dir = path.join(cacheDir, sha(`${recipeId}\n${text}`).slice(0, 16));
  const metaFile = path.join(dir, 'meta.json');
  if (fs.existsSync(metaFile)) return { list: path.join(dir, 'list.txt'), ...JSON.parse(fs.readFileSync(metaFile, 'utf8')) };
  fs.mkdirSync(dir, { recursive: true });
  const units = recipe.mode === 'word' ? text.split(/\s+/) : [...text];
  const joiner = recipe.mode === 'word' ? ' ' : '';
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  let list = '';
  try {
    for (let i = 1; i <= units.length; i += 1) {
      const shown = units.slice(0, i).join(joiner);
      const rest = units.slice(i).join(joiner);
      const cursor = recipe.cursor && i < units.length ? '<span class="cur">▌</span>' : '';
      // The part not typed yet is laid out invisibly, so the lines never re-wrap while typing.
      await page.setContent(`<style>${recipe.css}</style><div class="q"><span>${esc(shown)}</span>${cursor}<span style="visibility:hidden">${recipe.mode === 'word' ? ' ' : ''}${esc(rest)}</span></div>`);
      await page.evaluate(() => document.fonts.ready);
      const file = path.join(dir, `f${String(i).padStart(3, '0')}.png`);
      await page.screenshot({ path: file, omitBackground: true });
      list += `file '${file}'\nduration ${i === units.length ? 12 : recipe.step}\n`;
    }
    list += `file '${path.join(dir, `f${String(units.length).padStart(3, '0')}.png`)}'\n`;
  } finally {
    await page.close().catch(() => {});
  }
  const typing = units.length * recipe.step;
  fs.writeFileSync(path.join(dir, 'list.txt'), list);
  fs.writeFileSync(metaFile, JSON.stringify({ typing })); // last: a half-drawn quote is never taken for a whole one
  return { list: path.join(dir, 'list.txt'), typing };
}

/** The files a quote goes on: the finished videos when the flow makes them before this step, else the clip. */
async function targetsOf(ctx, code) {
  const at = ctx.project.flow.findIndex((inst) => inst.key === ctx.key);
  const madeBefore = ctx.project.flow.slice(0, at).some((inst) => inst.step === 'make');
  if (madeBefore) {
    // A video made for a song longer than the reel has a part after the reel ends: that is where the closing quote goes.
    return ctx.studio.db
      .q("SELECT r.id, r.output, r.mode, r.out_duration AS total, re.duration AS reel FROM renders r JOIN reels re ON re.id = r.reel_id WHERE r.status = 'done' AND r.output IS NOT NULL AND re.project_id = ? AND re.code = ? ORDER BY r.id")
      .all(ctx.pid, code)
      .map((row) => ({ renderId: row.id, file: path.join(ctx.studio.outputDir, row.output), after: row.mode === 'extend' && row.total > row.reel ? { start: row.reel, seconds: row.total - row.reel } : null }))
      .filter((target) => fs.existsSync(target.file));
  }
  return []; // edited videos are made from the videos made with the song
}

async function compose({ source, target, frames, recipe, info, closing = null }) {
  const width = info.width - (info.width % 2);
  const height = info.height - (info.height % 2);
  const length = media.reelLength(info);
  const end = length < 2.5 ? length * 0.6 : clamp(0.3 + frames.typing + recipe.hold, 1.2, length - 0.4);
  const fc = [
    // While the quote is on screen the picture is softened, so the reel's own text and logos cannot collide with it.
    `[0:v]setsar=1[b0]`,
    `[b0]boxblur=luma_radius=12:luma_power=2:chroma_radius=6:chroma_power=2:enable='lt(t,${end.toFixed(2)})'[b]`,
    `[2:v]format=rgba,colorchannelmixer=aa=${recipe.dim},fade=t=out:st=${Math.max(0, end - 0.5).toFixed(2)}:d=0.5:alpha=1[dim]`,
    `[b][dim]overlay=0:0:enable='lt(t,${end.toFixed(2)})'[c]`,
    `[1:v]format=rgba,scale=${width}:${height},setpts=PTS+0.3/TB[q]`,
    `[c][q]overlay=0:0:enable='between(t,0.3,${end.toFixed(2)})'[${closing ? 'h' : 'v'}]`,
    ...(closing
      ? [
          // After the reel ends: dim what the song plays over, then the closing words come in.
          `[h]drawbox=x=0:y=0:w=iw:h=ih:color=black@${END.dim}:t=fill:enable='gte(t,${Math.max(0, closing.start - 0.3).toFixed(2)})'[d]`,
          `[3:v]format=rgba,scale=${width}:${height},setpts=PTS+${(closing.start + 0.25).toFixed(2)}/TB[e]`,
          `[d][e]overlay=0:0:enable='gte(t,${(closing.start + 0.25).toFixed(2)})'[v]`,
        ]
      : []),
  ].join(';');
  await media.ffmpeg([
    '-i', source,
    '-f', 'concat', '-safe', '0', '-i', frames.list,
    '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=30:d=${(length + 1).toFixed(2)}`,
    ...(closing ? ['-f', 'concat', '-safe', '0', '-i', closing.frames.list] : []),
    '-filter_complex', fc,
    '-map', '[v]', '-map', '0:a?', '-t', length.toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'copy', '-movflags', '+faststart', '-f', 'mp4', target,
  ]);
}

/**
 * Edits these reels: one video per editing style (typed, words), each its own file next to the made
 * video, which is never changed. Returns { pass, reject }.
 *   again   : draw them again with the next quotes (without it, a video that is already edited is left alone)
 *   only    : variants to redo (their ids); each keeps its own style
 *   text / endText : words typed in for those variants
 */
async function apply(ctx, codes, { again = false, only = null, text: chosenText = '', endText: chosenEnd = '' } = {}) {
  const config = ctx.config;
  const typedText = String(chosenText || '').replace(/\s+/g, ' ').trim();
  if (typedText.length > 160) throw new UserError('Keep the quote under 160 characters.');
  const typedEnd = String(chosenEnd || '').replace(/\s+/g, ' ').trim();
  if (typedEnd.length > 90) throw new UserError('Keep the closing quote under 90 characters.');
  const recipes = Object.keys(RECIPES).filter((id) => config[id]);
  const quotes = String(config.quotes || '').split('\n').map((line) => line.trim()).filter(Boolean);
  const endQuotes = config.endQuote === false ? [] : String(config.endQuotes || END_BANK.join('\n')).split('\n').map((line) => line.trim()).filter(Boolean);
  if (!recipes.length) throw new UserError('Pick at least one style for the quote.');
  if (!quotes.length && !typedText) throw new UserError('Add at least one quote.');
  const { db, dataDir, outputDir } = ctx.studio;
  const redo = only ? new Set(only.map(Number)) : null;
  const pass = [];
  const reject = [];
  let browser = null;
  try {
    for (const code of codes) {
      const targets = await targetsOf(ctx, code);
      if (!targets.length) {
        reject.push({ code, reason: 'There is no video to put the quote on' });
        continue;
      }
      const seed = parseInt(sha(code).slice(0, 8), 16);
      try {
        for (const target of targets) {
          const have = new Map(db.q('SELECT * FROM variants WHERE render_id = ?').all(target.renderId).map((v) => [v.recipe, v]));
          // One edited video per reel and style, whatever video it was made from: a reel already edited this way is left alone.
          const editedElsewhere = new Set(db.q('SELECT recipe FROM variants WHERE project_id = ? AND code = ? AND render_id != ?').all(ctx.pid, code, target.renderId).map((v) => v.recipe));
          const info = await media.probe(target.file);
          for (const [k, recipeId] of recipes.entries()) {
            const row = have.get(recipeId);
            if (redo && !(row && redo.has(row.id))) continue;
            if (!row && editedElsewhere.has(recipeId)) continue;
            const current = row && fs.existsSync(path.join(outputDir, row.file)) && fs.statSync(target.file).mtimeMs <= row.at + 50;
            if (row && current && !again && !redo) continue; // already edited, and the video has not been made again since
            const n = row ? row.n : 0;
            // The words: typed in, or the next from the list; each style gets its own line.
            let pick = (seed + n + k) % Math.max(1, quotes.length);
            // Never the line this reel's other style already uses, whatever the counts are.
            const others = new Set([...have.values()].filter((v) => v.recipe !== recipeId).map((v) => v.quote));
            for (let tries = 0; !typedText && others.has(quotes[pick]) && tries < quotes.length; tries += 1) pick = (pick + 1) % quotes.length;
            const text = typedText || quotes[pick];
            let closing = null;
            let usedEnd = null;
            if (target.after && (typedEnd || endQuotes.length)) {
              const room = (t) => wordsIn(t) * END.step + 1.2 <= target.after.seconds - 0.25;
              const pool = typedEnd ? [typedEnd] : endQuotes.filter(room);
              const endText = typedEnd || (pool.length ? pool[(seed + n + k + 3) % pool.length] : null);
              if (typedEnd && !room(typedEnd)) throw new UserError(`The closing quote is too long for the ${target.after.seconds.toFixed(0)} seconds after the reel ends.`);
              if (endText) {
                browser = browser || (await require('playwright').chromium.launch({ channel: 'chrome', chromiumSandbox: true, headless: true }));
                closing = { start: target.after.start, frames: await framesFor(browser, 'end', endText, path.join(dataDir, 'quotes')) };
                usedEnd = endText;
              }
            }
            browser = browser || (await require('playwright').chromium.launch({ channel: 'chrome', chromiumSandbox: true, headless: true }));
            const frames = await framesFor(browser, recipeId, text, path.join(dataDir, 'quotes'));
            const rel = path.join(path.dirname(path.relative(outputDir, target.file)), 'variants', `${path.basename(target.file, path.extname(target.file))}__${recipeId}.mp4`);
            const out = path.join(outputDir, rel);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            const tmp = path.join(path.dirname(out), `.quote-${process.pid}-${Date.now()}.mp4`);
            try {
              await compose({ source: target.file, target: tmp, frames, recipe: RECIPES[recipeId], info, closing });
              fs.renameSync(tmp, out);
            } finally {
              fs.rmSync(tmp, { force: true });
            }
            have.set(recipeId, { ...(row || {}), recipe: recipeId, quote: text, n: n + 1 });
            db.q('INSERT INTO variants (project_id, code, render_id, recipe, quote, end_quote, n, file, at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(render_id, recipe) DO UPDATE SET quote=excluded.quote, end_quote=excluded.end_quote, n=excluded.n, file=excluded.file, at=excluded.at')
              .run(ctx.pid, code, target.renderId, recipeId, text, usedEnd, n + 1, rel.split(path.sep).join('/'), Date.now());
            if (row && row.file !== rel.split(path.sep).join('/')) fs.rmSync(inside(outputDir, row.file), { force: true }); // the old file of this style
          }
        }
        pass.push(code);
      } catch (err) {
        if (err instanceof UserError) throw err;
        reject.push({ code, reason: `Adding the quote failed: ${String(err.message).split('\n')[0]}` });
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return { pass, reject };
}

/** Throws one variant away: its file and its row. Returns the reel's code, and how many variants it has left. */
function discard(ctx, id) {
  const { db, outputDir } = ctx.studio;
  const row = db.q('SELECT * FROM variants WHERE id = ? AND project_id = ?').get(Number(id), ctx.pid);
  if (!row) throw new UserError('That edited video is not in this project.');
  const file = inside(outputDir, row.file);
  // The rows go first, in one step (a waiting post of this video is cancelled; one that went out keeps its record); the file after.
  tx(db, () => {
    dropWaitingPosts(db, 'variant_id = ?', [row.id]);
    db.q('DELETE FROM variants WHERE id = ?').run(row.id);
  });
  fs.rmSync(file, { force: true });
  return { code: row.code, left: db.q('SELECT COUNT(*) AS n FROM variants WHERE project_id = ? AND code = ?').get(ctx.pid, row.code).n };
}

/** { code: caption } for the project: what is written under each reel when it is posted. */
function captions(db, pid) {
  const out = {};
  for (const row of db.q('SELECT code, caption FROM captions WHERE project_id = ?').all(pid)) out[row.code] = row.caption;
  return out;
}

/** Writes a reel's caption (an empty one takes it away). */
function setCaption(db, pid, code, text) {
  const caption = String(text || '').trim().slice(0, 2200); // Instagram's own limit
  if (!caption) return db.q('DELETE FROM captions WHERE project_id = ? AND code = ?').run(pid, code);
  db.q('INSERT INTO captions (project_id, code, caption) VALUES (?,?,?) ON CONFLICT(project_id, code) DO UPDATE SET caption = excluded.caption').run(pid, code, caption);
}

/** The edited videos of the project, newest first: what the Board shows as cards. */
function list(db, pid) {
  return db.q('SELECT id, code, render_id AS renderId, recipe, quote, end_quote AS endQuote, n, file, at FROM variants WHERE project_id = ? AND render_id IN (SELECT id FROM renders WHERE status = \'done\') ORDER BY id').all(pid);
}

module.exports = { RECIPES, BANK, END_BANK, apply, discard, list, captions, setCaption, internals: { framesFor, compose, STYLES, END } };
