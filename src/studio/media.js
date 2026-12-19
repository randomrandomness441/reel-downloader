'use strict';

/*
 * Everything that touches audio and video: probing, voice separation, the timing
 * rule, lyric timing, lyric cards, and the render itself.
 *
 * A render is built in steps inside its own work folder:
 *   reel.mp4   the reel at 1080x1920/30fps (photo background behind non-vertical reels)
 *   ext.mp4    photos with a slow zoom and the lyrics on top (only when the song is longer)
 *   mix.wav    voice + song, the song ducked under the voice
 *   final      reel → crossfade → ext, two-pass loudness, fades, H.264 + AAC
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const W = 1080;
const H = 1920;
const FPS = 30;
const XFADE = 0.5; // seconds of crossfade from the reel into the photos
const LIMIT_LONGER_REEL = 3; // a reel may be at most this much longer than the song part
const EXACT_WINDOW = 1; // closer than this counts as the same length
const SUNG_ACTIVITY = 0.7; // a voice track busier than this may be singing, not talking
const BASS_DB = 6; // extra bass for every song, as a low shelf around 120 Hz

class Cancelled extends Error {}

/* ---------- processes ---------- */

const children = new Set();

/**
 * Runs a program in its own process group so it and everything it starts can be
 * killed. Resolves with { out, err }.
 */
function run(cmd, args, { signal, timeout = 20 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Cancelled('cancelled'));
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    children.add(child);
    let out = '';
    let err = '';
    let reason = null;
    const kill = (why) => {
      reason = why;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => kill('timeout'), timeout);
    const onAbort = () => kill('cancelled');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => {
      err += d;
      if (err.length > 200000) err = err.slice(-100000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      children.delete(child);
      reject(e.code === 'ENOENT' ? new Error(`${cmd} is not installed (see README, "Studio")`) : e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      children.delete(child);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (reason === 'cancelled') return reject(new Cancelled('cancelled'));
      if (reason === 'timeout') return reject(new Error(`${path.basename(cmd)} took too long and was stopped`));
      if (code !== 0) {
        const tail = err.trim().split('\n').filter(Boolean).slice(-3).join(' | ');
        return reject(new Error(`${path.basename(cmd)} failed: ${tail || `exit ${code}`}`));
      }
      resolve({ out, err });
    });
  });
}

