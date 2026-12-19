'use strict';

const { wait, rand, randInt, abortError, parseCount } = require('./util');
const { whoIsIn } = require('./studio/composer');
const { harvestMedia, mergeReel, domScan, domSnapshot, embeddedMedia, codeToPk } = require('./harvest');

class LoginRequiredError extends Error {}
class BlockedError extends Error {}

/** All delays are in milliseconds. Ranges are [min, max]. */
const DEFAULT_PACING = {
  scrollWait: [1500, 3200],
  emptyWait: [1500, 3000],
  restEvery: [6, 10],
  restFor: [5000, 10000],
  emptyScrolls: 5,
  tagCooldown: [8000, 15000],
  // Checking a reel's view count with one small request from inside the page.
  requestBatch: 10,
  requestPause: [1500, 3000],
  requestCooldown: [15000, 25000],
  // Only when that fails: opening the post itself, the way a person would.
  lookupBatch: 10,
  lookupPause: [4000, 8000],
  lookupCooldown: [60000, 90000],
  loginTimeout: 10 * 60 * 1000,
};

const secs = (ms) => `${Math.round(ms / 1000)}s`;

/** Requests whose JSON may describe reels. */
const JSON_URL = /\/api\/v1\/|\/graphql\//;

/** Never lets one page action hold the search silent for longer than `ms`. */
const withTimeout = (promise, ms, fallback) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(fallback), ms))]);

async function ensureLogin({ browser, emit, signal, pacing }) {
  if (await browser.isLoggedIn()) return;
  emit({
    type: 'status',
    phase: 'login',
    message: 'Instagram login needed: sign in in the Chrome window that just opened. Searching starts by itself.',
  });
  await browser.open();
  const deadline = Date.now() + pacing.loginTimeout;
  while (!(await browser.isLoggedIn())) {
    if (signal.aborted) throw abortError();
    if (Date.now() > deadline) throw new LoginRequiredError('Gave up waiting for the Instagram login. Press Search again to retry.');
    await wait(2000, signal);
  }
  emit({ type: 'login', loggedIn: true });
}

