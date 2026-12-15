'use strict';

/*
 * Reel Studio, one page. The job reads top to bottom: find reels, download them, give them
 * the song, save the finished videos. The downloader's list and the Studio's tables are two
 * sources, merged here by shortcode, so each reel is one card from find to finish.
 * Songs, photos, search settings and the pipeline's details sit in three sheets behind the header.
 */

/* ---------- small things ---------- */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtViews = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K` : String(n));
const secs = (n) => (n == null ? '' : n >= 60 ? `${Math.floor(n / 60)}:${String(Math.round(n % 60)).padStart(2, '0')}` : `${n.toFixed(1)}s`);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const rememberSong = (id) => {
  try {
    if (id) localStorage.setItem('reel.song', String(id));
    else localStorage.removeItem('reel.song');
  } catch {
    /* remembering is a convenience only */
  }
};
const savedSong = () => {
  try {
    return Number(localStorage.getItem('reel.song')) || null;
  } catch {
    return null;
  }
};

async function api(method, url, body, raw) {
  const res = await fetch(url, {
    method,
    headers: raw ? { 'Content-Type': 'application/octet-stream' } : body ? { 'Content-Type': 'application/json' } : {},
    body: raw || (body ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** Runs a click handler and shows what went wrong, instead of failing quietly. */
const act = (fn) => (...args) => fn(...args).catch((err) => toast(err.message, true));

let toastTimer;
function toast(message, bad = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast${bad ? ' bad' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), bad ? 7000 : 4500);
}

/* ---------- state: the downloader's list, the Studio's tables, and who is ticked ---------- */

const dl = { reels: new Map(), selected: new Set(), mine: new Set(), searching: false, downloading: false, loggedIn: null, filled: false };
// `mine`: the reels we asked to download. They are ticked for the next step once they have arrived.
const st = { on: true, reels: [], songs: [], photos: [], renders: [], counts: {}, current: null, songId: savedSong() };

let list = { todo: [], downloaded: [], finished: [] };
let tab = null; // the tab in front: todo, downloaded or finished
let before = { todo: 0, downloaded: 0, finished: 0 }; // how many each tab held at the last drawing
let playing = null; // the card whose video is open
let statusText = 'Ready.';
let statusLevel = 'info';
let statusAt = 0;

const currentSong = () => st.songs.find((s) => s.id === st.songId) || st.songs[0] || null;

/** The shortcode a Studio reel was saved under, or null when the downloader does not know it. */
function codeOf(studioReel) {
  for (const code of dl.reels.keys()) if (studioReel.id.endsWith(`_${code}`)) return code;
  return null;
}

/** How sharp the best copy of a reel is, by its short side: 720, 1080, or 0 when unknown. */
function qualityOf(reel) {
  const better = (reel.dashHeight || 0) > (reel.videoHeight || 0);
  return Math.min(better ? reel.dashWidth || 0 : reel.videoWidth || 0, better ? reel.dashHeight || 0 : reel.videoHeight || 0);
}

/** Every reel, sorted into the step it is at. */
function split() {
  const out = { todo: [], downloaded: [], finished: [] };
  const known = new Set(); // what the Studio has seen at all
  for (const s of st.reels) {
    const code = codeOf(s);
    if (code) known.add(code);
    if (s.queued) out.finished.push({ s, reel: dl.reels.get(code) || null, code });
    else if (s.stage !== 'missing') out.downloaded.push({ s, reel: dl.reels.get(code) || null, code, key: code || `s:${s.id}` });
  }
  for (const reel of dl.reels.values()) {
    if (reel.status !== 'downloaded') out.todo.push(reel);
    // Saved a moment ago; the Studio has not seen the file yet.
    else if (!known.has(reel.code)) out.downloaded.push({ s: null, reel, code: reel.code, key: reel.code });
  }
  return out;
}

/* ---------- drawing: one card per reel, left alone unless something on it changed ---------- */

function reconcile(grid, items) {
  const have = new Map([...grid.children].map((el) => [el.dataset.key, el]));
  const live = new Set(items.map((item) => item.key));
  for (const [key, el] of have) {
    if (live.has(key)) continue;
    if (playing && playing.card === el) playing = null;
    el.remove();
    have.delete(key);
  }
  items.forEach((item, i) => {
    const old = have.get(item.key);
    if (old && old.dataset.sig === item.sig) {
      // Its place changed: move it, unless someone is watching it.
      if (grid.children[i] !== old && !(playing && playing.card === old)) grid.insertBefore(old, grid.children[i] || null);
      return;
    }
    const tmp = document.createElement('div');
    tmp.innerHTML = item.html;
    const card = tmp.firstElementChild;
    card.dataset.key = item.key;
    card.dataset.sig = item.sig;
    if (old) {
      if (playing && playing.card === old) playing = null;
      old.remove();
    }
    grid.insertBefore(card, grid.children[i] || null);
  });
}

const CHECK = '<label class="check"><input type="checkbox" aria-label="Tick"></label>';
const PLAY = '<span class="play">&#9654;</span>';
/** The two lines under a card: what it is, and one detail. */
const caption = (main, sub, extra = '') => `<footer><span class="text"><b>${main}</b><small>${sub}</small></span>${extra}</footer>`;

/** A reel that is still on Instagram. */
function todoCard(reel) {
  const quality = qualityOf(reel);
  const pill = reel.status === 'failed' ? `<span class="pill bad" title="${esc(reel.error || '')}">failed</span>` : '';
  return {
    key: reel.code,
    sig: JSON.stringify([reel.status, reel.thumbnail, reel.views, quality, reel.username, reel.caption]),
    html: `<article class="card" data-code="${esc(reel.code)}" title="${esc(reel.caption || 'Instagram reel')}">
      <img class="media" alt="" referrerpolicy="no-referrer" loading="lazy" ${reel.thumbnail ? `src="${esc(reel.thumbnail)}"` : ''}>
      ${PLAY}${CHECK}${pill}
      <div class="bar"><i></i></div>
      ${caption(`${reel.views != null ? fmtViews(reel.views) : '–'} views`, `${reel.username ? `@${esc(reel.username)}` : ''}${quality ? ` · ${quality}p` : ''}`)}
    </article>`,
  };
}

/** A reel that is saved on this Mac and not in the pipeline. */
function downloadedCard({ s, reel, code, key }) {
  const source = s ? s.source : reel.file;
  const length = s && s.duration != null ? s.duration : reel ? reel.duration : null;
  const side = s ? Math.min(s.width || 0, s.height || 0) : reel ? qualityOf(reel) : 0;
  const tooLong = Boolean(s && s.duration != null && st.songs.length && !s.fits);
  const name = reel ? reel.username : String(s ? s.id : code).slice(0, code ? -code.length - 1 : undefined);
  return {
    key,
    sig: JSON.stringify([source, length, side, tooLong, name]),
    html: `<article class="card" data-code="${esc(code || '')}" title="${esc(tooLong ? s.fitReason || '' : '')}">
      <video class="media" src="/files/${encodeURIComponent(source)}" preload="metadata" muted loop playsinline></video>
      ${PLAY}${CHECK}${tooLong ? '<span class="pill dim">too long</span>' : ''}
      ${caption(esc(name), `${secs(length)}${side ? ` · ${side}p` : ''}`)}
    </article>`,
  };
}

/** A reel in the pipeline: finished, being made, or one the song does not fit. */
function finishedCard({ s, reel, code }, song) {
  const r = song ? st.renders.find((x) => x.reel_id === s.id && x.song_id === song.id) : null;
  const status = r ? r.status : '';
  const file = song && r && r.output ? `/studio/media/output/${r.output.split('/').map(encodeURIComponent).join('/')}` : '';
  const done = status === 'done' && file;
  const busy = status === 'pending' || status === 'rendering';
  const pill =
    busy ? `<span class="pill live">${file ? 'updating' : 'making'}</span>`
    : status === 'skipped' ? `<span class="pill dim" title="${esc(r.reason || '')}">too long</span>`
    : status === 'failed' ? `<span class="pill bad" title="${esc(r.error || '')}">failed</span>`
    : '';
  const name = reel && reel.username ? `@${esc(reel.username)}` : '';
  const save = done ? `<a class="save" href="${file}" download="${esc(r.output.split('/').pop())}" title="Save this video">Save</a>` : '';
  return {
    key: code || `s:${s.id}`,
    sig: JSON.stringify([file, status, song ? song.name : '', name, s.source]),
    html: `<article class="card${file ? '' : ' dim'}" data-code="${esc(code || '')}" data-reel="${esc(s.id)}">
      <video class="media" src="${file || `/files/${encodeURIComponent(s.source)}`}" preload="metadata" muted loop playsinline></video>
      ${PLAY}${pill}
      ${done ? caption(esc(song.name), name, save) : caption(secs(s.duration), name)}    </article>`,
  };
}

/** Finished videos first, then what is being made, then what the song does not fit. */
const stageOf = (item, song) => {
  const r = song && st.renders.find((x) => x.reel_id === item.s.id && x.song_id === song.id);
  return r && r.status === 'done' && r.output ? 0 : r && (r.status === 'pending' || r.status === 'rendering') ? 1 : 2;
};

function render() {
  list = split();
  const song = currentSong();
  list.finished.sort((a, b) => stageOf(a, song) - stageOf(b, song));
  reconcile($('grid-todo'), list.todo.map(todoCard));
  reconcile($('grid-downloaded'), list.downloaded.map(downloadedCard));
  reconcile($('grid-finished'), list.finished.map((item) => finishedCard(item, song)));
  const names = Object.keys(list);
  const any = names.some((name) => list[name].length);
  $('tab-publish').hidden = !st.on;
  // Which tab is in front: at first the first one with something in it; later, a download that
  // has just arrived, since that is what waits to be done next. Never away from the Publish tab.
  if (tab !== 'publish') {
    if (tab === null || !any) tab = names.find((name) => list[name].length) || 'todo';
    else if (list.downloaded.length && !before.downloaded) tab = 'downloaded';
  }
  for (const name of names) {
    $(`n-${name}`).textContent = list[name].length || '';
    $(`sec-${name}`).hidden = name !== tab || !any;
    $(`empty-${name}`).hidden = name !== tab || list[name].length > 0;
    before[name] = list[name].length;
  }
  $('sec-publish').hidden = tab !== 'publish';
  for (const button of document.querySelectorAll('#tabs button')) button.classList.toggle('on', button.dataset.tab === tab);
  $('tabs').hidden = !any && !st.on;
  $('start').hidden = any || tab === 'publish';
  if (playing && playing.card.closest('.pane').hidden) stopPlaying();
  paintActions();
  paintProgress();
}

let renderTimer;
let booting = true; // nothing is drawn until both sources are in, so the page does not draw twice
const schedule = () => {
  if (booting) return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 120);
};

/** Ticks, the buttons of each step, and what they say. */
function paintActions() {
  for (const card of document.querySelectorAll('.card[data-key]')) {
    const on = dl.selected.has(card.dataset.key);
    card.classList.toggle('on', on);
    const box = card.querySelector('.check input');
    if (box) box.checked = on;
  }
  const todo = list.todo.filter((r) => dl.selected.has(r.code) && r.status !== 'downloading');
  const ready = list.downloaded.filter((i) => dl.selected.has(i.key));
  $('download-btn').disabled = dl.downloading || !todo.length;
  $('download-btn').textContent = todo.length ? `Download ${todo.length}` : 'Download';
  $('make-btn').hidden = !st.on;
  $('make-btn').disabled = !ready.length || !st.songs.length;
  $('make-btn').textContent = ready.length ? `Make ${count(ready.length, 'reel')}` : 'Make reels';
  $('downloaded-hint').textContent = st.songs.length ? 'Tick the reels to give the song to.' : 'Add a song first, then tick the reels to give it to.';
  const tickable = list.todo.filter((r) => r.status !== 'downloading');
  $('tick-todo').textContent = tickable.length && tickable.every((r) => dl.selected.has(r.code)) ? 'Clear ticks' : 'Tick all';
  const fittable = list.downloaded.filter((i) => !i.s || i.s.fits !== false);
  $('tick-downloaded').textContent = fittable.length && fittable.every((i) => dl.selected.has(i.code)) ? 'Clear ticks' : 'Tick the ones that fit';
  const song = currentSong();
  $('song-btn').textContent = song ? `${song.name}  ⌄` : 'Add a song';
  $('again-btn').hidden = !song;
}

function paintProgress() {
  for (const card of document.querySelectorAll('#grid-todo .card')) {
    const bar = card.querySelector('.bar i');
    if (bar) bar.style.width = `${dl.reels.get(card.dataset.code)?.progress || 0}%`;
  }
}

function setStatus(message, level = 'info') {
  statusText = message;
  statusLevel = level;
  statusAt = Date.now();
  paintStatus();
}

/** The one line at the bottom: the latest news, or while the Studio works, what it is doing. */
function paintStatus() {
  const waiting = (st.counts.pending || 0) + (st.counts.rendering || 0);
  const busy = st.on && (st.current || waiting);
  if (busy && Date.now() - statusAt > 5000) {
    const cur = st.current;
    const what = !cur ? '' : cur.kind === 'reel' ? ` · preparing ${cur.id}` : ` · ${cur.text} ${st.renders.find((r) => r.id === cur.id)?.reel_id || ''}`;
    statusText = `Making ${count(Math.max(waiting, 1), 'video')}${what}`;
    statusLevel = 'info';
  }
  $('status').textContent = statusText;
  $('status').className = statusLevel === 'info' ? '' : statusLevel;
  $('activity-btn').hidden = !st.on;
}
setInterval(paintStatus, 1500);

/* ---------- playing a reel inside its card ---------- */

function stopPlaying() {
  if (!playing) return;
  const { card, video, overlay } = playing;
  card.classList.remove('playing');
  if (overlay) video.remove();
  else {
    video.pause();
    video.muted = true;
    video.removeAttribute('controls');
  }
  playing = null;
}

function togglePlay(card) {
  if (playing && playing.card === card) return stopPlaying();
  stopPlaying();
  const inline = card.querySelector('video.media');
  let video = inline;
  if (video) {
    video.muted = false;
    video.controls = true;
  } else {
    // Still on Instagram: its link plays here, over the picture.
    const reel = dl.reels.get(card.dataset.code);
    if (!reel || !reel.videoUrl) return window.open(reel ? reel.url : 'https://www.instagram.com/', '_blank', 'noopener');
    video = document.createElement('video');
    video.className = 'media';
    video.controls = true;
    video.playsInline = true;
    video.loop = true;
    video.src = reel.videoUrl;
    video.onerror = () => {
      stopPlaying();
      window.open(reel.url, '_blank', 'noopener');
    };
    card.append(video);
  }
  card.classList.add('playing');
  playing = { card, video, overlay: video !== inline };
  video.play().catch(() => {});
}

$('tabs').addEventListener('click', (e) => {
  const button = e.target.closest('button[data-tab]');
  if (!button) return;
  tab = button.dataset.tab;
  render();
  if (tab === 'publish') refreshPublish();
});

// Where the reels, and the finished videos, are kept on this computer.
for (const [id, kind] of [
  ['folder-downloads', 'downloads'],
  ['folder-output', 'output'],
]) {
  $(id).addEventListener('click', act(() => api('POST', `/api/open/${kind}`)));
}

document.querySelector('main').addEventListener(
  'click',
  act(async (e) => {
    if (e.target.closest('.save')) return; // Save does its own thing
    const card = e.target.closest('.card');
    if (!card) return;
    if (e.target.matches('.check input')) {
      if (e.target.checked) dl.selected.add(card.dataset.key);
      else dl.selected.delete(card.dataset.key);
      return paintActions();
    }
    togglePlay(card);
  }),
);

/* ---------- publishing: a test bench for Instagram's API ---------- */

const pb = { accounts: [], videos: [], posts: [], audio: [] };

async function refreshPublish() {
  pb.audio = []; // a search belongs to the account it was made with
  try {
    if (st.on) Object.assign(pb, await api('GET', '/api/publish/state'));
  } catch {
    pb.accounts = [];
    pb.videos = [];
    pb.posts = [];
  }
  paintPublish();
}

/** Refills a drop-down, keeping what was chosen as long as it is still there. */
function fillSelect(select, items, placeholder) {
  const keep = select.value;
  select.innerHTML = `<option value="">${placeholder}</option>` + items.map(([value, text]) => `<option value="${esc(value)}">${esc(text)}</option>`).join('');
  // A drop-down only knows strings, while ids may arrive as numbers.
  select.value = items.some(([value]) => String(value) === keep) ? keep : '';
}

function paintPublish() {
  const accounts = pb.accounts.map((a) => [a.id, `@${a.username}`]);
  fillSelect($('audio-account'), accounts, 'Account');
  fillSelect($('post-account'), accounts, 'Account');
  fillSelect($('post-video'), pb.videos.map((v) => [v.id, `${v.reel_id} · ${v.song_name}`]), 'Finished video');
  fillSelect($('post-audio'), pb.audio.map((a) => [a.id, `${a.title || 'Untitled'} — ${a.artist || 'unknown artist'}`]), 'Sound to attach');
  $('accounts').innerHTML =
    pb.accounts
      .map(
        (a) =>
          `<div><span class="name">@${esc(a.username)}<small>${
            a.kind === 'facebook' ? 'Through a linked Facebook Page: can search for and attach sounds' : 'Instagram login: can post, but cannot attach sounds'
          }</small></span><button class="quiet" data-remove-account="${esc(a.id)}">Remove</button></div>`,
      )
      .join('') || '<p class="hint" style="padding:12px 0">No account connected yet.</p>';
  $('audio-results').innerHTML = pb.audio
    .map((a) => `<div><span class="name">${esc(a.title || 'Untitled')}<small>${esc(a.artist || '')}${a.duration ? ` · ${secs(a.duration / 1000)}` : ''}</small></span><button class="quiet" data-use-audio="${esc(a.id)}">Use</button></div>`)
    .join('');
  $('post-history').innerHTML = pb.posts
    .map((p) => `<div><span class="name">@${esc(p.username)}<small>${p.permalink ? `<a href="${esc(p.permalink)}" target="_blank" rel="noopener">Posted ${new Date(p.created_at).toLocaleString()}</a>` : `Failed: ${esc(p.error || '')}`}</small></span></div>`)
    .join('');
  const attach = document.querySelector('input[name="sound"]:checked').value === 'attach';
  $('post-audio').hidden = !attach;
  $('video-volume').hidden = !attach;
  $('post').disabled = !$('post-account').value || !$('post-video').value || (attach && !$('post-audio').value);
}

$('connect').addEventListener(
  'click',
  act(async () => {
    const token = $('token').value.trim();
    if (!token) return;
    const { accounts } = await api('POST', '/api/publish/accounts', { token });
    $('token').value = '';
    toast(accounts.length === 1 ? `Connected @${accounts[0].username}.` : `Connected ${accounts.length} accounts.`);
    refreshPublish();
  }),
);

const searchSounds = act(async () => {
  const account = $('audio-account').value;
  const q = $('audio-query').value.trim();
  if (!account || !q) return toast('Pick an account and type a song or artist name.');
  ({ audio: pb.audio } = await api('GET', `/api/publish/audio?${new URLSearchParams({ account, q })}`));
  paintPublish();
  if (!pb.audio.length) toast('The API found no sound by that name for this account.');
});
$('audio-search').addEventListener('click', searchSounds);
$('audio-query').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    searchSounds();
  }
});
$('sec-publish').addEventListener('change', paintPublish);

/** A button that acts on its second click. The question fades after a few seconds. */
function confirmClick(button, question, label, ms = 5000) {
  if (!button.dataset.sure) {
    button.dataset.sure = '1';
    button.textContent = question;
    // An earlier question's timer must not cancel this one.
    clearTimeout(button.confirmTimer);
    button.confirmTimer = setTimeout(() => {
      delete button.dataset.sure;
      button.textContent = label;
    }, ms);
    return false;
  }
  clearTimeout(button.confirmTimer);
  delete button.dataset.sure;
  button.textContent = label;
  return true;
}

$('post').addEventListener(
  'click',
  act(async (e) => {
    if (!confirmClick(e.currentTarget, 'Post it publicly?', 'Post test reel')) return;
    $('post-result').className = 'hint';
    $('post-result').textContent = 'Sending the video to Instagram…';
    try {
      const { permalink } = await api('POST', '/api/publish/reel', {
        accountId: $('post-account').value,
        renderId: $('post-video').value,
        sound: document.querySelector('input[name="sound"]:checked').value,
        audioId: $('post-audio').value,
        videoVolume: $('video-volume').value,
        audioName: $('audio-name').value.trim(),
        caption: $('caption').value,
      });
      $('post-result').innerHTML = `Posted. <a href="${esc(permalink)}" target="_blank" rel="noopener">View the reel</a>`;
      toast('The test reel is posted.');
    } catch (err) {
      $('post-result').className = 'hint bad';
      $('post-result').textContent = err.message;
      throw err;
    } finally {
      refreshPublish();
    }
  }),
);

/* ---------- the three steps ---------- */

async function startDownload() {
  const ids = list.todo.filter((r) => dl.selected.has(r.code) && r.status !== 'downloading').map((r) => r.code);
  if (!ids.length) return;
  await api('POST', '/api/download', { ids, minViews: $('min-views').value });
  ids.forEach((code) => dl.selected.delete(code));
  dl.mine = new Set(ids);
  toast(`Downloading ${count(ids.length, 'reel')}.`);
  return refreshDl();
}

async function makeReels() {
  const items = list.downloaded.filter((i) => i.s && dl.selected.has(i.key));
  if (!items.length) return;
  const { queued } = await api('POST', '/api/studio/reels/queue', { ids: items.map((i) => i.s.id) });
  items.forEach((i) => dl.selected.delete(i.key));
  toast(queued ? `Making ${count(queued, 'reel')} with ${st.songs.map((s) => s.name).join(', ')}. They appear under Finished.` : 'The reels are still being prepared. Try again in a moment.');
  tab = 'finished';
  return refreshSt();
}

/** Ticks every reel of a step, or clears the ticks when they all are ticked. */
function tickStep(keys) {
  const on = !keys.every((key) => dl.selected.has(key));
  for (const key of keys) on ? dl.selected.add(key) : dl.selected.delete(key);
  paintActions();
}

$('download-btn').addEventListener('click', act(startDownload));
$('make-btn').addEventListener('click', act(makeReels));
$('tick-todo').addEventListener('click', () => tickStep(list.todo.filter((r) => r.status !== 'downloading').map((r) => r.code)));
$('tick-downloaded').addEventListener('click', () => tickStep(list.downloaded.filter((i) => !i.s || i.s.fits !== false).map((i) => i.key)));
$('stop-download-btn').addEventListener('click', act(() => api('POST', '/api/stop-download')));
$('stop-search-btn').addEventListener('click', act(() => api('POST', '/api/stop-search')));
$('again-btn').addEventListener(
  'click',
  act(async (e) => {
    const song = currentSong();
    if (!confirmClick(e.currentTarget, 'Make every video again?', 'Make all again')) return;
    await api('POST', `/api/studio/songs/${song.id}/rerender`);
    toast('Every video of this song will be made again.');
    return refreshSt();
  }),
);

$('find').addEventListener(
  'submit',
  act(async (e) => {
    e.preventDefault();
    await api('POST', '/api/search', {
      hashtags: $('hashtags').value,
      minViews: $('min-views').value,
      target: $('target').value,
      maxScrolls: $('max-scrolls').value,
      maxReels: $('max-reels').value,
      maxLookups: $('max-lookups').value,
    });
  }),
);
$('clear-btn').addEventListener('click', act(async () => api('POST', '/api/clear').then(refreshDl)));

/* ---------- the two sources ---------- */

function showReel(reel) {
  const first = !dl.reels.has(reel.code);
  dl.reels.set(reel.code, reel);
  // New finds start ticked, ready to download.
  if (first && reel.status !== 'downloaded' && reel.status !== 'failed') dl.selected.add(reel.code);
  schedule();
}

function onDownload(event) {
  dl.downloading = event.running;
  $('stop-download-btn').hidden = !event.running;
  $('progress-bar').style.width = event.running && event.total ? `${(event.done / event.total) * 100}%` : '0';
  if (!event.running && dl.mine.size) {
    // What was just downloaded is ticked, ready for the next step, which opens.
    for (const code of dl.mine) if (dl.reels.get(code)?.status === 'downloaded') dl.selected.add(code);
    if (event.ok) toast(`${count(event.ok, 'reel')} saved and ticked. Press Make reels, or change the ticks first.`);
    dl.mine.clear();
    tab = 'downloaded';
  }
  schedule();
}

function onEvent(event) {
  switch (event.type) {
    case 'reel':
      return showReel(event.reel);
    case 'reel:remove':
      dl.reels.delete(event.code);
      dl.selected.delete(event.code);
      return schedule();
    case 'status':
      return setStatus(event.message, event.level || 'info');
    case 'toast':
      return toast(event.message, event.level !== 'info');
    case 'tag:done':
      return setStatus(`#${event.tag}: ${event.found} reels seen, ${event.passed} kept`);
    case 'login':
      dl.loggedIn = event.loggedIn;
      return paintLogin();
    case 'search':
      dl.searching = event.running;
      $('search-btn').hidden = event.running;
      $('stop-search-btn').hidden = !event.running;
      if (event.running) {
        setStatus('Finding reels…');
        tab = 'todo';
      }
      return schedule();
    case 'download':
      return onDownload(event);
    case 'studio':
      return refreshSt();
    case 'studio:progress':
      st.current = event.current;
      return paintStatus();
    default:
  }
}