function killAll() {
  for (const child of children) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

const ffmpeg = (args, opts) => run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-v', 'error', ...args], opts);

/* ---------- probing ---------- */

async function probe(file, opts) {
  const { out } = await run(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,duration,width,height:stream_side_data=rotation', '-of', 'json', file],
    opts,
  );
  const info = JSON.parse(out);
  const streams = info.streams || [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  let width = video ? video.width : null;
  let height = video ? video.height : null;
  const rotation = video && video.side_data_list ? Number((video.side_data_list.find((d) => d.rotation != null) || {}).rotation) : 0;
  if (Math.abs(rotation) === 90 || Math.abs(rotation) === 270) [width, height] = [height, width];
  const num = (v) => (Number(v) > 0 ? Number(v) : null);
  return {
    format: num(info.format && info.format.duration),
    video: video ? num(video.duration) : null,
    audio: audio ? num(audio.duration) : null,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    acodec: audio ? audio.codec_name || null : null,
    width,
    height,
  };
}

/** A reel's length: its picture, which is what the viewer sees. */
const reelLength = (p) => p.video || p.format;
/** A song's length: its audio stream. */
const songLength = (p) => p.audio || p.format;

/* ---------- voice separation ---------- */

/** Keeps only the voice of a video. Writes vocals.wav to `dest`. */
async function separateVoice(source, dest, workDir, { signal, log = () => {} } = {}) {
  fs.mkdirSync(workDir, { recursive: true });
  const wav = path.join(workDir, 'input.wav');
  await ffmpeg(['-i', source, '-vn', '-ac', '2', '-ar', '44100', wav], { signal });
  const demucs = process.env.DEMUCS || 'demucs';
  const model = process.env.DEMUCS_MODEL || 'htdemucs';
  const base = ['-n', model, '--two-stems=vocals', '-o', workDir, wav];
  const timeout = 30 * 60 * 1000;
  const gpu = process.platform === 'darwin' && process.arch === 'arm64';
  try {
    await run(demucs, ['-d', gpu ? 'mps' : 'cpu', ...base], { signal, timeout });
  } catch (err) {
    if (!gpu || err instanceof Cancelled || /not installed/.test(err.message)) throw err;
    log('GPU separation failed, retrying on the CPU');
    await run(demucs, ['-d', 'cpu', ...base], { signal, timeout });
  }
  const produced = path.join(workDir, model, 'input', 'vocals.wav');
  if (!fs.existsSync(produced)) throw new Error('Demucs finished without writing vocals.wav');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(produced, `${dest}.tmp`);
  fs.renameSync(`${dest}.tmp`, dest);
  fs.rmSync(workDir, { recursive: true, force: true });
}

/** Share of the voice track that is not silent: near 1 often means singing. */
async function voiceActivity(vocals, duration, opts) {
  const { err } = await run('ffmpeg', ['-hide_banner', '-nostdin', '-i', vocals, '-af', 'silencedetect=noise=-30dB:d=0.3', '-f', 'null', '-'], opts);
  let silent = 0;
  for (const m of err.matchAll(/silence_duration: ([\d.]+)/g)) silent += Number(m[1]);
  // A silence still running at the end has a start but no duration.
  const starts = [...err.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...err.matchAll(/silence_end: ([\d.]+)/g)].length;
  if (starts.length > ends) silent += Math.max(0, duration - starts[starts.length - 1]);
  return Math.max(0, Math.min(1, 1 - silent / duration));
}

/* ---------- the timing rule ---------- */

/**
 * How one reel and one song part fit together. R = reel length, S = song part length.
 *   S ≥ R + 1s        extend: the whole song; photos and lyrics fill S − R
 *   |S − R| < 1s      exact:  the shorter of the two
 *   R − S ≤ 3s        trim:   the reel is cut to the song (any longer reel too, when `cutLong` is on)
 *   otherwise         skip
 */
function planTiming(reelSecs, songSecs, startOffset = 0, { cutLong = false } = {}) {
  const S = songSecs - startOffset;
  const R = reelSecs;
  if (!(R > 1)) return { status: 'skipped', reason: 'the reel is too short' };
  if (!(S > 1)) return { status: 'skipped', reason: 'the start offset leaves less than a second of the song' };
  if (S >= R + EXACT_WINDOW) return { status: 'pending', mode: 'extend', duration: S, reelPart: R };
  if (Math.abs(S - R) < EXACT_WINDOW) {
    const d = Math.min(R, S);
    return { status: 'pending', mode: 'exact', duration: d, reelPart: d };
  }
  if (cutLong || R - S <= LIMIT_LONGER_REEL) return { status: 'pending', mode: 'trim', duration: S, reelPart: S };
  return {
    status: 'skipped',
    reason: `the reel is ${(R - S).toFixed(1)}s longer than the song part (limit ${LIMIT_LONGER_REEL}s)`,
  };
}

/* ---------- lyrics ---------- */

/** Reads pasted lyrics. Lines may start with LRC time stamps like [00:31.20]. */
function parseLyrics(text) {
  const timed = [];
  const plain = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,2}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    const words = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (stamps.length) {
      for (const s of stamps) timed.push({ t: Number(s[1]) * 60 + Number(s[2].replace(':', '.')), text: words });
    } else if (words && !/^\[[a-z]+:/i.test(raw.trim())) {
      plain.push(words);
    }
  }
  timed.sort((a, b) => a.t - b.t);
  return { timed, plain };
}

/**
 * Which lines show when, in output seconds, during the extension [from, to].
 * Timed lines are relative to the song file, so the start offset is subtracted.
 * A line already playing when the reel ends carries on. Each line shows until the
 * next one, kept between 1.5 and 6 seconds.
 */
function scheduleLyrics(text, startOffset, from, to) {
  const { timed, plain } = parseLyrics(text);
  const out = [];
  if (timed.length) {
    const lines = timed.map((l) => ({ t: l.t - startOffset, text: l.text }));
    for (let i = 0; i < lines.length; i += 1) {
      const next = i + 1 < lines.length ? lines[i + 1].t : to;
      let a = Math.max(lines[i].t, from);
      let b = Math.min(next, lines[i].t + 6, to);
      if (!lines[i].text || b <= from || a >= to) continue;
      if (b - a < 1.5) b = Math.min(to, Math.max(b, a + 1.5), next > a ? Math.max(next, a + 0.6) : to);
      if (b - a >= 0.6) out.push({ a, b, text: lines[i].text });
    }
  } else if (plain.length) {
    const span = to - from - 0.3;
    const n = Math.min(plain.length, Math.max(1, Math.floor(span / 1.5)));
    const slot = span / n;
    for (let i = 0; i < n; i += 1) out.push({ a: from + i * slot, b: from + (i + 1) * slot - 0.1, text: plain[i] });
  }
  return out;
}

/* ---------- the part of a song (End at) ---------- */

// A slice keeps its song's format when it can: WAV, MP3 and M4A. Any other format is saved as WAV.
const KEEP_EXT = new Set(['.wav', '.mp3', '.m4a']);

/** The extension a song's slice is saved with. */
const sliceExt = (ext) => (KEEP_EXT.has(ext.toLowerCase()) ? ext.toLowerCase() : '.wav');

/**
 * Cuts seconds [start, end] of a song into `dest`; the source is only read. How it is cut:
 *   MP3, M4A in and out   copied (-c copy). The cut lands on a frame, about 25 ms; no re-encoding.
 *   WAV in and out        written again as the same PCM format. Copying WAV cuts on 16 KB packets (about 40 ms
 *                         out), so the samples are rewritten instead: the cut is exact and nothing is lossy.
 *   anything else         decoded once and written as WAV.
 * Checks the length that came out.
 */
async function cutSong(source, dest, { start, end }, opts) {
  const ext = path.extname(source).toLowerCase();
  const same = path.extname(dest).toLowerCase() === ext;
  let codec;
  if (same && (ext === '.mp3' || ext === '.m4a')) codec = ['-c:a', 'copy'];
  else if (same && ext === '.wav') {
    const { acodec } = await probe(source, opts);
    codec = ['-c:a', acodec && acodec.startsWith('pcm_') ? acodec : 'pcm_s16le'];
  } else codec = ['-c:a', 'pcm_s16le'];
  await ffmpeg(['-ss', f3(start), '-i', source, '-t', f3(end - start), '-vn', ...codec, dest], opts);
  const got = songLength(await probe(dest, opts));
  if (!(Math.abs(got - (end - start)) < 0.5)) throw new Error(`The cut came out ${got ? got.toFixed(1) : 'empty'} s long, not ${(end - start).toFixed(1)} s`);
}

/* ---------- randomness ---------- */

/** Small seeded generator, so a render can be made again the same way. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ---------- lyric cards (headless Chrome, since this ffmpeg cannot draw text) ---------- */

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function renderLyricCards(lines, dir) {
  if (!lines.length) return [];
  const { chromium } = require('playwright');
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true, headless: true });
  } catch {
    browser = await chromium.launch({ chromiumSandbox: true, headless: true });
  }
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H } });
    const files = [];
    for (let i = 0; i < lines.length; i += 1) {
      const text = lines[i].text;
      const size = text.length > 60 ? 58 : text.length > 32 ? 68 : 80;
      await page.setContent(`<!doctype html><html><head><style>
        html,body{margin:0;width:${W}px;height:${H}px;background:transparent}
        .l{position:absolute;left:90px;right:90px;top:1180px;color:#fff;text-align:center;
           font:800 ${size}px/1.15 -apple-system,"Helvetica Neue",Arial,sans-serif;letter-spacing:-0.5px;
           text-shadow:0 2px 6px rgba(0,0,0,.55),0 6px 32px rgba(0,0,0,.55);text-wrap:balance}
      </style></head><body><div class="l">${escapeHtml(text)}</div></body></html>`);
      const file = path.join(dir, `line${i}.png`);
      await page.screenshot({ path: file, omitBackground: true });
      files.push(file);
    }
    return files;
  } finally {
    await browser.close().catch(() => {});
  }
}

