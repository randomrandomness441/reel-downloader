/* One card per reel, left alone unless something on it changed. */

import { esc, fmtViews, secs, urlPath } from './util.js';
import { S, currentSong } from './state.js';

export let playing = null; // the card whose video is open

const CHECK = '<label class="check"><input type="checkbox" aria-label="Select this reel"></label>';
const PLAY = '<span class="play">&#9654;</span>';
/** The two lines under a card: what it is, and one detail. */
/** A pill for a reel's written caption, when it has one. */
const editTag = (P, code) => {
  const note = P.captions && P.captions[code];
  return { v: '', html: note ? `<span class="pill tag note" title="${esc(note)}">caption</span>` : '' };
};
/** The three buttons for looking at one edited video: Post it, Edit it, throw it away. */
const reviewBar = (P, variant = false) => {
  // An edited video's cross deletes its file; a reel's cross only turns it away (nothing is deleted).
  const title = variant ? 'Throw away this edited video (deletes the file)' : 'Turn this one away (nothing is deleted)';
  return `<div class="review"><button class="primary" data-review="send">Post</button>${P.project.flow.some((i) => i.step === 'quote') ? '<button class="quiet" data-review="edit" title="Change the words or the caption">Change</button>' : ''}<button class="quiet" data-review="ignore" title="${title}" aria-label="${title}">✕</button></div>`;
};
const caption = (main, sub, extra = '') => `<footer><span class="text"><b>${main}</b><small>${sub}</small></span>${extra}</footer>`;
/** Under a failed card: Retry (again, from where it failed) and Hide (turned away; nothing is deleted). */
const failBar = (who, { render = null, hide = true } = {}) =>
  `<div class="fail"><button class="quiet" data-retry${render ? ` data-render="${render}"` : ''} aria-label="Retry ${esc(who)}" title="Try again">Retry</button>${hide ? `<button class="quiet" data-hide aria-label="Hide ${esc(who)}" title="Moves this reel to Turned away. It cannot be brought back from here.">Hide</button>` : ''}</div>`;

/** How sharp the best copy of a reel is, by its short side: 720, 1080, or 0 when unknown. */
function qualityOf(reel) {
  const better = (reel.dashHeight || 0) > (reel.videoHeight || 0);
  return Math.min(better ? reel.dashWidth || 0 : reel.videoWidth || 0, better ? reel.dashHeight || 0 : reel.videoHeight || 0);
}

/** Videos get their file only when their card is near the screen, so a long list does not open hundreds of connections at once. */
const near = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const video = entry.target;
        near.unobserve(video);
        if (video.dataset.src && !video.getAttribute('src')) {
          video.preload = 'metadata';
          video.src = video.dataset.src;
        }
      }
    }, { rootMargin: '1200px 0px' })
  : null;
const lazy = (card) => {
  for (const video of card.querySelectorAll('video[data-src]')) {
    if (near) near.observe(video);
    else video.src = video.dataset.src;
  }
};

export function reconcile(grid, items) {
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
    lazy(card);
  });
}

/** The pills a card may carry for what posting did with it. */
function postPill(P, code, renderId) {
  const posts = P.pub.posts.filter((p) => p.code === code);
  const done = renderId ? (P.pub.videos.find((v) => v.id === renderId) || {}).posted || 0 : posts.filter((p) => p.status === 'done').length;
  const everyone = P.pub.accounts.length > 0 && done >= P.pub.accounts.length;
  const waiting = posts.filter((p) => p.status === 'scheduled').sort((a, b) => a.due_at - b.due_at)[0];
  if (waiting) return { html: `<span class="pill live" title="@${esc(waiting.username)}">${esc(new Date(waiting.due_at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }))}</span>`, done, everyone };
  if (done) return { html: `<span class="pill ok">${everyone ? 'posted' : `posted ${done}/${P.pub.accounts.length}`}</span>`, done, everyone };
  return { html: '', done, everyone };
}

