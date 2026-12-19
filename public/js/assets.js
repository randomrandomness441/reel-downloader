/* Assets: this project's songs and photos, and what the studio is doing with its reels. */

import { $, esc, api, act, count, secs, toast, confirmClick } from './util.js';
import { S, currentSong, chooseSong, loadStudio } from './state.js';

let editing = null; // the song the form is for: { id } when it exists, {} for a new one, null when the form is closed
let host = null;

const TAG = ([text, cls]) => `<span class="pill text ${cls}">${text}</span>`;
const STAGE = { new: ['waiting', 'dim'], separating: ['preparing', 'live'], ready: ['ready', 'ok'], failed: ['failed', 'bad'], missing: ['file gone', 'dim'] };
const STATUS = { pending: ['waiting', 'dim'], rendering: ['making', 'live'], skipped: ['too long', 'dim'], failed: ['failed', 'bad'] };

export function mountAssets(root) {
  host = root;
  editing = null;
  root.innerHTML = `
    <section class="box">
      <div class="row"><b class="grow">Songs</b><button class="primary" data-show-form>Add song</button></div>
      <p class="hint">The part of a song that goes under every reel you make here. Select one to see its finished videos on the Board.</p>
      <div id="songs" class="rows"></div>
      <form id="song-form" class="fields" hidden>
        <label class="wide">Audio file <span class="hint">mp3, wav, m4a, aac, flac, ogg</span><input id="song-file" type="file" accept=".mp3,.wav,.m4a,.aac,.flac,.ogg,audio/*"></label>
        <label>Name <input id="song-name" type="text" placeholder="e.g. Rihaayi, first 40 seconds"></label>
        <label>Start at <span class="hint">seconds into the song</span> <input id="song-start" type="number" min="0" step="0.1" value="0"></label>
        <label>Volume <span class="hint">1 is as recorded</span> <input id="song-volume" type="number" min="0.05" max="4" step="0.05" value="1"></label>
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
    const lyrics = $('song-lyrics').value;
    if (editing.id) {
      await api('PATCH', `${base()}/studio/songs/${editing.id}`, { name: $('song-name').value, start_offset: $('song-start').value, volume: $('song-volume').value, lyrics });
      toast('Song saved. Its videos will be made again.');
    } else {
      const file = $('song-file').files[0];
      if (!file) return;
      const id = await addSongFile(file, { name: $('song-name').value, start: $('song-start').value, volume: $('song-volume').value });
      if (lyrics.trim()) await api('PATCH', `${base()}/studio/songs/${id}`, { lyrics });
      toast('Song added. Tick reels on the Board to make them with it.');
    }
    showSongForm(false);
    await refresh();
  }));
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
