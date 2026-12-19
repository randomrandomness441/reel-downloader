/* Assets: this project's songs and photos, and what the studio is doing with its reels. */

import { $, esc, api, act, count, secs, toast, confirmClick } from './util.js';
import { S, currentSong, chooseSong, loadStudio } from './state.js';

let editing = null; // the song the form is for: { id } when it exists, {} for a new one, null when the form is closed
let host = null;
let saving = false; // a save of the form is going on

const TAG = ([text, cls]) => `<span class="pill text ${cls}">${text}</span>`;
const STAGE = { new: ['waiting', 'dim'], separating: ['preparing', 'live'], ready: ['ready', 'ok'], failed: ['failed', 'bad'], missing: ['file gone', 'dim'] };
const STATUS = { pending: ['waiting', 'dim'], rendering: ['making', 'live'], skipped: ['too long', 'dim'], failed: ['failed', 'bad'] };

export function mountAssets(root) {
  host = root;
  editing = null;
  stopPlaying();
  root.innerHTML = `
    <section class="box">
      <div class="row"><b class="grow">Songs</b><button class="primary" data-show-form>Add song</button></div>
      <p class="hint">The part of a song that goes under every reel you make here. Select one to see its finished videos on the Board.</p>
      <div id="songs" class="rows"></div>
      <form id="song-form" class="fields" hidden>
        <label class="wide">Audio file <span class="hint">mp3, wav, m4a, aac, flac, ogg</span><input id="song-file" type="file" accept=".mp3,.wav,.m4a,.aac,.flac,.ogg,audio/*"></label>
        <label>Name <input id="song-name" type="text" placeholder="e.g. Rihaayi, first 40 seconds"></label>
        <label>Volume <span class="hint">1 is as recorded</span> <input id="song-volume" type="number" min="0.05" max="4" step="0.05" value="1"></label>
        <div class="wide" style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
          <label>Start at <span class="hint">seconds into the song</span> <input id="song-start" type="number" min="0" step="any" value="0"></label>
          <label>End at <span class="hint">seconds; empty = to the end</span> <input id="song-end" type="number" min="0" step="any" placeholder="to the end"></label>
        </div>
        <div class="wide row"><button type="button" class="quiet" id="song-play" data-play="form" title="Plays only the part between Start and End, as typed">Play</button><span id="song-used" class="hint"></span></div>
        <label class="wide">Lyrics <span class="hint">optional. A line may start with its time in the song, like [00:31.20]</span>
          <textarea id="song-lyrics" rows="5" placeholder="[00:31.20] first line&#10;[00:35.80] second line"></textarea>
        </label>
        <div class="wide row end"><span id="song-msg" class="hint"></span><button type="button" class="quiet" data-hide-form>Cancel</button><button class="primary" type="submit">Add song</button></div>
      </form>
    </section>
    <section class="box">
      <b>Photos</b>
      <p class="hint">They fill the time after a reel ends, and sit blurred behind reels that are not upright. With none, stills from the reel itself are used.</p>
      <label id="drop" class="drop"><input id="photo-files" type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" multiple hidden><b>Add photos</b> or drop them here</label>
      <div id="photos" class="thumbs"></div>
    </section>
    <section class="box">
      <b>What the studio is doing</b>
      <p id="now-line" class="hint"></p>
      <h3 class="gtitle">Reels in the pipeline</h3>
      <table class="tbl"><thead><tr><th>Reel</th><th>Stage</th><th>Reel's own voice</th><th></th></tr></thead><tbody id="pipe"></tbody></table>
      <h3 class="gtitle">Videos</h3>
      <table class="tbl"><thead><tr><th>Reel</th><th>Song</th><th>Status</th><th>Why</th><th></th></tr></thead><tbody id="queue"></tbody></table>
    </section>`;
  wire(root);
  paintAssets();
}

export function paintAssets() {
  if (!$('songs')) return;
  paintSongs();
  $('photos').innerHTML = S.P.st.photos
    .map((p) => `<figure><img src="/studio/media/photos/${encodeURIComponent(p.file.split('/').pop())}" loading="lazy" alt=""><button data-photo="${p.id}" title="Remove">&#215;</button></figure>`)
    .join('');
  paintPipeline();
}

