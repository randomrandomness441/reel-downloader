'use strict';

/*
 * The steps the app ships with. Each is a few lines that hand over to the code that already
 * does the work, through `ctx` (what the server offers a step). A new step is another
 * `define({...})` here or anywhere else that is loaded before the flow runs.
 *
 * ctx: { pid, project, key, config, store, studio, search(job), download(codes), fileOf(code),
 *        accountCount(), postBatch(job), schedulePosts(job, opts) }
 */

const { define } = require('./steps');
const { UserError } = require('../studio/worker');

const marks = (n) => Array.from({ length: n }, () => '?').join(',');
const hasStep = (ctx, id) => ctx.project.flow.some((inst) => inst.step === id);
const needStudio = (ctx) => {
  if (!ctx.studio) throw new UserError('The studio is off.');
};
const needAccount = (ctx) => {
  if (!ctx.accountCount()) throw new UserError('Add an Instagram account first (Accounts, in the sidebar).');
};

/** What to hand the poster for these reels: their finished videos when the flow makes them, else the clips themselves. */
function postItems(ctx, codes, { everyVariant = false } = {}) {
  if (!hasStep(ctx, 'make')) return { clips: codes.map((code) => ({ projectId: ctx.pid, code })) };
  // A flow that edits: what goes out is the edited videos (the page names the ones you ticked), else all of a reel's.
  if (hasStep(ctx, 'quote')) {
    const only = !everyVariant && Array.isArray(ctx.variantIds) ? new Set(ctx.variantIds.map(Number)) : null;
    const all = ctx.studio.db
      .q(`SELECT id FROM variants WHERE project_id=? AND code IN (${marks(codes.length)}) AND render_id IN (SELECT id FROM renders WHERE status='done')`)
      .all(ctx.pid, ...codes)
      .map((row) => row.id);
    // Only when a reel has no edited videos at all does its plain video go out; never because none of the ticked ones matched.
    if (all.length) return { variants: all.filter((id) => !only || only.has(id)) };
  }
  // The page may name the very videos (the song in front); otherwise every finished video of these reels.
  const only = Array.isArray(ctx.renderIds) ? new Set(ctx.renderIds.map(Number)) : null;
  const renderIds = ctx.studio.db
    .q(`SELECT r.id FROM renders r JOIN reels re ON re.id = r.reel_id WHERE r.status='done' AND re.project_id=? AND re.code IN (${marks(codes.length)})`)
    .all(ctx.pid, ...codes)
    .map((row) => row.id)
    .filter((id) => !only || only.has(id));
  return { renderIds };
}

