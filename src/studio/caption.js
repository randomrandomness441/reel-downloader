'use strict';
/**
 * The caption written under a posted video: the words on the video, the credits, and the hashtags.
 *   1. the quote on this video (or the Post step's own caption text, when one is written)
 *   2. credits: the Post step's credit text (song, artist, link), then "Video: @creator"
 *   3. hashtags: the ones the Post step always adds, then the original reel's own, in a fresh order each time
 * A caption typed for one reel always wins over this; the builder only fills the gap.
 */

const MAX_CAPTION = 2200; // Instagram's own limit
const MAX_ORIGINAL_TAGS = 10;
const TAG = /#[\p{L}\p{N}_]+/gu;

/** The hashtags found in a text, without repeats (case ignored), in the order they appear. */
function tagsIn(text) {
  const seen = new Set();
  const out = [];
  for (const tag of String(text || '').match(TAG) || []) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

function shuffle(list, random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * { description, quote, credit, username, tags (text, "#a #b"), original (the reel's own caption) } -> caption text.
 * `random` can be given to make the order of the original hashtags repeatable.
 */
function buildCaption({ description = '', quote = '', credit = '', username = '', tags = '', original = '' }, random = Math.random) {
  const always = tagsIn(tags);
  const have = new Set(always.map((t) => t.toLowerCase()));
  const theirs = shuffle(tagsIn(original).filter((t) => !have.has(t.toLowerCase())), random).slice(0, MAX_ORIGINAL_TAGS);
  const lines = [];
  const words = String(description || quote || '').trim();
  if (words) lines.push(words);
  const creditBlock = [String(credit || '').trim(), username ? `Video: @${String(username).replace(/^@/, '')}` : ''].filter(Boolean).join('\n');
  if (creditBlock) lines.push(creditBlock);
  const hashtags = [...always, ...theirs].join(' ');
  if (hashtags) lines.push(hashtags);
  let text = lines.join('\n\n');
  // Too long: shed the original's hashtags first, then cut, so the credit and the link are never the part that goes.
  if (text.length > MAX_CAPTION) {
    lines[lines.length - 1] = always.join(' ');
    text = lines.filter(Boolean).join('\n\n');
  }
  return text.slice(0, MAX_CAPTION);
}

module.exports = { buildCaption, tagsIn };