function paintSongs() {
  if (editing) return; // the form is open: leave it alone
  const st = S.P.st;
  const song = currentSong();
  $('songs').innerHTML =
    st.songs
      .map((s) => {
        const mine = st.renders.filter((r) => r.song_id === s.id);
        const n = (status) => mine.filter((r) => r.status === status).length;
        const making = n('pending') + n('rendering');
        // A song cut to a part says which part: the videos use only that.
        const part = s.end_offset != null ? `part ${secs(s.start_offset)} to ${secs(s.end_offset)}` : '';
        const facts = [part || `${secs(s.duration)} long`, `${n('done')} made`, making ? `${making} being made` : '', n('skipped') ? `${n('skipped')} too long` : '', n('failed') ? `${n('failed')} failed` : ''].filter(Boolean);
        return `<div data-id="${s.id}">
          <input class="pick" type="radio" name="song" ${song && song.id === s.id ? 'checked' : ''} title="Show this song's finished videos">
          <span class="name">${esc(s.name)}<small>${facts.join(' · ')}</small></span>
          <button class="quiet" data-play="list-${s.id}" title="Play only the part from Start to End">${playingKey === `list-${s.id}` ? 'Stop' : 'Play'}</button>
          <button class="quiet" data-edit="${s.id}">Edit</button>
          <button class="quiet" data-again-song="${s.id}" title="Make every video of this song again, with other random photos">Make all again</button>
          <button class="quiet" data-delete-song="${s.id}">Delete</button>
        </div>`;
      })
      .join('') || '<p class="hint" style="padding:14px 0">No song yet.</p>';
}

/* ---------- playing a part ---------- */

// One player for the page, so one song plays at a time. The preview is the raw part of the file: the volume
// and the +6 dB bass boost are applied only in the finished video.
let player = null;
let playingKey = null; // 'list-<id>' or 'form' while something plays
let stopAt = null; // seconds into the file where this preview ends, or null for the end of the file
let stopTimer = null; // fires at stopAt: timeupdate comes only about four times a second

const mediaUrl = (rel) => `/studio/media/songs/${encodeURIComponent(String(rel).split('/').pop())}`;

/** Stops whatever plays. The Assets page calls this when it is left. */
export function stopPreview() {
  stopPlaying();
}

function stopPlaying() {
  clearTimeout(stopTimer);
  stopTimer = null;
  if (player) {
    player.pause();
    player.removeAttribute('src');
    player.load();
  }
  playingKey = null;
  stopAt = null;
  paintPlayButtons();
}

function paintPlayButtons() {
  if (!host) return;
  host.querySelectorAll('[data-play]').forEach((b) => (b.textContent = b.dataset.play === playingKey ? 'Stop' : 'Play'));
}

/** Plays `src` from its own start to `end` (seconds in the file), or to its end. A second press on the same button stops it. */
function playPart(key, src, end = null) {
  if (playingKey === key) return stopPlaying();
  if (!player) {
    player = new Audio();
    player.addEventListener('timeupdate', () => {
      if (stopAt != null && player.currentTime >= stopAt) stopPlaying();
    });
    player.addEventListener('ended', stopPlaying);
  }
  stopAt = end;
  playingKey = key;
  player.src = src;
  player.play().then(() => armStop(key)).catch(() => {
    if (playingKey === key) stopPlaying();
  });
  paintPlayButtons();
}

/** Schedules the stop at `stopAt` from where playback is now (the start of the part), so it lands within about 50 ms. */
function armStop(key) {
  clearTimeout(stopTimer);
  if (stopAt == null || playingKey !== key) return;
  stopTimer = setTimeout(() => {
    if (playingKey === key) stopPlaying();
  }, Math.max(0, (stopAt - player.currentTime) * 1000));
}

/** What a song's Play button plays: its slice when it has one, else the original from Start (with a media fragment to End). */
function previewOf(song) {
  if (song.slice_file) return { src: mediaUrl(song.slice_file), end: null };
  const end = song.end_offset ?? null;
  return { src: `${mediaUrl(song.file)}#t=${song.start_offset}${end != null ? `,${end}` : ''}`, end };
}

// The same rules as the server (worker.js checkPart): a part is at least 1.5 s, End may sit 0.05 s past the length.
const MIN_PART = 1.5;
const END_SLACK = 0.05;