/** Throws when Instagram has sent us to a login page or is throttling the account. */
async function detectBlock(page) {
  const url = page.url();
  if (/\/accounts\/login/.test(url)) throw new LoginRequiredError('Instagram has signed this browser out.');
  if (/\/challenge\//.test(url)) throw new BlockedError('Instagram is showing a security check for this account.');
  // Worded narrowly on purpose: a reel's own caption can say "try again later".
  const text = await withTimeout(
    page.evaluate(() => (document.body ? document.body.innerText.slice(0, 5000) : '')).catch(() => ''),
    10000,
    '',
  );
  if (/we limit how often|we restrict certain content|please wait a few minutes before trying again/i.test(text)) {
    throw new BlockedError('Instagram is rate-limiting this account. Leave it for a few hours before searching again.');
  }
}

function scrollStep() {
  const max = document.documentElement.scrollHeight - window.innerHeight;
  window.scrollBy({ top: Math.round(window.innerHeight * (0.55 + Math.random() * 0.3)), left: 0 });
  return window.scrollY >= max - 4;
}

/** Runs in the page: asks Instagram for one post's details, the way the site itself does. */
async function fetchPostInfo(pk) {
  try {
    const res = await fetch(`/api/v1/media/${pk}/info/`, {
      headers: { Accept: '*/*', 'X-IG-App-ID': '936619743392459', 'X-ASBD-ID': '359341', 'X-IG-WWW-Claim': '0' },
      credentials: 'include',
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, head: json ? null : text.slice(0, 200) };
  } catch (err) {
    return { status: 0, json: null, head: String(err).slice(0, 200) };
  }
}

/** Runs in the page: every JSON blob Instagram embedded that mentions this reel. */
function embeddedJson(code) {
  const out = [];
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    const text = script.textContent;
    if (!text || !text.includes(code)) continue;
    try {
      out.push(JSON.parse(text));
    } catch {
      /* try the next one */
    }
  }
  return out;
}

/** Runs in the page when nothing structured could be read: falls back to what it displays. */
function lookupFromDom() {
  const out = {};
  const video = document.querySelector('video');
  if (video) {
    const sources = [video, ...video.querySelectorAll('source')].map((el) => el.currentSrc || el.src || '');
    out.videoUrl = sources.find((u) => u.startsWith('http')) || null; // "blob:" is only a player placeholder
  }
  const text = document.body ? document.body.innerText : '';
  const m = text.match(/([\d.,]+\s*[KMkm]?)\s*(?:views?|plays?)/i);
  if (m) out.countText = m[1];
  const og = document.querySelector('meta[property="og:image"]');
  if (og && og.content) out.thumbnail = og.content;
  // The account that posted it links from its profile picture.
  const avatar = document.querySelector('img[alt$="profile picture"]');
  const profile = avatar && avatar.closest('a[href^="/"]');
  if (profile) out.username = profile.getAttribute('href').split('/')[1] || null;
  return out;
}

/**
 * Finds the view count (and the rest) of one reel.
 * First with one small request from inside the page, which is all it usually
 * takes. Only when that fails is the post opened like a person would (in a second
 * tab), and read
 * from what Instagram shipped in the page, what the page then fetches for
 * itself, and last what it simply displays.
 */
async function lookupReel(page, baseUrl, code, signal, diag, kind = 'reel', hit = () => {}) {
  const pk = codeToPk(code);
  hit('lookup');
  if (pk) {
    const info = await withTimeout(page.evaluate(fetchPostInfo, pk), 20000, null);
    if (info && info.json) {
      const items = harvestMedia(info.json);
      diag?.noteJson('label:post-info-request', info.json, items, { status: info.status });
      const item = items.get(code) || [...items.values()][0] || null;
      diag?.noteLookup(code, 'request', info.status, item, info.json && info.json.message);
      if (item) return item;
    } else {
      diag?.noteLookup(code, 'request failed', info ? info.status : -1, null, info && info.head);
    }
  }

  // The post is opened in a second tab, so the results page stays exactly where it is.
  hit('page_open');
  const tab = await page.context().newPage();
  const fetched = new Map();
  let refused = false;
  const onResponse = async (response) => {
    try {
      const url = response.url();
      if (!JSON_URL.test(url)) return;
      if (response.status() >= 400) {
        if (/\/info\//.test(url)) refused = true;
        return;
      }
      if (!(response.headers()['content-type'] || '').includes('json')) return;
      const json = await response.json();
      const items = harvestMedia(json);
      diag?.noteJson(url, json, items);
      for (const [key, item] of items) fetched.set(key, item);
    } catch {
      /* unreadable: ignore */
    }
  };
  tab.on('response', onResponse);
  let item = null;
  let tier = 'opened page';
  try {
    await tab.goto(kind === 'video' ? `${baseUrl}/p/${code}/` : `${baseUrl}/reel/${code}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    });
    await detectBlock(tab);
    diag?.notePage('reel', await withTimeout(tab.evaluate(domSnapshot).catch(() => null), 8000, null));
    // Already in the HTML the moment the page opens.
    for (const blob of (await withTimeout(tab.evaluate(embeddedJson, code).catch(() => null), 8000, null)) || []) {
      const items = harvestMedia(blob);
      diag?.noteJson('label:post-page-embedded', blob, items);
      item = items.get(code) || null;
      if (item) break;
    }
    // Give the page's own requests a moment, but never hang on one reel.
    const deadline = Date.now() + 6000;
    while (!item && !refused && Date.now() < deadline) {
      item = fetched.get(code) || null;
      if (!item) await wait(250, signal);
    }
    if (!item) {
      await tab.waitForSelector('video', { timeout: 5000 }).catch(() => {});
      const dom = await withTimeout(tab.evaluate(lookupFromDom).catch(() => null), 8000, null);
      const parsed = parseCount(dom && dom.countText);
      if (dom && (dom.videoUrl || parsed)) {
        tier = 'page display';
        item = {
          code,
          videoUrl: dom.videoUrl || null,
          views: parsed ? parsed.value : null,
          thumbnail: dom.thumbnail || null,
          username: dom.username || null,
        };
      }
    }
  } finally {
    tab.off('response', onResponse);
    await tab.close().catch(() => {});
  }
  diag?.noteLookup(code, tier, 200, item);
  return item;
}

/** Scroll a little, check what turned up, and repeat until enough reels passed. */
async function searchHashtag({ page, baseUrl, tag, job, store, emit, signal, pacing, diag, checked, hit = () => {}, onWho = null }) {
  const found = new Map();
  const add = (item, source) => found.set(item.code, mergeReel(found.get(item.code) || null, item, source));
  const passes = (reel) => reel.views != null && reel.views >= job.minViews;
  // A reel found before its size was read in gets one more look, so it can have its better copy.
  const inGrid = (reel) => {
    const known = store.get(reel.code);
    return Boolean(known && known.videoUrl && known.videoWidth != null);
  };
  const keptFor = () => store.countTag(tag);

  // Whatever the page fetches, or ships inside its own HTML, is read in passing at no extra cost.
  const onResponse = async (response) => {
    const url = response.url();
    const type = response.headers()['content-type'] || '';
    try {
      diag?.noteResponse({ url, method: response.request().method(), status: response.status(), type });
      if (!type.includes('json')) return;
      const json = await response.json();
      const items = harvestMedia(json);
      diag?.noteJson(url, json, items);
      for (const item of items.values()) add(item, 'network');
    } catch {
      /* not readable JSON: ignore */
    }
  };
  page.on('response', onResponse);

  const stats = { tag, found: 0, passed: 0, lookedUp: 0, lookupsFailed: 0, unchecked: 0 };
  const scan = async () => {
    for (const row of await withTimeout(page.evaluate(domScan).catch(() => []), 15000, [])) {
      const parsed = parseCount(row.countText);
      add(
        { code: row.code, kind: row.kind, views: parsed ? parsed.value : null, thumbnail: row.thumb || null, videoUrl: row.videoUrl || null },
        'dom',
      );
    }
    // Posts that Instagram wrote into the page itself.
    for (const blob of await withTimeout(page.evaluate(embeddedMedia).catch(() => []), 15000, [])) {
      const items = harvestMedia(blob);
      diag?.noteJson('label:results-page-embedded', blob, items);
      for (const item of items.values()) add(item, 'network');
    }
  };
  const publish = () => {
    for (const reel of found.values()) {
      if (passes(reel) && reel.videoUrl) store.upsert(reel, reel.source || 'network', tag);
    }
  };

  /** Asks for the view count of everything not checked yet, a few at a time. Returns how many. */
  const checkNew = async () => {
    // A reel that turned up under an earlier hashtag keeps its one card; it is counted here too.
    for (const reel of found.values()) {
      const known = store.get(reel.code);
      if (known && known.videoUrl && !known.hashtags.includes(tag)) store.upsert(known, known.source, tag);
    }
    const queue = [...found.values()]
      .filter((reel) => !(inGrid(reel) || checked.has(reel.code)) && !(reel.views != null && reel.views < job.minViews))
      .slice(0, Math.max(0, job.maxLookups - stats.lookedUp));
    let done = 0;
    if (queue.length) {
      emit({ type: 'status', phase: 'lookup', tag, message: `#${tag}: ${found.size} reels found. Checking view counts, ${pacing.requestBatch} at a time` });
    }
    for (let i = 0; i < queue.length; i++) {
      if (signal.aborted) throw abortError();
      if (keptFor() >= job.target) break; // enough reels passed
      if (i > 0 && i % pacing.requestBatch === 0) {
        const rest = rand(...pacing.requestCooldown);
        emit({ type: 'status', phase: 'lookup', tag, message: `#${tag}: resting ${secs(rest)} before the next ${pacing.requestBatch}` });
        await wait(rest, signal);
      }
      const reel = queue[i];
      const info = await lookupReel(page, baseUrl, reel.code, signal, diag, reel.kind, hit);
      stats.lookedUp += 1;
      done += 1;
      if (info) {
        add(info, 'lookup');
        const merged = found.get(reel.code);
        if (merged.views != null) checked.set(reel.code, merged.views);
        if (passes(merged) && merged.videoUrl) store.upsert(merged, 'lookup', tag);
      } else {
        stats.lookupsFailed += 1;
      }
      emit({ type: 'status', phase: 'lookup', tag, message: `#${tag}: checked ${i + 1} of ${queue.length} view counts, ${keptFor()} kept` });
      await wait(rand(...pacing.requestPause), signal);
    }
    return done;
  };

  emit({ type: 'status', phase: 'search', tag, message: `Loading #${tag}` });
  try {
    hit('page_open');
    await page.goto(`${baseUrl}/explore/tags/${encodeURIComponent(tag)}/`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await detectBlock(page);
    await withTimeout(page.keyboard.press('Escape').catch(() => {}), 5000, null);
    emit({ type: 'status', phase: 'search', tag, message: `#${tag}: page open, reading it` });
    const hasTiles = await page.waitForSelector('a[href*="/reel/"], a[href*="/p/"]', { timeout: 20000 }).then(
      () => true,
      () => false,
    );
    await scan();
    // Which account this is, read once from the page, so the activity list can name it.
    if (onWho) {
      const who = await withTimeout(whoIsIn(page).catch(() => null), 3000, null);
      if (who) onWho(who);
    }
    diag?.notePage('hashtag', await withTimeout(page.evaluate(domSnapshot).catch(() => null), 10000, null));
    publish();
    if (!hasTiles && found.size === 0) {
      emit({ type: 'toast', level: 'warn', message: `No reels appeared for #${tag}.` });
      return stats;
    }

    let scrolls = 0;
    let empty = 0;
    const restEvery = randInt(...pacing.restEvery);
    const oneScroll = async () => {
      const before = found.size;
      scrolls += 1;
      hit('scroll');
      await withTimeout(page.evaluate(scrollStep).catch(() => false), 10000, false);
      let fresh = false;
      // Lazy loading can be slow: look twice before calling a scroll empty.
      for (let attempt = 0; attempt < 2 && !fresh; attempt++) {
        await wait(rand(...(attempt === 0 ? pacing.scrollWait : pacing.emptyWait)), signal);
        await scan();
        publish();
        fresh = found.size > before;
      }
      empty = fresh ? 0 : empty + 1;
      if (scrolls % restEvery === 0) await wait(rand(...pacing.restFor), signal);
      if (scrolls % 3 === 0) {
        const [w, h] = await withTimeout(page.evaluate(() => [window.innerWidth, window.innerHeight]).catch(() => null), 5000, null);
        if (w) {
          await withTimeout(
            page.mouse.move(randInt(w * 0.2, w * 0.8), randInt(h * 0.2, h * 0.8), { steps: randInt(3, 8) }).catch(() => {}),
            5000,
            null,
          );
        }
      }
    };
    const exhausted = () => scrolls >= job.maxScrolls || empty >= pacing.emptyScrolls || found.size >= job.maxReels;

    for (let round = 0; ; round++) {
      if (signal.aborted) throw abortError();
      const before = found.size;
      for (let k = 0; k < (round === 0 ? 1 : 3) && !exhausted(); k++) await oneScroll();
      emit({ type: 'status', phase: 'search', tag, message: `#${tag}: ${found.size} reels after ${scrolls} scrolls` });
      const newlyChecked = await checkNew();
      if (keptFor() >= job.target) {
        emit({ type: 'toast', level: 'info', message: `#${tag}: ${keptFor()} reels is the aim of ${job.target}, so this hashtag is done.` });
        break;
      }
      if (exhausted()) break;
      if (found.size === before && newlyChecked === 0) break; // the page has nothing more to show
    }
  } finally {
    page.off('response', onResponse);
  }
  publish();
  stats.found = found.size;
  stats.passed = keptFor();
  stats.unchecked = [...found.values()].filter((reel) => !inGrid(reel) && !checked.has(reel.code)).length;
  if (stats.unchecked && stats.lookedUp >= job.maxLookups) {
    emit({ type: 'toast', level: 'warn', message: `#${tag}: ${stats.unchecked} reels left unchecked (check limit of ${job.maxLookups} reached).` });
  }
  emit({ type: 'tag:done', ...stats });
  return stats;
}

/** Visits every hashtag in turn. Throws an AbortError when `signal` is aborted. */
async function runSearch(job, deps) {
  const { browser, store, emit, signal } = deps;
  const pacing = { ...DEFAULT_PACING, ...(deps.pacing || {}) };
  await ensureLogin({ browser, emit, signal, pacing });
  const page = await browser.page();
  const checked = new Map(); // shortcode -> view count, for every hashtag of this search
  for (const [index, tag] of job.hashtags.entries()) {
    if (signal.aborted) throw abortError();
    await searchHashtag({ page, baseUrl: browser.baseUrl, tag, job, store, emit, signal, pacing, diag: deps.diag || null, checked, hit: deps.hit, onWho: deps.onWho });
    if (index < job.hashtags.length - 1) {
      const rest = rand(...pacing.tagCooldown);
      emit({ type: 'status', phase: 'search', message: `Resting ${secs(rest)} before the next hashtag` });
      await wait(rest, signal);
    }
  }
}

module.exports = { runSearch, searchHashtag, DEFAULT_PACING, LoginRequiredError, BlockedError };
