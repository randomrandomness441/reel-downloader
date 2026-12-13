'use strict';

/**
 * Remembers what the real pages looked like, so a search that found nothing can
 * still be understood afterwards. It keeps summaries only: which requests the
 * page made, where the interesting fields sit in their JSON and what the first
 * few media items hold, plus a short description of the page. No cookies,
 * tokens or personal data.
 */

const INTERESTING = new Set([
  'code', 'shortcode', 'pk', 'id', 'media_type', 'is_video', '__typename', 'product_type',
  'play_count', 'view_count', 'video_view_count', 'video_play_count', 'video_url', 'video_versions',
  'image_versions2', 'display_url', 'caption', 'user', 'owner', 'username', 'media', 'node', 'items', 'edges',
  'data', 'xdt_shortcode_media', 'shortcode_media', 'sections', 'feed_items', 'like_count', 'comment_count',
]);
const RAW_FIELDS = [
  'code', 'shortcode', 'pk', 'media_type', 'is_video', '__typename', 'product_type',
  'play_count', 'view_count', 'video_view_count', 'video_play_count', 'like_count', 'comment_count', 'taken_at',
];
const MAX_PATHS = 80;
const MAX_SAMPLES = 4;
// Images, videos, style sheets and scripts are not interesting here.
const ASSET = /^(image|video|audio|font)\/|^text\/(css|plain)|javascript|^application\/(octet-stream|font)/;

const pathOf = (url) => {
  if (String(url).startsWith('label:')) return String(url).slice(6); // a name, not a URL
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return String(url).slice(0, 200);
  }
};

const isMediaObject = (o) =>
  Boolean(o) && typeof o === 'object' && !Array.isArray(o) && (typeof o.code === 'string' || typeof o.shortcode === 'string');

/** Plain copy of the count-related fields of a media item, with their real values. */
const rawOf = (o) => {
  const out = {};
  for (const key of RAW_FIELDS) if (key in o) out[key] = o[key];
  out.video_versions = Array.isArray(o.video_versions) ? o.video_versions.length : undefined;
  out.keys = Object.keys(o).slice(0, 70).join(' ');
  return out;
};

function createDiag() {
  const responses = new Map(); // path -> { count, keys, fields, harvested, sample, raw }
  const traffic = new Map(); // path -> { count, method, status, type }
  const pages = []; // page summaries, newest last
  const lookups = []; // how each one-by-one check went

  function walk(node, trail, entry, depth) {
    if (!node || typeof node !== 'object' || depth > 14) return;
    if (Array.isArray(node)) {
      for (const value of node.slice(0, 3)) walk(value, trail.concat('[]'), entry, depth + 1);
      return;
    }
    if (isMediaObject(node) && entry.raw.length < 3) entry.raw.push({ at: trail.join('.'), ...rawOf(node) });
    for (const [key, value] of Object.entries(node)) {
      if (entry.keys.size < 500) entry.keys.add(key);
      if (INTERESTING.has(key) && !(key in entry.fields)) entry.fields[key] = trail.join('.') || '(root)';
      walk(value, trail.concat(key), entry, depth + 1);
    }
  }

  return {
    /** Every response the page received, apart from plain files. Headers only. */
    noteResponse({ url, method, status, type }) {
      if (ASSET.test(type || '')) return;
      const path = pathOf(url);
      let entry = traffic.get(path);
      if (!entry) {
        if (traffic.size >= MAX_PATHS) return;
        entry = { count: 0, method, status, type };
        traffic.set(path, entry);
      }
      entry.count += 1;
    },

    /** Called for JSON the page received or shipped; `items` is what the harvester made of it. */
    noteJson(url, json, items, extra) {
      const path = pathOf(url);
      if (!responses.has(path) && responses.size >= MAX_PATHS) return;
      const entry = responses.get(path) || { count: 0, keys: new Set(), fields: {}, harvested: 0, sample: null, raw: [] };
      entry.count += 1;
      walk(json, [], entry, 0);
      entry.harvested = items ? items.size : 0;
      if (items && items.size && !entry.sample) {
        const first = items.values().next().value;
        entry.sample = { code: first.code, views: first.views ?? null, hasVideoUrl: Boolean(first.videoUrl), username: first.username ?? null };
      }
      Object.assign(entry, extra || {});
      responses.set(path, entry);
    },

    /** How one reel's one-by-one check went. */
    noteLookup(code, tier, status, item, note) {
      if (lookups.length >= 40) return;
      lookups.push({
        code,
        at: new Date().toISOString(),
        tier,
        status,
        views: item ? item.views ?? null : null,
        hasVideoUrl: Boolean(item && item.videoUrl),
        note: note ? String(note).slice(0, 160) : undefined,
      });
    },

    /** Called with the result of domSnapshot() for a page the search looked at. */
    notePage(kind, summary) {
      if (!summary || pages.filter((p) => p.kind === kind).length >= MAX_SAMPLES) return;
      pages.push({ kind, at: new Date().toISOString(), ...summary });
    },

    reset() {
      responses.clear();
      traffic.clear();
      pages.length = 0;
      lookups.length = 0;
    },

    snapshot() {
      return {
        lookups,
        traffic: [...traffic.entries()]
          .sort((a, b) => b[1].count - a[1].count)
          .map(([path, t]) => ({ path, ...t })),
        responses: [...responses.entries()]
          .sort((a, b) => b[1].count - a[1].count)
          .map(([path, e]) => ({
            path,
            count: e.count,
            harvested: e.harvested,
            sample: e.sample,
            raw: e.raw,
            fields: e.fields,
            keys: [...e.keys].slice(0, 150),
          })),
        pages,
      };
    },
  };
}

module.exports = { createDiag };