/** Brings the page in line with the downloader's list. */
async function refreshDl() {
  const snapshot = await api('GET', '/api/state');
  const live = new Set(snapshot.reels.map((r) => r.code));
  for (const code of [...dl.reels.keys()]) if (!live.has(code)) dl.reels.delete(code);
  for (const reel of snapshot.reels) {
    if (!dl.reels.has(reel.code) && reel.status !== 'downloaded' && reel.status !== 'failed') dl.selected.add(reel.code);
    dl.reels.set(reel.code, reel);
  }
  dl.loggedIn = snapshot.loggedIn;
  $('folder-downloads').title = `Saved in ${snapshot.folders?.downloads || 'downloads/'}`;
  $('folder-output').title = `Saved in ${snapshot.folders?.output || 'output/'}`;
  if (!dl.filled) {
    dl.filled = true;
    const d = snapshot.defaults || {};
    $('min-views').value = d.minViews ?? 100000;
    $('target').value = d.target ?? 50;
    $('max-scrolls').value = d.maxScrolls ?? 80;
    $('max-reels').value = d.maxReels ?? 400;
    $('max-lookups').value = d.maxLookups ?? 300;
  }
  onEvent({ type: 'search', running: Boolean(snapshot.search) });
  onEvent({ type: 'download', running: Boolean(snapshot.download) });
  if (!dl.searching && !dl.downloading && snapshot.lastStatus) setStatus(snapshot.lastStatus.message, snapshot.lastStatus.level);
  paintLogin();
  schedule();
}