/** A reel that is still on Instagram. */
function foundCard(item, why = null) {
  const reel = item.reel;
  const quality = qualityOf(reel);
  const failed = reel.status === 'failed' && !why;
  const pill = why ? `<span class="pill bad" title="${esc(why)}">turned away</span>` : failed ? `<span class="pill bad" title="${esc(reel.error || '')}">failed</span>` : '';
  return {
    key: item.code,
    sig: JSON.stringify([reel.status, reel.thumbnail, reel.views, quality, reel.username, reel.caption, why]),
    html: `<article tabindex="0" class="card${why ? ' dim' : ''}" data-code="${esc(item.code)}" title="${esc(reel.caption || 'Instagram reel')}">
      <img class="media" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.classList.add('broken')" ${reel.thumbnail ? `src="${esc(reel.thumbnail)}"` : ''}>
      ${PLAY}${why ? '' : CHECK}${pill}
      <div class="bar"><i></i></div>
      ${caption(`${reel.views != null ? fmtViews(reel.views) : '–'} views`, `${reel.username ? `@${esc(reel.username)}` : ''}${quality ? ` · ${quality}p` : ''}`)}
      ${failed ? failBar(reel.username ? `@${reel.username}` : item.code) : ''}
    </article>`,
  };
}

/** A clip that is saved on this computer. */
function clipCard(P, item, why = null, review = false) {
  const { s, reel, code } = item;
  const source = s ? s.source : P.filesPrefix + reel.file;
  const length = s && s.duration != null ? s.duration : reel ? reel.duration : null;
  const side = s ? Math.min(s.width || 0, s.height || 0) : reel ? qualityOf(reel) : 0;
  const tooLong = Boolean(s && s.duration != null && P.st.songs.length && !s.fits && s.queued === 0);
  const name = reel && reel.username ? reel.username : String(source).split('/').pop().replace(/\.[^.]+$/, '');
  const post = postPill(P, code, null);
  const tag = editTag(P, code);
  const pill = why ? `<span class="pill bad" title="${esc(why)}">turned away</span>` : tooLong ? '<span class="pill dim">too long</span>' : post.html;
  return {
    key: code,
    sig: JSON.stringify([source, length, side, tooLong, name, why, post.html, tag.v, tag.html, review]),
    html: `<article tabindex="0" class="card${why ? ' dim' : ''}${review ? ' reviewing' : ''}" data-code="${esc(code)}" title="${esc(why || (tooLong ? s.fitReason || '' : ''))}">
      <video class="media" data-src="/files/${urlPath(source)}${tag.v}" preload="none" muted loop playsinline></video>
      ${PLAY}${why ? '' : CHECK}${pill}${why ? '' : tag.html}
      ${caption(esc(name), esc(why || `${secs(length)}${side ? ` · ${side}p` : ''}`))}${review ? reviewBar(P) : ''}
    </article>`,
  };
}

/** A reel in the studio: finished, being made, or one the song does not fit. */
function videoCard(P, item, review = false) {
  const { s, reel, code } = item;
  const song = currentSong(P);
  const r = song ? P.st.renders.find((x) => x.reel_id === s.id && x.song_id === song.id) : null;
  const status = r ? r.status : '';
  const file = song && r && r.output ? `/studio/media/output/${urlPath(r.output)}${editTag(P, code).v}` : '';
  const done = status === 'done' && file;
  const busy = status === 'pending' || status === 'rendering';
  const failed = status === 'failed';
  const post = postPill(P, code, done ? r.id : null);
  const tag = editTag(P, code);
  const pill =
    busy ? `<span class="pill live">${file ? 'updating' : 'making'}</span>`
    : status === 'skipped' ? `<span class="pill dim" title="${esc(r.reason || '')}">too long</span>`
    : status === 'failed' ? `<span class="pill bad" title="${esc(r.error || '')}">failed</span>`
    : post.html;
  const name = reel && reel.username ? `@${esc(reel.username)}` : '';
  const save = done ? `<a class="save" href="${file}" download="${esc(r.output.split('/').pop())}" title="Download this video to your computer">Download</a>` : '';
  // A finished video with no edited versions of its own is the original edit (made before quotes, or with the quote step off).
  const original = done && P.project.flow.some((i) => i.step === 'quote') ? '<span class="pill tag dim" title="The video as it was made, before any quote">original edit</span>' : '';
  return {
    key: code,
    renderId: done ? r.id : null,
    sig: JSON.stringify([file, status, song ? song.name : '', name, s.source, pill, review, tag.v, tag.html, failed]),
    html: `<article tabindex="0" class="card${file ? '' : ' dim'}${review ? ' reviewing' : ''}" data-code="${esc(code)}" data-reel="${esc(s.id)}">
      <video class="media" data-src="${file || `/files/${urlPath(s.source)}`}" preload="none" muted loop playsinline></video>
      ${PLAY}${done && !post.everyone ? CHECK : ''}${pill}${tag.html}${original}
      ${done ? caption(esc(song.name), name, save) : caption(secs(s.duration), name)}${review && done ? reviewBar(P) : ''}${failed ? failBar(reel && reel.username ? `@${reel.username}` : code, { render: r.id, hide: P.project.flow.some((i) => i.step === 'approve') }) : ''}
    </article>`,
  };
}