define({
  id: 'find',
  label: 'Find reels',
  verb: 'find',
  group: 'find',
  blurb: 'Search Instagram hashtags for reels with enough views.',
  needs: null,
  gives: 'link',
  gate: 'manual',
  lane: 'browser',
  config: [
    { key: 'hashtags', label: 'Hashtags', type: 'text', default: '', hint: 'Separated by spaces or commas, searched one after another.' },
    { key: 'minViews', label: 'At least this many views', type: 'number', default: 100000, min: 0 },
    { key: 'target', label: 'Stop after this many good reels', type: 'number', default: 50, min: 1 },
    { key: 'maxScrolls', label: 'Scroll at most', type: 'number', default: 80, min: 1 },
    { key: 'maxReels', label: 'Look at most this many reels', type: 'number', default: 400, min: 1 },
    { key: 'maxLookups', label: 'Check at most this many view counts', type: 'number', default: 300, min: 0 },
  ],
  async check(ctx) {
    if (!String(ctx.config.hashtags || '').trim()) throw new UserError('Type at least one hashtag.');
  },
  async run(ctx) {
    const job = { ...ctx.config, hashtags: ctx.config.hashtags };
    await ctx.search(job);
    const tags = new Set(String(job.hashtags).toLowerCase().split(/[\s,#]+/).filter(Boolean));
    return ctx.store.list().filter((reel) => reel.hashtags.some((tag) => tags.has(tag))).map((reel) => reel.code);
  },
});

define({
  id: 'download',
  label: 'Download',
  verb: 'download',
  group: 'find',
  blurb: 'Save the reels to this computer.',
  needs: 'link',
  gives: 'file',
  gate: 'manual',
  lane: 'net',
  async run(ctx, codes) {
    await ctx.download(codes);
    return codes.filter((code) => ctx.store.get(code)?.status === 'downloaded');
  },
});

define({
  id: 'folder',
  label: 'Your own clips',
  verb: 'look for clips',
  group: 'find',
  blurb: 'Use videos you drop into this project’s folder.',
  needs: null,
  gives: 'file',
  gate: 'manual',
  async run(ctx, codes) {
    needStudio(ctx);
    await ctx.studio.ingest();
    return codes;
  },
});

define({
  id: 'validate',
  label: 'Check clips',
  verb: 'check',
  group: 'prepare',
  blurb: 'Turn away clips that are too short, too long, not vertical or too small.',
  needs: 'file',
  gives: 'file',
  gate: 'auto',
  config: [
    { key: 'minSeconds', label: 'At least (seconds)', type: 'number', default: 5, min: 0 },
    { key: 'maxSeconds', label: 'At most (seconds)', type: 'number', default: 90, min: 1 },
    { key: 'vertical', label: 'Vertical only', type: 'bool', default: true },
    { key: 'minHeight', label: 'At least this tall (pixels)', type: 'number', default: 720, min: 0 },
  ],
  async run(ctx, codes) {
    const media = require('../studio/media');
    const { minSeconds, maxSeconds, vertical, minHeight } = ctx.config;
    const pass = [];
    const reject = [];
    for (const code of codes) {
      const file = await ctx.fileOf(code);
      const info = file ? await media.probe(file).catch(() => null) : null;
      if (!info || !info.hasVideo) {
        reject.push({ code, reason: 'The clip could not be read' });
        continue;
      }
      const seconds = media.reelLength(info);
      let reason = null;
      if (seconds < minSeconds) reason = `Too short: ${seconds.toFixed(0)}s, wanted at least ${minSeconds}s`;
      else if (seconds > maxSeconds) reason = `Too long: ${seconds.toFixed(0)}s, wanted at most ${maxSeconds}s`;
      else if (vertical && info.width >= info.height) reason = `Not vertical: ${info.width}×${info.height}`;
      else if (info.height < minHeight) reason = `Too small: ${info.height}px tall, wanted at least ${minHeight}px`;
      if (reason) reject.push({ code, reason });
      else pass.push(code);
    }
    return { pass, reject };
  },
});

define({
  id: 'approve',
  label: 'Approve',
  verb: 'approve',
  group: 'prepare',
  blurb: 'Look at each edited video and pick the ones that go on.',
  needs: ['file', 'video'],
  gives: null,
  gate: 'manual',
  async run(ctx, codes) {
    return codes; // the choosing is the click that starts this step
  },
});

define({
  id: 'trim',
  label: 'Trim',
  verb: 'trim',
  group: 'prepare',
  blurb: 'Cut seconds off the start or end, and crop to vertical. The original is kept.',
  needs: 'file',
  gives: 'file',
  gate: 'auto',
  config: [
    { key: 'cutStart', label: 'Cut from the start (seconds)', type: 'number', default: 0, min: 0, max: 60 },
    { key: 'cutEnd', label: 'Cut from the end (seconds)', type: 'number', default: 0, min: 0, max: 60 },
    { key: 'crop', label: 'Crop to vertical 9:16', type: 'bool', default: false },
  ],
  async run(ctx, codes) {
    const fs = require('node:fs');
    const path = require('node:path');
    const media = require('../studio/media');
    const { cutStart, cutEnd, crop } = ctx.config;
    const pass = [];
    const reject = [];
    for (const code of codes) {
      const file = await ctx.fileOf(code);
      const info = file ? await media.probe(file).catch(() => null) : null;
      const ext = file ? path.extname(file).toLowerCase() : '';
      const format = { '.mp4': 'mp4', '.mov': 'mov', '.mkv': 'matroska' }[ext];
      if (!info || !format) {
        reject.push({ code, reason: info ? `${ext || 'This'} clips cannot be trimmed here` : 'The clip could not be read' });
        continue;
      }
      const length = media.reelLength(info) - cutStart - cutEnd;
      if (length < 1) {
        reject.push({ code, reason: `Nothing left after cutting ${cutStart + cutEnd}s from a ${media.reelLength(info).toFixed(0)}s clip` });
        continue;
      }
      // The original goes to originals/; the trimmed copy takes its name, so the reel stays the same reel.
      const keep = path.join(path.dirname(file), 'originals');
      fs.mkdirSync(keep, { recursive: true });
      const backup = path.join(keep, path.basename(file));
      if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
      const tmp = path.join(path.dirname(file), `.trim-${process.pid}-${Date.now()}${ext}`);
      const filters = crop ? ['-vf', "crop='min(iw,ih*9/16)':'min(ih,iw*16/9)'"] : [];
      try {
        await media.ffmpeg(['-ss', String(cutStart), '-i', backup, '-t', String(length), ...filters, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-movflags', '+faststart', '-f', format, tmp]);
        fs.renameSync(tmp, file);
        pass.push(code);
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        reject.push({ code, reason: `Trimming failed: ${String(err.message).split('\n')[0]}` });
      }
    }
    if (pass.length && ctx.studio) await ctx.studio.ingest(); // the studio sees the new file at once
    return { pass, reject };
  },
});

define({
  id: 'make',
  label: 'Make with the song',
  verb: 'make',
  group: 'make',
  blurb: 'Puts your song under each ticked reel.',
  needs: 'file',
  gives: 'video',
  gate: 'auto',
  lane: 'cpu',
  config: [
    { key: 'cutLong', label: 'A reel longer than the song is cut to the song', type: 'bool', default: false, hint: 'Off: a reel more than 3 seconds longer than the song is turned away as too long.' },
  ],
  async check(ctx) {
    needStudio(ctx);
    if (!ctx.studio.songCount(ctx.pid)) throw new UserError('Add a song first: pick an audio file in this project’s Assets.');
  },
  async run(ctx, codes) {
    // The videos take a while: each reel is marked done, and the steps after this carry on, as its first video finishes.
    // A reel that already has a finished video has nothing to wait for: it goes straight on to the next step.
    const made = new Set(
      ctx.studio.db
        .q(`SELECT DISTINCT re.code FROM renders r JOIN reels re ON re.id=r.reel_id WHERE re.project_id=? AND r.status='done' AND r.output IS NOT NULL AND re.code IN (${marks(codes.length)})`)
        .all(ctx.pid, ...codes)
        .map((row) => row.code),
    );
    const waiting = codes.filter((code) => !made.has(code));
    if (waiting.length) await ctx.studio.queueCodes(waiting, ctx.pid);
    return { pass: codes.filter((code) => made.has(code)) };
  },
});

define({
  id: 'quote',
  label: 'Add a quote',
  verb: 'quote',
  group: 'prepare',
  blurb: 'Dim the first seconds and type a quote over them. Re-edit tries the next style and quote; the original is kept.',
  needs: ['video', 'file'],
  gives: null,
  gate: 'auto',
  config: [
    { key: 'typed', label: 'Typed, over dimmed footage', type: 'bool', default: true },
    { key: 'words', label: 'Words coming in one by one', type: 'bool', default: true },
    { key: 'quotes', label: 'Quotes (one per line)', type: 'longtext', default: require('../studio/quote').BANK.join('\n') },
    { key: 'endQuote', label: 'A closing quote when the song plays on after the reel ends', type: 'bool', default: true },
    { key: 'endQuotes', label: 'Closing quotes (one per line)', type: 'longtext', default: require('../studio/quote').END_BANK.join('\n') },
  ],
  async check(ctx) {
    needStudio(ctx);
    if (!ctx.config.typed && !ctx.config.words) throw new UserError('Pick at least one style for the quote.');
    if (!String(ctx.config.quotes || '').trim()) throw new UserError('Add at least one quote.');
  },
  async run(ctx, codes) {
    return require('../studio/quote').apply(ctx, codes);
  },
});

define({
  id: 'schedule',
  label: 'Schedule posts',
  verb: 'schedule',
  group: 'publish',
  blurb: 'Space posts out: a time on an account for each, instead of all at once.',
  needs: ['video', 'file'],
  gives: null,
  gate: 'auto',
  config: [
    { key: 'everyMinutes', label: 'At least this many minutes apart, per account', type: 'number', default: 60, min: 1 },
    { key: 'perDay', label: 'Most posts per account per day', type: 'number', default: 3, min: 1 },
    { key: 'accounts', label: 'Accounts to use', type: 'accounts', default: [], hint: 'None ticked means all of them.' },
    { key: 'caption', label: 'Caption', type: 'longtext', default: '' },
  ],
  async check(ctx) {
    needStudio(ctx);
    needAccount(ctx);
  },
  async run(ctx, codes) {
    const items = postItems(ctx, codes);
    if (!(items.renderIds || items.clips).length) return { pass: [] };
    const { everyMinutes, perDay, accounts, caption } = ctx.config;
    ctx.schedulePosts({ ...items, accounts, caption }, { everyMinutes, perDay });
    return codes;
  },
});

define({
  id: 'post',
  label: 'Post to accounts',
  verb: 'post',
  group: 'publish',
  blurb: 'Post to your Instagram accounts, round and round.',
  needs: ['video', 'file'],
  gives: 'posted',
  gate: 'manual',
  lane: 'post',
  config: [
    { key: 'oneAccount', label: 'Each video goes to one account, taking turns', type: 'bool', default: true, hint: 'Always so: a video is posted once, never to a second account, and a reel\'s two versions never go to the same account.' },
    { key: 'accounts', label: 'Accounts to use', type: 'accounts', default: [], hint: 'None ticked means all of them.' },
    { key: 'caption', label: 'Caption', type: 'longtext', default: '', hint: 'Written under every video. Empty: the quote on the video is used.' },
    { key: 'gapMinMinutes', label: 'Least minutes between two posts on one account', type: 'number', default: 2, min: 0 },
    { key: 'gapMaxMinutes', label: 'Most minutes between two posts on one account', type: 'number', default: 3, min: 0, hint: 'Each wait is a random time between the two.' },
    { key: 'tags', label: 'Hashtags on every post', type: 'text', default: '#rihaayi #reels #aura', hint: "The original reel's own hashtags are added after these." },
    { key: 'credit', label: 'Credit line', type: 'longtext', default: 'Song: Rihaayi by Viswajit Chauhan\nhttps://www.youtube.com/watch?v=tQEJ92p1MC4', hint: 'Added under the caption. "Video: @creator" follows it.' },
  ],
  async check(ctx) {
    needStudio(ctx);
    needAccount(ctx);
  },
  async run(ctx, codes) {
    // Posts a step before already gave a time to are left for their time.
    const waiting = new Set(
      ctx.studio.db
        .q(`SELECT DISTINCT code FROM posts WHERE project_id=? AND status='scheduled' AND code IN (${marks(codes.length)})`)
        .all(ctx.pid, ...codes)
        .map((row) => row.code),
    );
    const live = codes.filter((code) => !waiting.has(code));
    if (!live.length) return codes;
    // A reel goes to one account at a time, round and round; it is done with this step once every account has had it.
    const accounts = ctx.accountsFor(ctx.config.accounts);
    const had = ctx.coverage(postItems(ctx, live), accounts);
    // A reel is done with posting once each of its edited videos has gone to an account, not only the one you picked.
    const whole = (codes) => postItems(ctx, codes, { everyVariant: true });
    const need = Math.min(1, accounts.length); // each video is posted once: done when every video of the reel has gone to an account
    const todo = live.filter((code) => (had.get(code) ?? 0) < need);
    const items = postItems(ctx, todo);
    if (todo.length && (items.variants || items.renderIds || items.clips).length) {
      ctx.postBatch({ ...items, accounts: ctx.config.accounts, caption: ctx.caption ?? ctx.config.caption, describe: { tags: ctx.config.tags, credit: ctx.config.credit }, gap: { min: ctx.config.gapMinMinutes, max: ctx.config.gapMaxMinutes } });
    }
    const after = ctx.coverage(whole(live), accounts);
    return codes.filter((code) => waiting.has(code) || (after.get(code) ?? 0) >= need);
  },
});