/** Brings the page in line with the Studio's tables. */
async function refreshSt() {
  if (st.on) {
    try {
      Object.assign(st, await api('GET', '/api/studio/state'));
    } catch {
      st.on = false; // the Studio is switched off in this app
    }
  }
  if (!currentSong()) st.songId = null;
  paintActions();
  paintStatus();
  if (!$('backdrop').hidden) paintSheets();
  schedule();
}

/* ---------- sheets ---------- */

function openSheet(id) {
  $('backdrop').hidden = false;
  for (const sheet of document.querySelectorAll('.sheet')) sheet.hidden = sheet.id !== id;
  if (id === 'sheet-songs') showSongForm(false);
  paintSheets();
}

function closeSheet() {
  $('backdrop').hidden = true;
}

function paintSheets() {
  if (!$('sheet-songs').hidden) paintSongs();
  if (!$('sheet-settings').hidden) paintPhotos();
  if (!$('sheet-activity').hidden) paintActivity();
}

$('song-btn').addEventListener('click', () => openSheet('sheet-songs'));
$('settings-btn').addEventListener('click', () => openSheet('sheet-settings'));
$('activity-btn').addEventListener('click', () => openSheet('sheet-activity'));
$('backdrop').addEventListener('click', (e) => {
  if (e.target === $('backdrop')) closeSheet();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSheet();
});