/** The same checks the server makes on a save, so a wrong Start or End is said before the save. */
function partProblem(start, end, length) {
  if (!Number.isFinite(start) || start < 0 || start >= length) return `Start must be inside the song (0 to ${length.toFixed(1)} s).`;
  if (!Number.isFinite(end)) return 'End must be a number of seconds.';
  if (end > length + END_SLACK) return `End cannot be later than the song's length (${length.toFixed(1)} s).`;
  if (end < start + MIN_PART) return `End must be at least ${MIN_PART} s later than Start.`;
  return '';
}

/** The length of a song file as this browser reads it, or null when it cannot be read here (the server checks then). */
function fileLength(file) {
  return new Promise((resolve) => {
    const audio = new Audio();
    const url = URL.createObjectURL(file);
    const timer = setTimeout(() => done(null), 5000); // a file this browser cannot read in time: the server decides
    const done = (value) => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(value);
    };
    audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

/** The End field as a number, or null when it is empty (to the end of the song). */
const endValue = () => ($('song-end').value.trim() === '' ? null : Number($('song-end').value));

/** The song being edited, from the last state, or null for a new one. */
const editingSong = () => (editing && editing.id ? S.P.st.songs.find((s) => s.id === editing.id) : null);

/** Shows what the typed Start and End make: its length, or why they cannot be saved. */
function paintFormLength() {
  const song = editingSong();
  const start = Number($('song-start').value) || 0;
  const end = endValue();
  const problem = end == null || !song ? '' : partProblem(start, end, song.duration);
  let used = '';
  if (problem) used = problem;
  else if (end != null) used = `Uses ${(end - start).toFixed(1)} s`;
  else if (song) used = `Uses ${(song.duration - start).toFixed(1)} s, to the end of the song`;
  $('song-used').textContent = used;
  $('song-used').className = problem ? 'hint bad' : 'hint';
}

/** Plays the form's Start and End as typed, from the original file (the slice may not match them yet). */
function playForm() {
  const song = editingSong();
  if (!song) return;
  const start = Number($('song-start').value) || 0;
  const end = endValue();
  const problem = end == null ? '' : partProblem(start, end, song.duration);
  if (problem) return toast(problem, true);
  playPart('form', `${mediaUrl(song.file)}#t=${start}${end != null ? `,${end}` : ''}`, end);
}

function playSong(key) {
  if (playingKey === key) return stopPlaying();
  if (key === 'form') return playForm();
  const song = S.P.st.songs.find((s) => s.id === Number(key.slice('list-'.length)));
  if (song) {
    const p = previewOf(song);
    playPart(key, p.src, p.end);
  }
}

function paintPipeline() {
  const st = S.P.st;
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

/** Shows the add-or-edit form, or the list of songs. */
function showSongForm(on, song = null) {
  stopPlaying();
  editing = on ? (song ? { id: song.id } : {}) : null;
  $('songs').hidden = on;
  $('song-form').hidden = !on;
  $('song-form').reset();
  $('song-msg').textContent = '';
  $('song-file').closest('label').hidden = Boolean(song);
  $('song-name').value = song ? song.name : '';
  $('song-start').value = song ? song.start_offset : 0;
  $('song-end').value = song && song.end_offset != null ? song.end_offset : '';
  $('song-play').hidden = !song;
  $('song-volume').value = song ? song.volume : 1;
  $('song-lyrics').value = song ? song.lyrics : '';
  $('song-form').querySelector('[type=submit]').textContent = song ? 'Save' : 'Add song';
  paintFormLength();
  if (!on) paintSongs();
}

const base = () => `/api/p/${S.P.id}`;
const refresh = async () => {
  await loadStudio();
  paintAssets();
};

/** Adds a song file and makes it the one in front. */
export async function addSongFile(file, extra = {}) {
  const query = new URLSearchParams({ filename: file.name, name: extra.name || file.name.replace(/\.[^.]+$/, ''), start: extra.start ?? 0, volume: extra.volume ?? 1 });
  const { id } = await api('POST', `${base()}/studio/songs?${query}`, null, file);
  chooseSong(id);
  return id;
}

async function uploadPhotos(files) {
  let ok = 0;
  for (const file of [...files]) {
    try {
      await api('POST', `${base()}/studio/photos?${new URLSearchParams({ filename: file.name })}`, null, file);
      ok += 1;
    } catch (err) {
      toast(`${file.name}: ${err.message}`, true);
    }
  }
  if (ok) toast(`${count(ok, 'photo')} added. They are used from the next video on.`);
  await refresh();
}

function wire(root) {
  root.addEventListener('submit', act(async (e) => {
    if (e.target.id !== 'song-form') return;
    e.preventDefault();
    // One save at a time: a second press while an upload runs must not upload the file again.
    if (saving) return;
    saving = true;
    try {
      const lyrics = $('song-lyrics').value;
      if (editing.id) {
        await api('PATCH', `${base()}/studio/songs/${editing.id}`, { name: $('song-name').value, start_offset: $('song-start').value, end_offset: $('song-end').value, volume: $('song-volume').value, lyrics });
        toast('Song saved.');
      } else {
        const file = $('song-file').files[0];
        if (!file) return;
        const end = endValue();
        if (end != null) {
          // Only a WAV's length is exact here; a compressed file (a VBR MP3 can read short) is left to the server's probe.
          const length = /\.wav$/i.test(file.name) ? await fileLength(file) : null;
          const problem = length == null ? '' : partProblem(Number($('song-start').value) || 0, end, length);
          if (problem) throw new Error(problem);
        }
        const id = await addSongFile(file, { name: $('song-name').value, start: $('song-start').value, volume: $('song-volume').value });
        // From here on the song exists: a save that fails (a bad End, a failed cut) is retried as a plain save, never a second upload.
        editing = { id };
        await loadStudio();
        // The end is set after the upload, when the song's length is known to the server.
        const patch = end != null ? { start_offset: $('song-start').value, end_offset: $('song-end').value } : {};
        if (lyrics.trim()) patch.lyrics = lyrics;
        if (Object.keys(patch).length) await api('PATCH', `${base()}/studio/songs/${id}`, patch);
        toast('Song added. Tick reels on the Board to make them with it.');
      }
      showSongForm(false);
      await refresh();
    } finally {
      saving = false;
    }
  }));
  root.addEventListener('input', (e) => {
    if (e.target.id === 'song-start' || e.target.id === 'song-end') paintFormLength();
  });
  root.addEventListener('change', act(async (e) => {
    if (e.target.id === 'photo-files') {
      const files = e.target.files;
      await uploadPhotos(files);
      e.target.value = '';
      return;
    }
    const row = e.target.closest('#songs [data-id]');
    if (row && e.target.classList.contains('pick')) {
      chooseSong(Number(row.dataset.id));
      paintSongs();
    }
  }));
  const drop = root.querySelector('#drop');
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', act(async (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    await uploadPhotos(e.dataTransfer.files);
  }));
  root.addEventListener('click', act(async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    const d = t.dataset;
    if (d.play) return playSong(d.play);
    if ('showForm' in d) return showSongForm(true);
    if ('hideForm' in d) return showSongForm(false);
    if (d.edit) return showSongForm(true, S.P.st.songs.find((s) => s.id === Number(d.edit)));
    if (d.againSong) {
      await api('POST', `${base()}/studio/songs/${d.againSong}/rerender`);
      toast('Every video of this song will be made again.');
      return refresh();
    }
    if (d.deleteSong) {
      if (!confirmClick(t, 'Delete song and its videos?', 'Delete', 4000)) return;
      await api('DELETE', `${base()}/studio/songs/${d.deleteSong}`);
      if (playingKey === `list-${d.deleteSong}`) stopPlaying();
      toast('Song deleted.');
      return refresh();
    }
    if (d.photo) {
      await api('DELETE', `${base()}/studio/photos/${d.photo}`);
      return refresh();
    }
    if (d.voice) {
      await api('POST', `${base()}/studio/reels/${encodeURIComponent(t.closest('[data-reel]').dataset.reel)}/voice`, { mode: d.voice });
      toast(`The reel's own voice is ${d.voice === 'keep' ? 'kept' : 'muted'}; its video will be made again.`);
      return refresh();
    }
    if (d.retryReel) {
      await api('POST', `${base()}/studio/reels/${encodeURIComponent(d.retryReel)}/retry`);
      return refresh();
    }
    if (d.again) {
      await api('POST', `${base()}/studio/renders/${d.again}/retry`);
      return refresh();
    }
  }));
}
