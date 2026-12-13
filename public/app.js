'use strict';

const $ = (id) => document.getElementById(id);
const grid = $('grid');

const state = {
  reels: new Map(), // code -> record from the server
  selected: new Set(), // codes ticked in the grid
  seen: new Set(), // codes already placed in the grid once
  filter: 'all',
  searching: false,
  downloading: false,
};
const cards = new Map(); // code -> <article>
let playing = null; // the <video> that is open right now

const BADGE = { queued: 'Queued', downloading: 'Downloading', downloaded: 'Downloaded', failed: 'Failed' };

const formatViews = (n) => {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
};

const post = async (url, body) => {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  return res.json();
};

function setStatus(message, level = 'info') {
  const el = $('status');
  el.textContent = message;
  el.className = level === 'info' ? '' : level;
}

function setLogin(loggedIn) {
  const pill = $('login-pill');
  pill.textContent = loggedIn == null ? 'Instagram: not opened yet' : loggedIn ? 'Instagram: signed in' : 'Instagram: not signed in';
  pill.className = `pill ${loggedIn == null ? '' : loggedIn ? 'on' : 'off'}`;
}

function cardFor(code) {
  const existing = cards.get(code);
  if (existing) return existing;
  const card = document.createElement('article');
  card.className = 'card';
  card.innerHTML = `
    <img class="thumb" alt="" referrerpolicy="no-referrer" loading="lazy">
    <button class="play" title="Play">&#9654;</button>
    <label class="check" title="Select for download"><input type="checkbox" aria-label="Select for download"></label>
    <span class="badge"></span>
    <div class="bar"><i></i></div>
    <footer><span class="views"></span><span class="user"></span></footer>`;
  grid.append(card);
  cards.set(code, card);
  card.querySelector('.thumb').addEventListener('error', (e) => e.target.removeAttribute('src'));
  card.querySelector('.check input').addEventListener('change', (e) => {
    if (e.target.checked) state.selected.add(code);
    else state.selected.delete(code);
    card.classList.toggle('selected', e.target.checked);
    refreshCounts();
  });
  card.querySelector('.play').addEventListener('click', () => togglePlay(code));
  return card;
}

/** New reel, or new details or status for one already in the grid. */
function showReel(reel) {
  const firstTime = !state.seen.has(reel.code);
  state.reels.set(reel.code, reel);
  state.seen.add(reel.code);
  // New finds start ticked, ready to download. Downloaded and failed ones do not.
  if (firstTime && reel.status !== 'downloaded' && reel.status !== 'failed') state.selected.add(reel.code);
  const card = cardFor(reel.code);
  const img = card.querySelector('.thumb');
  if (!card.dataset.playing && reel.thumbnail && img.getAttribute('src') !== reel.thumbnail) img.src = reel.thumbnail;
  card.querySelector('.views').textContent = reel.views != null ? `${formatViews(reel.views)} views` : 'views unknown';
  card.querySelector('.user').textContent = reel.username ? `@${reel.username}` : '';
  card.title = `${reel.caption || 'Instagram reel'}\n${reel.url}`;
  const badge = card.querySelector('.badge');
  badge.textContent = BADGE[reel.status] || '';
  badge.className = `badge ${BADGE[reel.status] ? reel.status : ''}`;
  card.classList.toggle('downloaded', reel.status === 'downloaded');
  card.classList.toggle('failed', reel.status === 'failed');
  const checked = state.selected.has(reel.code);
  card.querySelector('.check input').checked = checked;
  card.classList.toggle('selected', checked);
  card.querySelector('.bar i').style.width = `${reel.status === 'downloaded' ? 100 : reel.progress || 0}%`;
  applyFilter(reel.code);
  refreshCounts();
}

function removeReel(code) {
  state.reels.delete(code);
  state.selected.delete(code);
  state.seen.delete(code);
  const card = cards.get(code);
  if (playing && playing.card === card) stopPlaying();
  if (card) card.remove();
  cards.delete(code);
  refreshCounts();
}