/* songs */

let editing = null; // the song the form is for: { id } when it exists, {} for a new one, null when the form is closed

function paintSongs() {
  const song = currentSong();
  $('songs').innerHTML =
    st.songs
      .map((s) => {
        const mine = st.renders.filter((r) => r.song_id === s.id);
        const n = (status) => mine.filter((r) => r.status === status).length;
        const making = n('pending') + n('rendering');
        const facts = [`${secs(s.duration)} long`, `${n('done')} made`, making ? `${making} being made` : '', n('skipped') ? `${n('skipped')} too long` : '', n('failed') ? `${n('failed')} failed` : ''].filter(Boolean);
        return `<div data-id="${s.id}">
          <input class="pick" type="radio" name="song" ${song && song.id === s.id ? 'checked' : ''} title="Show this song's finished videos">
          <span class="name">${esc(s.name)}<small>${facts.join(' · ')}</small></span>
          <button class="quiet" data-edit="${s.id}">Edit</button>
          <button class="quiet" data-again-song="${s.id}" title="Make every video of this song again, with other random photos">Make all again</button>
          <button class="quiet" data-delete-song="${s.id}">Delete</button>
        </div>`;
      })
      .join('') || '<p class="hint" style="padding:14px 0">No song yet.</p>';
}

/** Shows the add-or-edit form, or the list of songs. */
function showSongForm(on, song = null) {
  editing = on ? (song ? { id: song.id } : {}) : null;
  $('songs').hidden = on;
  $('song-form').hidden = !on;
  $('song-form').reset();
  $('song-msg').textContent = '';
  $('song-file').closest('label').hidden = Boolean(song);
  $('song-name').value = song ? song.name : '';
  $('song-start').value = song ? song.start_offset : 0;
  $('song-volume').value = song ? song.volume : 1;
  $('song-lyrics').value = song ? song.lyrics : '';
  $('song-form').querySelector('[type=submit]').textContent = song ? 'Save' : 'Add song';
}