/* ---------- the render ---------- */

const f3 = (n) => Number(n).toFixed(3);
const isVertical = (w, h) => w && h && Math.abs(w / h - W / H) < 0.03;
// The steps in between are kept at near-lossless quality and encoded fast; the finished
// video is encoded slowly at CRF 17, which keeps it as close to the material as H.264 gets.
const ENC = (crf, preset = 'veryfast') => ['-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-pix_fmt', 'yuv420p', '-r', String(FPS)];

/** Stills taken from the reel itself, softened, for when no photos are uploaded. */
async function framesFromReel(source, duration, count, dir, random, opts) {
  const files = [];
  for (let i = 0; i < count; i += 1) {
    const t = Math.max(0, Math.min(duration - 0.2, (duration * (i + 0.5 + (random() - 0.5) * 0.6)) / count));
    const file = path.join(dir, `frame${i}.jpg`);
    await ffmpeg(['-ss', f3(t), '-i', source, '-frames:v', '1', '-vf', 'gblur=sigma=6,eq=brightness=-0.08', '-q:v', '3', file], opts);
    files.push(file);
  }
  return files;
}

/** A blurred, darkened still that sits behind reels that are not 9:16. Blurred once, not per frame. */
async function makeBackground(image, out, opts) {
  await ffmpeg(
    ['-i', image, '-frames:v', '1', '-vf', `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},scale=270:480,gblur=sigma=12,scale=${W}:${H},eq=brightness=-0.12`, out],
    opts,
  );
}

