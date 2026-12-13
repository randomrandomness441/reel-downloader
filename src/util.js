'use strict';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rand = (min, max) => min + Math.random() * (max - min);
const randInt = (min, max) => Math.floor(rand(min, max + 1));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });
const isAbort = (e) => Boolean(e) && e.name === 'AbortError';

/** Like sleep(), but rejects with an AbortError as soon as `signal` is aborted. */
function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** A controller that also reports whether it is still running. */
function makeSignal() {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    get aborted() {
      return controller.signal.aborted;
    },
  };
}

function formatCount(n) {
  if (n == null || !Number.isFinite(n)) return '';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}

/** "123,456" | "12.3K" | "1.2M" -> { value, exact }, or null when it is not a count. */
function parseCount(token) {
  if (token == null) return null;
  const m = String(token).trim().replace(/,/g, '').match(/^(\d+(?:\.\d+)?)([KkMm])?$/);
  if (!m) return null;
  const mult = m[2] ? (m[2].toLowerCase() === 'k' ? 1e3 : 1e6) : 1;
  return { value: Math.round(parseFloat(m[1]) * mult), exact: !m[2] };
}

/** Split "nike edits, #nikeedit\nfoo bar" into ["nikeedits", "nikeedit", "foobar"]. */
function parseHashtags(text) {
  const out = [];
  for (const raw of String(text || '').split(/[\s,;]+/)) {
    const tag = raw.replace(/^#/, '').toLowerCase().replace(/[^a-z0-9_\p{L}]/gu, '');
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

module.exports = { sleep, wait, rand, randInt, pick, abortError, isAbort, makeSignal, formatCount, parseCount, parseHashtags };