$('song-form').addEventListener(
  'submit',
  act(async (e) => {
    e.preventDefault();
    const lyrics = $('song-lyrics').value;
    if (editing.id) {
      await api('PATCH', `/api/studio/songs/${editing.id}`, { name: $('song-name').value, start_offset: $('song-start').value, volume: $('song-volume').value, lyrics });
      toast('Song saved. Its videos will be made again.');
    } else {
      const file = $('song-file').files[0];
      if (!file) return;
      const query = new URLSearchParams({ filename: file.name, name: $('song-name').value || file.name.replace(/\.[^.]+$/, ''), start: $('song-start').value, volume: $('song-volume').value });
      const { id } = await api('POST', `/api/studio/songs?${query}`, null, file);
      st.songId = id;
      rememberSong(id);
      if (lyrics.trim()) await api('PATCH', `/api/studio/songs/${id}`, { lyrics });
      toast('Song added. Tick reels under Downloaded to make them with it.');
    }
    showSongForm(false);
    await refreshSt();
  }),
);

document.addEventListener('change', (e) => {
  const row = e.target.closest('.rows [data-id]');
  if (!row || !e.target.classList.contains('pick')) return;
  st.songId = Number(row.dataset.id);
  rememberSong(st.songId);
  paintSongs();
  schedule();
});