async function renderReelPart({ source, reelPart, width, height, background, out }, opts) {
  const frames = Math.round(reelPart * FPS);
  const fit = `fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=decrease,setsar=1`;
  const pad = 'tpad=stop_mode=clone:stop_duration=2';
  let args;
  if (isVertical(width, height) || !background) {
    const vf = isVertical(width, height)
      ? `fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,${pad},format=yuv420p`
      : `${fit},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,${pad},format=yuv420p`;
    args = ['-t', f3(reelPart + 0.5), '-i', source, '-vf', vf];
  } else {
    args = [
      '-t', f3(reelPart + 0.5), '-i', source,
      '-loop', '1', '-framerate', String(FPS), '-i', background,
      '-filter_complex', `[0:v]${fit},${pad}[fg];[1:v]setsar=1[bg];[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p[v]`,
      '-map', '[v]',
    ];
  }
  await ffmpeg([...args, '-an', '-frames:v', String(frames), ...ENC(16), out], opts);
}

/** One still with a slow zoom. Upscaled 3x first so the zoom does not jitter. */
async function renderPhotoSegment(image, frames, zoomIn, out, opts) {
  const step = 0.0006;
  const z = zoomIn ? `1+${step}*on` : `1+${step}*(${frames}-on)`;
  const vf =
    `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,` +
    `scale=${W * 3}:${H * 3}:flags=lanczos,` +
    `zoompan=z='${z}':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=${frames}:s=${W}x${H}:fps=${FPS},format=yuv420p`;
  await ffmpeg(['-i', image, '-vf', vf, '-frames:v', String(frames), '-an', ...ENC(16), out], opts);
}

