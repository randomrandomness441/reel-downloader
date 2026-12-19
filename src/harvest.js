'use strict';

/**
 * Finds reel entries inside JSON that Instagram pages load, without depending on
 * one exact response shape: any object that carries an id plus media-ish fields is
 * treated as a media item and read through lists of candidate key names.
 */

// Where a value came from. A higher rank wins when two sources disagree.
const SOURCE_RANK = { dom: 1, network: 2, lookup: 3, ytdlp: 3 };

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};

const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v : null);
/** A string that is a real web link; "blob:" placeholders are not. */
const link = (v) => {
  const s = str(v);
  return s && /^https?:\/\//.test(s) ? s : null;
};

function firstNum(obj, keys) {
  for (const k of keys) {
    const v = obj ? obj[k] : undefined;
    if (v == null) continue;
    if (typeof v === 'object') {
      const c = num(v.count);
      if (c != null) return c;
      continue;
    }
    const n = num(v);
    if (n != null) return n;
  }
  return null;
}

function firstStr(obj, keys) {
  for (const k of keys) {
    const v = str(obj ? obj[k] : undefined);
    if (v) return v;
  }
  return null;
}

/** Numeric media id -> public shortcode (base64 of the big-endian integer). */
function pkToCode(pk) {
  let n;
  try {
    n = BigInt(pk);
  } catch {
    return null;
  }
  if (n <= 0n) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  while (n > 0n) {
    out = alphabet[Number(n & 63n)] + out;
    n >>= 6n;
  }
  return out;
}

/** The inverse of pkToCode: public shortcode -> numeric media id. */
function codeToPk(code) {
  const text = String(code || '');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let n = 0n;
  for (const ch of text) {
    const value = alphabet.indexOf(ch);
    if (value < 0) return null;
    n = (n << 6n) | BigInt(value);
  }
  return n > 0n ? String(n) : null;
}

function isVideoItem(o) {
  return (
    o.media_type === 2 ||
    o.is_video === true ||
    o.__typename === 'GraphVideo' ||
    Array.isArray(o.video_versions) ||
    Boolean(o.video_url)
  );
}

function looksLikeMedia(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  const hasId = str(o.code) || str(o.shortcode) || o.pk != null;
  if (!hasId) return false;
  return ['media_type', 'is_video', 'video_versions', 'video_url', 'image_versions2', 'display_url', '__typename'].some((k) => k in o);
}

/** The largest entry of a list of {url, width, height}: {url, width, height}, or null. */
function bestVersion(list) {
  let best = null;
  for (const v of Array.isArray(list) ? list : []) {
    const url = link(v && v.url) || link(v && v.src);
    if (!url) continue;
    const width = num(v.width) || 0;
    const height = num(v.height) || 0;
    if (!best || width * height > best.width * best.height) best = { url, width, height };
  }
  return best;
}

const bestVariant = (list) => (bestVersion(list) || {}).url || null;

/**
 * The best copy a post's DASH manifest offers. It can be larger than the copy `video_versions`
 * lists: a reel uploaded in 1080p is listed at 720p but kept in 1080p here, with its sound
 * as a file of its own. Returns {video, audio, width, height}, or null.
 */
function bestDash(manifest) {
  const xml = str(manifest);
  if (!xml) return null;
  let best = null;
  let audio = null;
  for (const block of xml.split('<Representation').slice(1)) {
    const end = block.indexOf('</Representation>');
    const element = end < 0 ? block : block.slice(0, end);
    const attr = (name) => {
      const m = new RegExp(`\\b${name}="([^"]*)"`).exec(element);
      return m ? m[1] : null;
    };
    const url = link((/<BaseURL>([^<]+)<\/BaseURL>/.exec(element) || [])[1]);
    if (!url) continue;
    const target = url.replace(/&amp;/g, '&');
    const bandwidth = num(attr('bandwidth')) || 0;
    if (attr('mimeType') === 'audio/mp4' || /^mp4a/.test(attr('codecs') || '')) {
      if (!audio || bandwidth > audio.bandwidth) audio = { url: target, bandwidth };
      continue;
    }
    const width = num(attr('width')) || 0;
    const height = num(attr('height')) || 0;
    // Of two copies of one size, the one with more bits in it.
    if (!best || width * height > best.width * best.height || (width * height === best.width * best.height && bandwidth > best.bandwidth)) {
      best = { url: target, width, height, bandwidth };
    }
  }
  return best ? { video: best.url, audio: audio ? audio.url : null, width: best.width, height: best.height } : null;
}