/* photos and Instagram */

function paintPhotos() {
  $('photos').innerHTML = st.photos
    .map((p) => `<figure><img src="/studio/media/photos/${encodeURIComponent(p.file.split('/').pop())}" loading="lazy" alt=""><button data-photo="${p.id}" title="Remove">&#215;</button></figure>`)
    .join('');
}

async function uploadPhotos(files) {
  let ok = 0;
  for (const file of [...files]) {
    try {
      await api('POST', `/api/studio/photos?${new URLSearchParams({ filename: file.name })}`, null, file);
      ok += 1;
    } catch (err) {
      toast(`${file.name}: ${err.message}`, true);
    }
  }
  if (ok) toast(`${count(ok, 'photo')} added. They are used from the next video on.`);
  refreshSt();
}

$('photo-files').addEventListener('change', (e) => {
  uploadPhotos(e.target.files);
  e.target.value = '';
});
const drop = $('drop');
drop.addEventListener('dragover', (e) => {
  e.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  uploadPhotos(e.dataTransfer.files);
});

function paintLogin() {
  const pill = $('login-pill');
  pill.textContent = dl.loggedIn == null ? 'Instagram: not opened yet' : dl.loggedIn ? 'Instagram: signed in' : 'Instagram: not signed in';
  pill.className = `pill text ${dl.loggedIn == null ? 'dim' : dl.loggedIn ? 'ok' : 'off'}`;
}