/** One edited video of a reel: its own file, tagged with its style, with the posts it has had. */
function variantCard(P, item, review) {
  const v = item.variant;
  const { reel, code } = item;
  const file = `/studio/media/output/${urlPath(v.file)}?v=${v.at}`;
  const posts = P.pub.posts.filter((p) => p.variant_id === v.id);
  const posted = posts.filter((p) => p.status === 'done');
  const waiting = posts.find((p) => p.status === 'scheduled' || p.status === 'queued' || p.status === 'posting');
  const unsure = posts.find((p) => p.status === 'unknown');
  const pill = unsure ? `<span class="pill bad" title="${esc(unsure.error || '')}">Did it post?</span> <button class="quiet" data-settle="${unsure.id}" data-posted="1">Yes, it posted</button> <button class="quiet" data-settle="${unsure.id}" data-posted="0">No, it did not</button>` : waiting ? `<span class="pill live" title="@${esc(waiting.username)}">${waiting.status === 'posting' ? 'posting' : 'waiting'}</span>` : posted.length ? `<span class="pill ok" title="${esc(posted.map((p) => '@' + p.username).join(', '))}">posted</span>` : '';
  const note = editTag(P, code);
  const name = reel && reel.username ? `@${esc(reel.username)}` : '';
  const inFlight = Boolean(waiting || unsure);
  return {
    key: item.key,
    sig: JSON.stringify([file, v.recipe, v.quote, pill, name, review, note.html]),
    html: `<article tabindex="0" class="card${review ? ' reviewing' : ''}" data-code="${esc(code)}" data-variant="${v.id}">
      <video class="media" data-src="${file}" preload="none" muted loop playsinline></video>
      ${PLAY}${inFlight || posted.length ? '' : CHECK}${pill}<span class="pill tag" title="${esc(v.quote)}">${esc(v.recipe)}</span>${note.html}
      ${caption(esc(v.quote), name, `<a class="save" href="${file}" download="${esc(v.file.split('/').pop())}" title="Download this video to your computer">Download</a>`)}${review && !posted.length && !inFlight ? reviewBar(P, true) : ''}
    </article>`,
  };
}

/** The card for an item, by what there is of it: a link, a clip, or a video. */
export function cardFor(P, item, tab) {
  if (item.variant) return variantCard(P, item, !P.runs[item.code]?.rejected && P.project.flow.some((inst) => inst.key === tab && inst.step === 'approve'));
  const { s, reel } = item;
  const why = tab === 'rejected' ? (P.runs[item.code]?.rejected?.reason || 'Turned away') : null;
  const file = s || (reel && reel.status === 'downloaded');
  if (!file) return foundCard(item, why);
  const review = !why && P.project.flow.some((inst) => inst.key === tab && inst.step === 'approve');
  // A reel the studio has taken on is shown as its video, from "being made" to "finished".
  if (!why && s && s.queued && P.project.flow.some((inst) => inst.step === 'make')) return videoCard(P, item, review);
  return clipCard(P, item, why, review);
}

/* ---------- playing a reel inside its card ---------- */

export function stopPlaying() {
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

export function togglePlay(card) {
  if (playing && playing.card === card) return stopPlaying();
  stopPlaying();
  const inline = card.querySelector('video.media');
  let video = inline;
  if (video) {
    video.muted = false;
    video.controls = true;
  } else {
    // Still on Instagram: its link plays here, over the picture.
    const reel = S.P.reels.get(card.dataset.code);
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

/** The progress bar on a card that is being downloaded. */
export function paintProgress(root) {
  for (const card of root.querySelectorAll('.card')) {
    const bar = card.querySelector('.bar i');
    if (bar) bar.style.width = `${S.P.reels.get(card.dataset.code)?.progress || 0}%`;
  }
}