function extractMedia(o) {
  const code = firstStr(o, ['code', 'shortcode']) || pkToCode(o.pk);
  if (!code || !isVideoItem(o)) return null;
  const caption = typeof o.caption === 'string' ? o.caption : firstStr(o.caption, ['text']);
  const version = bestVersion(o.video_versions) || (link(o.video_url) ? { url: link(o.video_url), width: 0, height: 0 } : null) || bestVersion(o.video_resources);
  const dash = bestDash(o.video_dash_manifest);
  return {
    code,
    pk: o.pk != null ? String(o.pk) : null,
    views: firstNum(o, ['view_count', 'play_count', 'video_view_count', 'video_play_count']),
    videoUrl: version ? version.url : null,
    videoWidth: version ? version.width : null,
    videoHeight: version ? version.height : null,
    dashVideo: dash ? dash.video : null,
    dashAudio: dash ? dash.audio : null,
    dashWidth: dash ? dash.width : null,
    dashHeight: dash ? dash.height : null,
    thumbnail: bestVariant(o.image_versions2 && o.image_versions2.candidates) || link(o.display_url) || link(o.thumbnail_src) || link(o.display_src),
    caption: caption ? caption.slice(0, 500) : null,
    username: firstStr(o.user, ['username']) || firstStr(o.owner, ['username']),
    duration: num(o.video_duration),
    takenAt: num(o.taken_at) ?? num(o.taken_at_timestamp),
    likes: firstNum(o, ['like_count']),
  };
}

/** Recursively collect every video item in `root` as a Map keyed by shortcode. */
function harvestMedia(root) {
  const out = new Map();
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 80 || seen.has(node)) return;
    seen.add(node);
    if (!Array.isArray(node) && looksLikeMedia(node)) {
      const item = extractMedia(node);
      if (item) out.set(item.code, { ...item, ...(out.get(item.code) || {}) });
    }
    for (const key of Object.keys(node)) walk(node[key], depth + 1);
  };
  walk(root, 0);
  return out;
}

/** Merge a freshly found item into an existing record. `source` ranks the new data. */
function mergeReel(target, item, source) {
  const base = target || { code: item.code };
  const rank = SOURCE_RANK[source] ?? 0;
  const out = { ...base };
  const fill = (key) => {
    if (item[key] != null && out[key] == null) out[key] = item[key];
  };
  ['thumbnail', 'username', 'caption', 'duration', 'takenAt', 'likes', 'pk', 'kind'].forEach(fill);
  if (item.views != null && (base.views == null || rank >= (base.viewsRank ?? 0))) {
    out.views = item.views;
    out.viewsRank = rank;
  }
  if (item.videoUrl && (!base.videoUrl || rank > (base.videoUrlRank ?? 0))) {
    out.videoUrl = item.videoUrl;
    out.videoUrlRank = rank;
    // The size and the better copy belong to that link.
    for (const key of ['videoWidth', 'videoHeight', 'dashVideo', 'dashAudio', 'dashWidth', 'dashHeight']) {
      if (item[key] != null) out[key] = item[key];
      else delete out[key];
    }
  }
  // A later look at the same source can still add the size and the better copy.
  for (const key of ['videoWidth', 'videoHeight', 'dashVideo', 'dashAudio', 'dashWidth', 'dashHeight']) {
    if (item[key] != null && out[key] == null) out[key] = item[key];
  }
  out.source = rank >= (base.sourceRank ?? 0) ? source : base.source;
  out.sourceRank = Math.max(rank, base.sourceRank ?? 0);
  return out;
}

/**
 * Runs inside the page. Collects /reel/ links, the count shown on each tile and
 * a thumbnail. A count is only trusted when the tile it came from holds one reel.
 */