$('login-btn').addEventListener(
  'click',
  act(async () => {
    $('login-pill').textContent = 'Opening Instagram in Chrome. Sign in there.';
    await api('POST', '/api/login');
    const until = Date.now() + 10 * 60 * 1000;
    const poll = async () => {
      dl.loggedIn = (await api('GET', '/api/login').catch(() => ({}))).loggedIn;
      paintLogin();
      if (dl.loggedIn || Date.now() > until) return;
      setTimeout(poll, 3000);
    };
    poll();
  }),
);

/* what the Studio is doing */

const TAG = ([text, cls]) => `<span class="pill text ${cls}">${text}</span>`;
const STAGE = { new: ['waiting', 'dim'], separating: ['preparing', 'live'], ready: ['ready', 'ok'], failed: ['failed', 'bad'], missing: ['file gone', 'dim'] };
const STATUS = { pending: ['waiting', 'dim'], rendering: ['making', 'live'], skipped: ['too long', 'dim'], failed: ['failed', 'bad'] };

function paintActivity() {
  const cur = st.current;
  $('now-line').textContent = cur ? (cur.kind === 'reel' ? `Preparing ${cur.id}: ${cur.text}` : `Making ${st.renders.find((r) => r.id === cur.id)?.reel_id || 'a video'}: ${cur.text}`) : 'Idle.';
  $('pipe').innerHTML =
    st.reels
      .filter((r) => r.queued)
      .map(
        (r) => `<tr>
        <td>${esc(r.id)}</td>
        <td>${TAG(STAGE[r.stage] || [r.stage, ''])}${r.error ? `<div class="why">${esc(r.error)}</div>` : ''}</td>
        <td>${
          !r.has_audio ? '<span class="hint">no sound</span>'
          : r.stage !== 'ready' ? ''
          : `<span class="seg" data-reel="${esc(r.id)}"><button data-voice="keep" class="${r.voice_mode === 'keep' ? 'on' : ''}">Keep</button><button data-voice="mute" class="${r.voice_mode === 'mute' ? 'on' : ''}">Mute</button></span>`
        }</td>
        <td>${r.stage === 'failed' ? `<button data-retry-reel="${esc(r.id)}">Retry</button>` : ''}</td>
      </tr>`,
      )
      .join('') || '<tr><td colspan="4" class="hint">Nothing is in the pipeline.</td></tr>';
  $('queue').innerHTML =
    st.renders
      .filter((r) => r.status !== 'done')
      .map(
        (r) => `<tr>
        <td>${esc(r.reel_id)}</td><td>${esc(r.song_name)}</td><td>${TAG(STATUS[r.status] || [r.status, ''])}</td>
        <td class="why">${esc(r.error || r.reason || '')}</td><td>${r.status === 'failed' ? `<button data-again="${r.id}">Retry</button>` : ''}</td>
      </tr>`,
      )
      .join('') || '<tr><td colspan="5" class="hint">Nothing waiting.</td></tr>';
}