async function renderExtension({ photos, seconds, lyrics, lyricOffset, work, random }, opts) {
  const totalFrames = Math.round(seconds * FPS);
  let count = Math.max(1, Math.round(seconds / 3.5));
  count = Math.max(1, Math.min(count, Math.floor(seconds / 2.5)));
  const picks = [];
  while (picks.length < count) picks.push(...shuffle(photos, random));
  const segs = [];
  let used = 0;
  for (let i = 0; i < count; i += 1) {
    const frames = i === count - 1 ? totalFrames - used : Math.round(totalFrames / count);
    used += frames;
    const out = path.join(work, `seg${i}.mp4`);
    await renderPhotoSegment(picks[i], frames, random() < 0.5, out, opts);
    segs.push(out);
  }
  const list = path.join(work, 'segs.txt');
  fs.writeFileSync(list, segs.map((s) => `file '${s.replace(/'/g, "'\\''")}'`).join('\n'));
  const base = path.join(work, 'ext_base.mp4');
  await ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', base], opts);
  if (!lyrics.length) return base;

  const cards = await renderLyricCards(lyrics, work);
  const args = ['-i', base];
  const chains = [];
  let last = '0:v';
  lyrics.forEach((line, i) => {
    const a = Math.max(0, line.a - lyricOffset);
    const d = line.b - line.a;
    args.push('-loop', '1', '-framerate', String(FPS), '-t', f3(d), '-i', cards[i]);
    const fadeOut = Math.max(0, d - 0.25);
    chains.push(
      `[${i + 1}:v]format=rgba,fade=t=in:st=0:d=0.3:alpha=1,fade=t=out:st=${f3(fadeOut)}:d=0.25:alpha=1,setpts=PTS+${f3(a)}/TB[l${i}]`,
      `[${last}][l${i}]overlay=0:0:eof_action=pass[o${i}]`,
    );
    last = `o${i}`;
  });
  const out = path.join(work, 'ext.mp4');
  await ffmpeg([...args, '-filter_complex', `${chains.join(';')};[${last}]format=yuv420p[v]`, '-map', '[v]', '-frames:v', String(totalFrames), ...ENC(16), out], opts);
  return out;
}

/**
 * Voice and song into one track. The song sits 6 dB lower while the reel plays and
 * is pushed down further whenever someone speaks; after the reel it is at full level.
 */