function togglePlay(code) {
  const card = cards.get(code);
  if (card && card.dataset.playing) return stopPlaying();
  stopPlaying();
  const reel = state.reels.get(code);
  if (!reel) return;
  const source = reel.status === 'downloaded' && reel.file ? `/files/${encodeURIComponent(reel.file)}` : reel.videoUrl;
  if (!source) return window.open(reel.url, '_blank', 'noopener');
  const video = document.createElement('video');
  video.controls = true;
  video.playsInline = true;
  video.loop = true;
  video.src = source;
  // When the link will not play here, fall back to the reel's own page.
  video.onerror = () => {
    stopPlaying();
    window.open(reel.url, '_blank', 'noopener');
  };
  card.append(video);
  card.dataset.playing = '1';
  card.querySelector('.play').textContent = '■';
  playing = { card, video };
  video.play().catch(() => {});
}

function stopPlaying() {
  if (!playing) return;
  const { card, video } = playing;
  delete card.dataset.playing;
  card.querySelector('.play').textContent = '▶';
  video.onerror = null;
  video.pause();
  video.remove();
  playing = null;
}

function visible(code) {
  const reel = state.reels.get(code);
  if (!reel) return false;
  if (state.filter === 'selected') return state.selected.has(code);
  if (state.filter === 'downloaded') return reel.status === 'downloaded';
  if (state.filter === 'todo') return reel.status !== 'downloaded';
  return true;
}

const applyFilter = (code) => {
  const card = cards.get(code);
  if (card) card.hidden = !visible(code);
};

function applyFilterToAll() {
  for (const code of cards.keys()) applyFilter(code);
  refreshCounts();
}

function refreshCounts() {
  const reels = [...state.reels.values()];
  const downloaded = reels.filter((r) => r.status === 'downloaded').length;
  const set = (name, n) => {
    document.querySelector(`.chip[data-filter="${name}"] b`).textContent = n;
  };
  set('all', reels.length);
  set('selected', state.selected.size);
  set('downloaded', downloaded);
  set('todo', reels.length - downloaded);
  const ready = [...state.selected].filter((code) => {
    const r = state.reels.get(code);
    return r && r.status !== 'downloaded' && r.status !== 'downloading';
  }).length;
  $('download-btn').disabled = state.downloading || ready === 0;
  $('download-btn').textContent = `Download selected (${ready})`;
  $('empty').hidden = [...cards.values()].some((card) => !card.hidden);
}

function setSelection(code, on) {
  const card = cards.get(code);
  if (!card) return;
  if (on) state.selected.add(code);
  else state.selected.delete(code);
  card.querySelector('.check input').checked = on;
  card.classList.toggle('selected', on);
}

function onEvent(event) {
  switch (event.type) {
    case 'reel':
      return showReel(event.reel);
    case 'reel:remove':
      return removeReel(event.code);
    case 'status':
      return setStatus(event.message, event.level || 'info');
    case 'toast':
      return setStatus(event.message, event.level || 'warn');
    case 'tag:done':
      return setStatus(`#${event.tag}: ${event.found} reels seen, ${event.passed} kept`);
    case 'login':
      return setLogin(event.loggedIn);
    case 'search':
      state.searching = event.running;
      $('search-btn').hidden = event.running;
      $('stop-search-btn').hidden = !event.running;
      if (event.running) setStatus('Starting the search…');
      return refreshCounts();
    case 'download': {
      state.downloading = event.running;
      $('stop-download-btn').hidden = !event.running;
      $('progress-bar').style.width = event.running && event.total ? `${(event.done / event.total) * 100}%` : '0';
      return refreshCounts();
    }
    default:
  }
}

async function startSearch() {
  const res = await post('/api/search', {
    hashtags: $('hashtags').value,
    minViews: $('min-views').value,
    target: $('target').value,
    maxScrolls: $('max-scrolls').value,
    maxReels: $('max-reels').value,
    maxLookups: $('max-lookups').value,
  });
  if (res.error) setStatus(res.error, 'warn');
}