/* buttons inside the sheets */

document.addEventListener(
  'click',
  act(async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    const d = t.dataset;
    if (t.classList.contains('close')) return closeSheet();
    if ('showForm' in d) return showSongForm(true);
    if ('hideForm' in d) return showSongForm(false);
    if (d.edit) return showSongForm(true, st.songs.find((s) => s.id === Number(d.edit)));
    if (d.againSong) {
      await api('POST', `/api/studio/songs/${d.againSong}/rerender`);
      toast('Every video of this song will be made again.');
      return refreshSt();
    }
    if (d.deleteSong) {
      if (!confirmClick(t, 'Delete song and its videos?', 'Delete', 4000)) return;
      await api('DELETE', `/api/studio/songs/${d.deleteSong}`);
      toast('Song deleted.');
      return refreshSt();
    }
    if (d.photo) {
      await api('DELETE', `/api/studio/photos/${d.photo}`);
      return refreshSt();
    }
    if (d.voice) {
      await api('POST', `/api/studio/reels/${encodeURIComponent(t.closest('[data-reel]').dataset.reel)}/voice`, { mode: d.voice });
      toast(`The reel's own voice is ${d.voice === 'keep' ? 'kept' : 'muted'}; its video will be made again.`);
      return refreshSt();
    }
    if (d.retryReel) {
      await api('POST', `/api/studio/reels/${encodeURIComponent(d.retryReel)}/retry`);
      return refreshSt();
    }
    if (d.again) {
      await api('POST', `/api/studio/renders/${d.again}/retry`);
      return refreshSt();
    }
    if (d.removeAccount) {
      await api('DELETE', `/api/publish/accounts/${encodeURIComponent(d.removeAccount)}`);
      return refreshPublish();
    }
    if (d.useAudio) {
      $('post-audio').value = d.useAudio;
      document.querySelector('input[name="sound"][value="attach"]').checked = true;
      return paintPublish();
    }
  }),
);

/* ---------- start ---------- */

async function init() {
  await refreshDl();
  await refreshSt();
  await refreshPublish();
  booting = false;
  render();
  const events = new EventSource('/api/events');
  let first = true;
  // After the app restarts, the connection returns by itself; catch up on what was missed.
  events.onopen = () => {
    if (first) {
      first = false;
      return;
    }
    refreshDl().catch(() => {});
    refreshSt().catch(() => {});
  };
  events.onmessage = (message) => onEvent(JSON.parse(message.data));
}

// A fault must stay on screen: a page that fails quietly only looks empty.
const shown = (err) => toast(`Something went wrong in the page: ${err?.message || err}`, true);
window.addEventListener('error', (event) => shown(event.error || event.message));
window.addEventListener('unhandledrejection', (event) => shown(event.reason));

init().catch(shown);