function domScan() {
  const out = [];
  const seen = new Set();
  const POST = 'a[href*="/reel/"], a[href*="/p/"]';
  const postsIn = (el) => el.querySelectorAll(POST).length;
  for (const a of document.querySelectorAll(POST)) {
    const m = (a.getAttribute('href') || '').match(/\/(p|reel)\/([^/?#]+)/);
    if (!m || seen.has(m[2])) continue;
    // The tile is the largest ancestor that still holds this post only.
    let tile = a;
    for (let el = a; el.parentElement && postsIn(el.parentElement) <= 1; el = el.parentElement) tile = el.parentElement;
    const video = tile.querySelector('video');
    if (m[1] === 'p' && !video) continue; // a photo
    seen.add(m[2]);
    // Only a real link counts: the viewer plays through "blob:" placeholders.
    const videoUrl = [video, ...(video ? video.querySelectorAll('source') : [])]
      .map((el) => el.currentSrc || el.getAttribute('src') || '')
      .find((u) => u.startsWith('http') || u.startsWith('//')) || null;
    // The number on the tile: the smallest part around the link that shows any text.
    let holder = a;
    let text = '';
    for (let el = a; el && !text; el = el.parentElement) {
      text = (el.innerText || '').trim();
      if (text) holder = el;
    }
    let countText = null;
    if (postsIn(holder) <= 1) {
      for (const token of text.split(/\s+/)) {
        if (/^\d[\d.,]*[KMkm]?$/.test(token)) {
          countText = token;
          break;
        }
      }
    }
    const image = tile.querySelector('img');
    // The poster property is the address resolved against the page (the raw attribute can be relative, and would then point at this app).
    const thumb = (video && video.poster) || (image && (image.currentSrc || image.src)) || null;
    out.push({ code: m[2], kind: m[1] === 'reel' ? 'reel' : 'video', countText, thumb: thumb || null, videoUrl });
  }
  return out;
}

/**
 * Runs inside the page: JSON blobs Instagram embedded that describe posts.
 * Each blob is handed out once; later calls return only what is new.
 */
function embeddedMedia() {
  const out = [];
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    if (script.dataset.rdSeen) continue;
    script.dataset.rdSeen = '1';
    const text = script.textContent;
    if (!text || text.length < 20 || !/"(shortcode|code)"\s*:/.test(text)) continue;
    try {
      out.push(JSON.parse(text));
    } catch {
      /* not JSON after all */
    }
  }
  return out;
}

/**
 * Runs inside the page. A factual summary of what is there, kept so that a
 * search which found nothing can still be understood afterwards. Reads only.
 */
function domSnapshot() {
  const anchors = [...document.querySelectorAll('a[href]')];
  const kinds = {};
  for (const a of anchors) {
    const key = (a.getAttribute('href') || '').replace(/^https?:\/\/[^/]+/, '').replace(/[A-Za-z0-9_-]{8,}/g, 'X').slice(0, 30);
    kinds[key] = (kinds[key] || 0) + 1;
  }
  const posts = anchors.filter((a) => /\/(p|reel)\/[^/?#]+/.test(a.getAttribute('href') || ''));
  const clean = (html) => html.replace(/\s(?:class|style|data-[a-z-]+)="[^"]*"/g, '').replace(/\s+/g, ' ');
  const tiles = posts.slice(0, 3).map((a) => ({
    href: a.getAttribute('href'),
    text: (a.innerText || '').trim().slice(0, 60),
    parentText: a.parentElement ? a.parentElement.innerText.trim().slice(0, 60) : '',
    html: clean(a.outerHTML).slice(0, 900),
    parentHtml: a.parentElement ? clean(a.parentElement.outerHTML).slice(0, 1600) : '',
  }));
  const videos = [...document.querySelectorAll('video')].slice(0, 3).map((v) => ({
    src: v.getAttribute('src'),
    currentSrc: v.currentSrc || null,
    poster: (v.getAttribute('poster') || '').slice(0, 90),
    sources: [...v.querySelectorAll('source')].map((s) => s.getAttribute('src')),
    link: v.closest('a') ? v.closest('a').getAttribute('href') : null,
    preload: v.getAttribute('preload'),
  }));
  const blobs = [...document.querySelectorAll('script[type="application/json"]')].map((s) => s.textContent || '');
  const markers = ['shortcode', '"code"', 'play_count', 'view_count', 'video_view_count', 'video_versions', 'video_url', 'image_versions2', 'media_type', 'like_count'];
  return {
    url: location.href,
    title: document.title,
    counts: { anchors: anchors.length, posts: posts.length, video: document.querySelectorAll('video').length, img: document.querySelectorAll('img').length },
    linkKinds: Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 14),
    postHrefs: [...new Set(posts.map((a) => a.getAttribute('href')))].slice(0, 8),
    tiles,
    videos,
    blobs: {
      count: blobs.length,
      sizes: blobs.slice(0, 6).map((t) => t.length),
      markers: Object.fromEntries(markers.map((m) => [m, blobs.filter((t) => t.includes(m)).length])),
    },
    text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 300),
  };
}

module.exports = { SOURCE_RANK, pkToCode, codeToPk, bestDash, bestVersion, extractMedia, harvestMedia, mergeReel, domScan, domSnapshot, embeddedMedia };