async function renderMix({ song, startOffset, volume, vocals, reelPart, duration, out }, opts) {
  const D = f3(duration);
  const music = `aresample=48000,atrim=0:${D},asetpts=N/SR/TB,apad=whole_dur=${D},volume=${volume},bass=g=${BASS_DB}:f=120:w=0.8,afade=t=in:d=0.5`;
  const args = ['-ss', f3(startOffset), '-i', song];
  let filter;
  if (vocals) {
    args.push('-i', vocals);
    const rp = reelPart;
    const lift = `volume='if(lt(t,${f3(rp - 0.5)}),0.5,if(lt(t,${f3(rp)}),0.5+(t-${f3(rp - 0.5)}),1))':eval=frame`;
    filter =
      `[0:a]${music},${lift}[mus];` +
      `[1:a]aresample=48000,atrim=0:${f3(rp)},asetpts=N/SR/TB,highpass=f=80,` +
      `agate=threshold=0.01:range=0.06:attack=5:release=250,` +
      `afade=t=out:st=${f3(Math.max(0, rp - 0.08))}:d=0.08,apad=whole_dur=${D},asplit=2[vk][vm];` +
      `[mus][vk]sidechaincompress=threshold=0.03:ratio=8:attack=15:release=400:knee=3:detection=rms:makeup=1[duck];` +
      `[vm][duck]amix=inputs=2:normalize=0:duration=longest,atrim=0:${D}[a]`;
  } else {
    filter = `[0:a]${music}[a]`;
  }
  await ffmpeg([...args, '-filter_complex', filter, '-map', '[a]', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', out], opts);
}

/** First loudness pass: measure. */
async function measureLoudness(wav, opts) {
  const { err } = await run('ffmpeg', ['-hide_banner', '-nostdin', '-i', wav, '-af', 'loudnorm=I=-14:TP=-2:LRA=11:print_format=json', '-f', 'null', '-'], opts);
  const json = err.slice(err.lastIndexOf('{'), err.lastIndexOf('}') + 1);
  try {
    const m = JSON.parse(json);
    return Number.isFinite(Number(m.input_i)) ? m : null;
  } catch {
    return null;
  }
}

async function renderFinal({ reel, ext, mix, loudness, reelPart, duration, out }, opts) {
  const D = duration;
  const frames = Math.round(D * FPS);
  const norm = loudness
    ? `loudnorm=I=-14:TP=-2:LRA=11:measured_I=${loudness.input_i}:measured_TP=${loudness.input_tp}:measured_LRA=${loudness.input_lra}:measured_thresh=${loudness.input_thresh}:offset=${loudness.target_offset}:linear=true,`
    : '';
  const audio = `${norm}aresample=48000,atrim=0:${f3(D)},afade=t=out:st=${f3(Math.max(0, D - 1.5))}:d=1.5[a]`;
  const prep = `settb=AVTB,fps=${FPS},format=yuv420p,setsar=1`;
  const fadeOut = `fade=t=out:st=${f3(Math.max(0, D - 1.5))}:d=1.5`;
  const args = ['-i', reel];
  let video;
  if (ext) {
    args.push('-i', ext, '-i', mix);
    video = `[0:v]${prep}[r];[1:v]${prep}[e];[r][e]xfade=transition=fade:duration=${XFADE}:offset=${f3(reelPart - XFADE)},${fadeOut}[v];[2:a]${audio}`;
  } else {
    args.push('-i', mix);
    video = `[0:v]${prep},${fadeOut}[v];[1:a]${audio}`;
  }
  await ffmpeg(
    [...args, '-filter_complex', video, '-map', '[v]', '-map', '[a]', '-frames:v', String(frames), ...ENC(17, 'slow'), '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-movflags', '+faststart', out],
    opts,
  );
}

/**
 * Makes one finished video. `job` carries absolute paths and the plan from planTiming.
 * Writes to `out` only when everything succeeded.
 */
async function renderJob(job, { signal, progress = () => {} } = {}) {
  const opts = { signal };
  const { work, plan } = job;
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  const random = rng(job.seed);
  try {
    const extSeconds = plan.mode === 'extend' ? plan.duration - plan.reelPart + XFADE : 0;
    const needBackground = !isVertical(job.width, job.height);
    let photos = shuffle(job.photos, random);
    if (!photos.length && (extSeconds > 0 || needBackground)) {
      progress('taking stills from the reel');
      photos = await framesFromReel(job.source, job.reelDuration, 6, work, random, opts);
    }

    let background = null;
    if (needBackground && photos.length) {
      background = path.join(work, 'bg.png');
      await makeBackground(photos[0], background, opts);
    }
    progress('reel');
    const reel = path.join(work, 'reel.mp4');
    await renderReelPart({ source: job.source, reelPart: plan.reelPart, width: job.width, height: job.height, background, out: reel }, opts);

    let ext = null;
    if (extSeconds > 0) {
      progress('photos and lyrics');
      const extStart = plan.reelPart - XFADE;
      // Lyric times are in the song's own time: a slice starts at lyricStart, not at the start of the slice.
      const lyrics = scheduleLyrics(job.lyrics, job.lyricStart ?? job.startOffset, plan.reelPart, plan.duration);
      const pool = photos.length > 1 ? photos.slice(needBackground ? 1 : 0) : photos;
      ext = await renderExtension({ photos: pool, seconds: extSeconds, lyrics, lyricOffset: extStart, work, random }, opts);
    }

    progress('audio');
    const mix = path.join(work, 'mix.wav');
    await renderMix({ song: job.song, startOffset: job.startOffset, volume: job.volume, vocals: job.vocals, reelPart: plan.reelPart, duration: plan.duration, out: mix }, opts);
    const loudness = await measureLoudness(mix, opts);

    progress('final encode');
    fs.mkdirSync(path.dirname(job.out), { recursive: true });
    const tmp = `${job.out}.part.mp4`;
    await renderFinal({ reel, ext, mix, loudness, reelPart: plan.reelPart, duration: plan.duration, out: tmp }, opts);
    fs.renameSync(tmp, job.out);
  } finally {
    fs.rmSync(`${job.out}.part.mp4`, { force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = {
  Cancelled,
  SUNG_ACTIVITY,
  run,
  ffmpeg,
  killAll,
  probe,
  reelLength,
  songLength,
  separateVoice,
  voiceActivity,
  planTiming,
  sliceExt,
  cutSong,
  parseLyrics,
  scheduleLyrics,
  renderJob,
  rng,
};