async function startDownload() {
  const ids = [...state.selected].filter((code) => {
    const r = state.reels.get(code);
    return r && r.status !== 'downloaded' && r.status !== 'downloading';
  });
  if (!ids.length) return;
  const res = await post('/api/download', { ids, minViews: $('min-views').value });
  if (res.error) return setStatus(res.error, 'warn');
  // They are in the queue now; ticks are not needed any more.
  for (const code of ids) setSelection(code, false);
  setStatus(`Queued ${ids.length} reel${ids.length === 1 ? '' : 's'}.`);
  refreshCounts();
}

$('search-btn').addEventListener('click', startSearch);
$('stop-search-btn').addEventListener('click', () => post('/api/stop-search'));
$('stop-download-btn').addEventListener('click', () => post('/api/stop-download'));
$('download-btn').addEventListener('click', startDownload);
$('hashtags').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') startSearch();
});

$('clear-btn').addEventListener('click', () => post('/api/clear'));

for (const chip of document.querySelectorAll('.chip')) {
  chip.addEventListener('click', () => {
    state.filter = chip.dataset.filter;
    for (const other of document.querySelectorAll('.chip')) other.classList.toggle('on', other === chip);
    applyFilterToAll();
  });
}

$('select-all').addEventListener('click', () => {
  for (const [code, card] of cards) {
    const reel = state.reels.get(code);
    if (!card.hidden && reel.status !== 'downloaded') setSelection(code, true);
  }
  refreshCounts();
});
$('select-none').addEventListener('click', () => {
  for (const code of cards.keys()) setSelection(code, false);
  refreshCounts();
});

$('login-btn').addEventListener('click', async () => {
  setStatus('Opening Instagram in Chrome. Sign in there; this page updates by itself.');
  const res = await post('/api/login').catch((err) => ({ error: err.message }));
  if (res.error) return setStatus(res.error, 'error');
  const until = Date.now() + 10 * 60 * 1000;
  const poll = async () => {
    const { loggedIn } = await fetch('/api/login').then((r) => r.json()).catch(() => ({}));
    setLogin(loggedIn);
    if (loggedIn) return setStatus('Signed in to Instagram.');
    if (Date.now() < until) setTimeout(poll, 3000);
  };
  poll();
});

/** Brings the grid in line with the app's current list. */
function catchUp(snapshot) {
  const live = new Set((snapshot.reels || []).map((reel) => reel.code));
  for (const code of [...cards.keys()]) if (!live.has(code)) removeReel(code);
  for (const reel of snapshot.reels || []) showReel(reel);
  setLogin(snapshot.loggedIn);
  onEvent({ type: 'search', running: Boolean(snapshot.search) });
  onEvent({ type: 'download', running: Boolean(snapshot.download) });
  if (snapshot.lastStatus) setStatus(snapshot.lastStatus.message, snapshot.lastStatus.level);
}

async function init() {
  const snapshot = await fetch('/api/state').then((r) => r.json());
  const d = snapshot.defaults || {};
  $('min-views').value = d.minViews ?? 100000;
  $('target').value = d.target ?? 50;
  $('max-scrolls').value = d.maxScrolls ?? 80;
  $('max-reels').value = d.maxReels ?? 400;
  $('max-lookups').value = d.maxLookups ?? 300;
  setLogin(snapshot.loggedIn);
  state.searching = Boolean(snapshot.search);
  state.downloading = Boolean(snapshot.download);
  $('search-btn').hidden = state.searching;
  $('stop-search-btn').hidden = !state.searching;
  $('stop-download-btn').hidden = !state.downloading;
  if (state.searching || state.downloading) setStatus('A job is still running from before.');
  else if (snapshot.lastStatus) setStatus(snapshot.lastStatus.message, snapshot.lastStatus.level);
  for (const reel of snapshot.reels) showReel(reel);
  refreshCounts();

  const events = new EventSource('/api/events');
  let firstConnect = true;
  // After the app restarts, the connection returns by itself; catch up on what was missed.
  events.onopen = () => {
    if (firstConnect) {
      firstConnect = false;
      return;
    }
    fetch('/api/state')
      .then((r) => r.json())
      .then(catchUp)
      .catch(() => {});
  };
  events.onmessage = (message) => {
    try {
      onEvent(JSON.parse(message.data));
    } catch (err) {
      console.error(err);
    }
  };
}

init();
