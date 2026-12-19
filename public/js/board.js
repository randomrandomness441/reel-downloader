/*
 * The Board: one tab for every step of the project's flow that has reels waiting for it, built from
 * the flow itself. A reel is where its runs say: waiting for the first step it has not passed, done,
 * or turned away (with the reason). The step at the front of the board has one button, named
 * after what it does, that runs it and every auto step after it.
 */

import { $, esc, api, act, count, fieldHtml, readFields, toast, confirmClick } from './util.js';
import { S, stepOf, currentSong, flowOf, hasStep, setStatus, loadPublish, loadStudio } from './state.js';
import { reconcile, cardFor, togglePlay, stopPlaying, paintProgress, playing } from './cards.js';

const cap = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** The search boxes a person emptied with × (by source step), kept empty until they type or search again. */
const emptied = new Set();

/** Every reel of the project, once, with the find and the studio's row for it. */
function itemsOf(P) {
  const items = new Map();
  for (const reel of P.reels.values()) items.set(reel.code, { code: reel.code, reel, s: null });
  for (const s of P.st.reels) {
    if (!s.code) continue;
    if (s.stage === 'missing' && !P.st.renders.some((r) => r.reel_id === s.id && r.status === 'done')) continue;
    const item = items.get(s.code);
    if (item) item.s = s;
    else items.set(s.code, { code: s.code, reel: null, s });
  }
  return [...items.values()];
}

/** The tab an item is in: the tab of the step it waits for, 'done', or 'rejected'. */
function tabOf(P, item, tabs) {
  const at = P.runs[item.code] || { passed: [], rejected: null };
  if (at.rejected) return 'rejected';
  const next = P.project.flow.find((inst) => !at.passed.includes(inst.key) && stepOf(inst.step).needs.length);
  if (!next) return 'done';
  return (tabs.find((tab) => tab.members && tab.members.has(next.key)) || { key: next.key }).key;
}

/*
 * A flow that finds, downloads, edits and posts is shown as four places, not one per step:
 * Found, Downloaded, Edited, Posted. Making and quoting are automatic and last seconds, so a reel
 * being made is still "Downloaded"; whatever is edited and not yet posted stays "Edited". Each place has
 * one button that moves its reels on. Other flows keep one tab per step.
 */
const STAGES = [
  { label: 'Found', verb: 'download', steps: ['download'] },
  { label: 'Downloaded', verb: 'edit', steps: ['validate', 'trim', 'make', 'quote'] },
  { label: 'Edited', verb: 'post', steps: ['approve', 'schedule', 'post'] },
];
const isEditingFlow = (P) => {
  const ids = P.project.flow.map((inst) => inst.step);
  return ids.includes('download') && ids.includes('post') && (ids.includes('make') || ids.includes('quote'));
};

/** The tabs of a flow, in order: a step with reels to take, then done and turned away. */
function tabsOf(P) {
  let tabs;
  if (isEditingFlow(P)) {
    tabs = [];
    for (const stage of STAGES) {
      const insts = flowOf(P).filter(({ inst, step }) => step.needs.length && stage.steps.includes(inst.step));
      if (!insts.length) continue;
      const { inst, step } = insts[0];
      tabs.push({ key: inst.key, label: stage.label, verb: stage.verb, inst, step, members: new Set(insts.map((x) => x.inst.key)) });
    }
    tabs.push({ key: 'done', label: 'Posted' }, { key: 'rejected', label: 'Turned away', quiet: true });
    return tabs;
  }
  tabs = flowOf(P)
    .filter(({ step }) => step.needs.length)
    .map(({ inst, step }) => ({ key: inst.key, label: `To ${step.verb}`, inst, step }));
  tabs.push({ key: 'done', label: 'Done' }, { key: 'rejected', label: 'Turned away' });
  return tabs;
}

const lanes = (P) => ({ browser: P.search, net: P.download });
const chainOf = (P, key) => {
  const flow = P.project.flow;
  const at = flow.findIndex((inst) => inst.key === key);
  const out = [flow[at]];
  for (let i = at + 1; i < flow.length && flow[i].gate === 'auto'; i++) out.push(flow[i]);
  return out;
};

/** What is on screen: the grouped items of this project. */
let model = { tabs: [], by: new Map(), cards: [] };

function build(P) {
  const items = itemsOf(P);
  const tabs = tabsOf(P);
  const by = new Map(tabs.map((tab) => [tab.key, []]));
  for (const item of items) (by.get(tabOf(P, item, tabs)) || by.get('done')).push(item);
  // A reel that arrives in a tab is ticked, ready for that tab's button; what was already there when the page opened is left alone.
  for (const [key, list] of by) {
    for (const item of list) {
      const was = P.seen.get(item.code);
      P.seen.set(item.code, key);
      if (was === key) continue;
      const isFirst = Boolean(tabs[0] && tabs[0].key === key);
      // Reels found on Instagram are never ticked for you (a press can be big and slow). What a step hands on is ticked, ready for
      // the next button, and so are clips a person dropped in a folder. Edited videos are ticked by you, one by one.
      const found = isFirst && tabs[0].step && tabs[0].step.id === 'download';
      if (key === 'done' || key === 'rejected') P.selected.delete(item.code);
      else if (!found && (!P.first || isFirst) && !(varied(P) && key === editedKey(tabs))) P.selected.add(item.code);
    }
  }
  P.first = false;
  expandVariants(P, tabs, by);
  model = { tabs, by, items };
  return model;
}

/*
 * A flow that edits gives each reel several edited videos (one per style). In Edited each is a card of
 * its own, tagged with its style; what has been posted moves to Posted. A reel with no edited video
 * (the quote step was off) stays one card.
 */
const varied = (P) => isEditingFlow(P) && P.project.flow.some((inst) => inst.step === 'quote');
const editedKey = (tabs) => (tabs.find((t) => t.inst && t.inst.step === 'approve' && t.members) || {}).key;
const posted = (P, v) => P.pub.posts.some((p) => p.variant_id === v.id && ['done', 'posting', 'queued', 'scheduled'].includes(p.status));

function expandVariants(P, tabs, by) {
  if (!varied(P)) return;
  const edited = editedKey(tabs);
  const mine = (code) => (P.variants || []).filter((v) => v.code === code);
  const card = (item, v) => ({ ...item, variant: v, key: `${item.code}~${v.id}` });
  const pending = [];
  const sent = [];
  for (const item of edited ? by.get(edited) || [] : []) {
    const vs = mine(item.code);
    if (!vs.length) { pending.push(item); continue; }
    for (const v of vs) (posted(P, v) ? sent : pending).push(card(item, v));
  }
  const done = [];
  for (const item of by.get('done') || []) {
    const vs = mine(item.code).filter((v) => posted(P, v));
    if (vs.length) done.push(...vs.map((v) => card(item, v)));
    else done.push(item);
  }
  if (edited) by.set(edited, pending);
  by.set('done', [...sent, ...done]);
}

/** The edited videos are told apart by their style tag; the row of tags above the cards filters them. */
// The row of filters above the cards: the editing styles on a tab of edited videos, the search words on the tab of found reels.
const isFound = (tab) => Boolean(tab && tab.step && tab.step.id === 'download');
const tagsOf = (list, tab) =>
  list.some((item) => item.variant)
    ? [...new Set(list.filter((item) => item.variant).map((item) => item.variant.recipe))]
    : isFound(tab)
    ? [...new Set(list.flatMap((item) => (item.reel && item.reel.hashtags) || []))].sort()
    : [];
const hasTag = (item, tag) => (item.variant ? item.variant.recipe === tag : ((item.reel && item.reel.hashtags) || []).includes(tag));
const shown = (P, key) => {
  const list = (model.by.get(key) || []);
  return P.tag ? list.filter((item) => hasTag(item, P.tag)) : list;
};

/* ---------- the source steps (find, your own folder) ---------- */

function sourcePanel(P, { inst, step }) {
  const [primary, ...rest] = step.config;
  const running = P.search && step.lane === 'browser';
  if (primary && primary.type === 'text') {
    return `<form class="find" data-source="${esc(inst.key)}">
      <span class="field"><input type="text" data-key="${esc(primary.key)}" value="${esc(inst.config[primary.key])}" placeholder="${esc(step.id === 'find' ? 'Find reels by hashtag, like aura or kobe' : primary.label)}" autocomplete="off" spellcheck="false"><button class="clear" type="button" data-clear-search aria-label="Clear the search box" title="Clear the search box">×</button></span>
      <button class="primary" type="submit" ${running ? 'hidden' : ''}>${esc(cap(step.label))}</button>
      <button class="quiet" type="button" data-stop-search ${running ? '' : 'hidden'}>Stop</button>
      ${rest.length ? `<details class="more"><summary>Settings</summary><div class="fields">${rest.map((f) => fieldHtml(f, inst.config[f.key])).join('')}</div></details>` : ''}
    </form>`;
  }
  return `<div class="find box" data-source="${esc(inst.key)}">
    <span class="grow"><b>${esc(step.label)}</b><br><span class="hint">${esc(step.blurb)} Folder: ${esc(P.folders.downloads || '')}</span></span>
    <button class="quiet" data-open="downloads">Open folder</button>
    <button class="primary" data-look="${esc(inst.key)}">${esc(cap(step.verb))}</button>
  </div>`;
}

/* ---------- drawing ---------- */

export function mountBoard(root) {
  root.innerHTML = `
    <div id="sources"></div>
    <p id="found-note" class="hint" hidden></p>
    <nav id="tabs" class="tabs" aria-label="Steps"></nav>
    <nav id="tags" class="tags" aria-label="Styles" hidden></nav>
    <section class="pane">
      <div class="panehead">
        <p id="hint" class="hint"></p><span class="spacer"></span>
        <button id="clear-found" class="quiet" hidden title="Forget the reels that were found but not downloaded. Downloaded reels stay.">Clear results</button>
        <button id="open-folder" class="quiet" hidden>Open folder</button>
        <span class="sizes" role="group" aria-label="Card size">
          <button class="quiet" data-size="s" title="Small cards">S</button>
          <button class="quiet" data-size="m" title="Medium cards">M</button>
          <button class="quiet" data-size="l" title="Tall cards, the shape of a reel">L</button>
          <button class="quiet" data-size="xl" title="Big reels, whole card on one screen">XL</button>
        </span>
        <button id="tick" class="quiet">Tick all</button>
        <button id="edit-sel" class="quiet" hidden></button>
        <button id="stop-download" class="quiet" hidden>Stop</button>
        <button id="act-alone" class="quiet" hidden></button>
        <button id="act" class="primary" disabled></button>
      </div>
      <div id="edit-pop" class="box pop" hidden>
        <label>Quote <span id="edit-quote-hint" class="hint">empty: the next one from the list</span>
          <textarea id="edit-quote" rows="2" maxlength="160" placeholder="Make them wonder how you stay so calm."></textarea>
        </label>
        <label>Closing quote <span class="hint">after the reel ends, while the song plays on</span>
          <input id="edit-end" type="text" maxlength="90" placeholder="Discipline is the loudest flex.">
        </label>
        <label>Caption <span class="hint">under each of these reels when posted. Empty keeps what is there</span>
          <textarea id="edit-caption" rows="2" maxlength="2200" placeholder="Rihaayi 🎶 #reels #explore"></textarea>
        </label>
        <div class="row end"><span id="edit-who" class="hint"></span><button id="edit-cancel" class="quiet">Cancel</button><button id="edit-apply" class="primary">Apply</button></div>
      </div>
      <div id="post-pop" class="box pop" hidden>
        <label class="wide">Caption <span class="hint">optional. The same one under every reel in this batch</span>
          <textarea id="batch-caption" rows="2" placeholder="Rihaayi 🎶 #reels #explore"></textarea>
        </label>
        <div class="row end"><span id="post-who" class="hint"></span><button id="post-confirm" class="primary"></button></div>
      </div>
      <div id="post-history" class="rows posted"></div>
      <div id="grid" class="grid"></div>
      <p id="empty" class="empty" hidden></p>
    </section>
    <div id="start" class="start" hidden></div>`;
  wire(root);
  paintBoard();
}

/** How big the cards are: kept in the browser, applied to the grid as a class. */
function setSize(size) {
  try { localStorage.setItem('cardSize', size); } catch {}
  applySize();
}
function applySize() {
  let size = 'm';
  try { size = localStorage.getItem('cardSize') || 'm'; } catch {}
  const grid = $('grid');
  if (grid) grid.className = `grid size-${size}`;
  document.querySelectorAll('button[data-size]').forEach((b) => b.classList.toggle('on', b.dataset.size === size));
}

let wired = null;
function wire(root) {
  wired = root;
  root.addEventListener('click', act(async (e) => {
    const P = S.P;
    if (e.target.closest('.save')) return; // Download does its own thing
    const clear = e.target.closest('[data-clear-search]');
    if (clear) {
      // The × empties the search box and puts the cursor in it; the words already searched stay where they are.
      const form = clear.closest('form');
      emptied.add(form.dataset.source); // stays empty through the redraws of the search line
      const box = form.querySelector('input[type=text]');
      box.value = '';
      return box.focus();
    }
    const retry = e.target.closest('[data-retry]');
    if (retry) return retryCard(retry, retry.closest('.card'));
    const hide = e.target.closest('[data-hide]');
    if (hide) {
      // Hide turns the reel away, and it cannot be brought back from here: the first press only asks.
      if (secondPress(hide, 'Hide?')) return;
      const card = hide.closest('.card');
      return review('ignore', card.dataset.code, undefined, card.dataset.key);
    }
    const tagButton = e.target.closest('button[data-tag]');
    if (tagButton) {
      P.tag = tagButton.dataset.tag;
      return paintBoard();
    }
    const size = e.target.closest('button[data-size]');
    if (size) return setSize(size.dataset.size);
    const tabButton = e.target.closest('button[data-tab]');
    if (tabButton) {
      P.tab = tabButton.dataset.tab;
      P.follow = null; // the person chose where to look
      stopPlaying();
      return paintBoard();
    }
    if (e.target.closest('[data-stop-search]')) return api('POST', '/api/stop-search');
    if (e.target.closest('#stop-download')) return api('POST', '/api/stop-download');
    const open = e.target.closest('[data-open]');
    if (open || e.target.closest('#open-folder')) return api('POST', `/api/p/${P.id}/open/${open ? open.dataset.open : tabStepIsAfterMake(P) ? 'output' : 'downloads'}`);
    const look = e.target.closest('[data-look]');
    if (look) return run(look.dataset.look, []);
    if (e.target.closest('#clear-found')) {
      const btn = $('clear-found');
      if (!confirmClick(btn, `Clear ${btn.dataset.n} found reels? Press again`, 'Clear results', 5000)) return;
      const res = await api('POST', `/api/p/${S.P.id}/clear`);
      S.P.tag = '';
      S.P.selected.clear();
      await loadFound();
      toast(`Cleared ${count((res.cleared || []).length || Number(btn.dataset.n), 'found reel')}. Downloaded reels stay.`);
      return paintBoard();
    }
    if (e.target.closest('#tick')) return tickTab();
    if (e.target.closest('#act-alone')) return press({ single: true });
    if (e.target.closest('#act')) return press();
    if (e.target.closest('#post-confirm')) return confirmPost();
    if (e.target.closest('#edit-sel')) return openEdit();
    if (e.target.closest('#edit-cancel')) return ($('edit-pop').hidden = true);
    if (e.target.closest('#edit-apply')) return applyEdit();
    const st = e.target.closest('[data-settle]');
    if (st) {
      await api('POST', `/api/p/${S.P.id}/publish/settle`, { id: Number(st.dataset.settle), posted: st.dataset.posted === '1' });
      await loadPublish();
      return paintBoard();
    }
    const rv = e.target.closest('[data-review]');
    // Throwing a video away deletes its file: the first press asks, the second (within 3 seconds) does it.
    if (rv && rv.dataset.review === 'ignore' && secondPress(rv, rv.closest('.card').dataset.variant ? 'Delete video?' : 'Turn away?')) return;
    if (rv) return review(rv.dataset.review, rv.closest('.card').dataset.code, rv.closest('.card').dataset.variant, rv.closest('.card').dataset.key);
    const card = e.target.closest('.card');
    if (!card) return;
    if (e.target.matches('.check input')) {
      if (e.target.checked) P.selected.add(card.dataset.key);
      else P.selected.delete(card.dataset.key);
      return paintActions();
    }
    togglePlay(card);
  }));
  // A card can be played from the keyboard: Enter or Space on it, as a click on its picture.
  root.addEventListener('keydown', (e) => {
    if ((e.key !== 'Enter' && e.key !== ' ') || !e.target.classList || !e.target.classList.contains('card')) return;
    e.preventDefault();
    const media = e.target.querySelector('.media');
    if (media) media.click();
  });
  // Typing in a search box that was emptied with × brings the box back to normal: what is typed is what is kept.
  root.addEventListener('input', (e) => {
    const form = e.target.closest ? e.target.closest('form[data-source]') : null;
    if (form && e.target.value) emptied.delete(form.dataset.source);
  });
  root.addEventListener('submit', act(async (e) => {
    const form = e.target.closest('form[data-source]');
    if (!form) return;
    e.preventDefault();
    emptied.delete(form.dataset.source);
    const inst = S.P.project.flow.find((i) => i.key === form.dataset.source);
    const step = stepOf(inst.step);
    const config = readFields(form, step.config);
    await run(inst.key, [], config);
  }));
}

/** A button that needs a second press within 3 seconds: the first press only changes its words. False on the second press. */
function secondPress(button, armedText) {
  if (button.dataset.armed) return false;
  const idle = { text: button.textContent, aria: button.getAttribute('aria-label') };
  button.dataset.armed = '1';
  button.textContent = armedText;
  button.setAttribute('aria-label', armedText);
  button.classList.add('armed');
  setTimeout(() => {
    if (!button.isConnected) return;
    delete button.dataset.armed;
    button.textContent = idle.text;
    if (idle.aria) button.setAttribute('aria-label', idle.aria);
    button.classList.remove('armed');
  }, 3000);
  return true;
}

/** Retry: a failed video is made again; a found reel whose download failed is downloaded again. */
async function retryCard(button, card) {
  const P = S.P;
  if (button.dataset.render) {
    await api('POST', `/api/p/${P.id}/studio/renders/${button.dataset.render}/retry`);
    await loadStudio(P);
    return paintBoard();
  }
  const tab = model.tabs.find((t) => t.key === P.tab);
  if (!tab || !tab.inst) return;
  return run(tab.inst.key, [card.dataset.code]);
}

/** One reel, looked at: Send (it goes on, and posts), Ignore (turned away), Re-edit (the next style and quote). */
async function review(action, code, variantId, key) {
  const P = S.P;
  if (action === 'edit') {
    // Edit on one card: that video alone is ticked, and the panel opens for it.
    P.selected.clear();
    P.selected.add(key || code);
    paintActions();
    $('edit-pop').hidden = true;
    return openEdit();
  }
  if (action === 'send') {
    const gate = P.project.flow.find((inst) => inst.step === 'approve');
    const item = model.items.find((x) => x.code === code);
    const extra = variantId ? { variantIds: [Number(variantId)] } : hasStep('make', P) && item ? { renderIds: [videoCardId(P, item)].filter(Boolean) } : {};
    return run(gate.key, [code], undefined, extra);
  }
  const res = await api('POST', `/api/p/${P.id}/review`, variantId ? { action, variant: Number(variantId) } : { code, action });
  if (res.variants) { P.variants = res.variants; P.captions = res.captions; P.selected.delete(key); paintBoard(); }
  return res;
}

/** The edit panel over the ticked reels: opens with what the one reel has, or empty for several. */
function openEdit() {
  const P = S.P;
  const mine = ticked(P, P.tab);
  if (!mine.length) return;
  const pop = $('edit-pop');
  if (!pop.hidden) return (pop.hidden = true);
  const one = mine.length === 1 ? mine[0] : null;
  const v = one && one.variant;
  $('edit-quote').value = v ? v.quote : '';
  $('edit-end').value = v && v.endQuote ? v.endQuote : '';
  $('edit-caption').value = one ? P.captions[one.code] || '' : '';
  $('edit-who').textContent = `${count(mine.length, 'edited video')}, drawn again from the made video; the made video is kept`;
  pop.hidden = false;
  $('edit-quote').focus();
}

async function applyEdit() {
  const P = S.P;
  const mine = ticked(P, P.tab);
  if (!mine.length) return;
  const only = mine.length === 1 ? mine[0].variant : null;
  // What was left as it was is not "changed": a quote that is still the one shown is not sent again.
  const changed = (box, was) => (only && box.trim() === (was || '').trim() ? '' : box);
  const body = {
    action: 'edit',
    variants: mine.filter((item) => item.variant).map((item) => item.variant.id),
    codes: [...new Set(mine.filter((item) => !item.variant).map((item) => item.code))],
    quote: changed($('edit-quote').value, only && only.quote),
    endQuote: changed($('edit-end').value, only && only.endQuote),
  };
  const caption = $('edit-caption').value;
  // A caption is sent when it was changed (one video can be cleared), or typed for several. A reel's own caption is left alone otherwise.
  const had = mine.length === 1 ? P.captions[mine[0].code] || '' : '';
  const captionChanged = mine.length === 1 ? caption !== had : Boolean(caption.trim());
  if (captionChanged) body.caption = caption;
  // Nothing changed at all: Edit still means "try the next quote", as the button says.
  if (!body.quote.trim() && !body.endQuote.trim() && !captionChanged) body.again = true;
  $('edit-apply').disabled = true;
  try {
    const res = await api('POST', `/api/p/${P.id}/review`, body);
    P.variants = res.variants;
    P.captions = res.captions;
    $('edit-pop').hidden = true;
    toast(`Edited ${count(mine.length, 'video')}. Look at them, tick the ones to post, and press Post.`);
    paintBoard();
  } finally {
    $('edit-apply').disabled = false;
  }
}

const tabStepIsAfterMake = (P) => {
  const flow = P.project.flow;
  const at = flow.findIndex((inst) => inst.key === P.tab);
  return at >= 0 && flow.slice(0, at).some((inst) => inst.step === 'make');
};

/** Starts a step over some reels. The page learns what happens from the events that follow. */
async function run(key, codes, config, extra = {}) {
  const P = S.P;
  const res = await api('POST', `/api/p/${P.id}/run`, { step: key, codes, config, ...extra });
  const inst = P.project.flow.find((i) => i.key === key);
  const chain = res.steps.map((k) => cap(stepOf(P.project.flow.find((i) => i.key === k).step).verb)).join(' → ');
  if (codes.length) {
    P.follow = new Set(codes); // the board goes where they go
    toast(`${cap(stepOf(inst.step).verb)} ${count(codes.length, 'reel')}${res.steps.length > 1 ? ` (${chain})` : ''}.`);
  }
  return res;
}

function ticked(P, tab) {
  return shown(P, tab).filter((item) => P.selected.has(item.key || item.code));
}

/** The tab in front: the last one chosen, else the first with something in it. */
function frontTab(P) {
  const have = (key) => (model.by.get(key) || []).length > 0;
  if (!P.tab || !model.by.has(P.tab)) P.tab = null;
  if (!P.tab) P.tab = model.tabs.find((t) => have(t.key))?.key || model.tabs[0].key;
  return P.tab;
}

function tickTab() {
  const P = S.P;
  const list = shown(P, P.tab).filter(selectable);
  const on = !list.every((item) => P.selected.has(item.key || item.code));
  for (const item of list) on ? P.selected.add(item.key || item.code) : P.selected.delete(item.key || item.code);
  paintActions();
}

const selectable = (item) => item.reel?.status !== 'downloading' && !(item.s && item.s.queued && cardIsBusy(item));
const cardIsBusy = (item) => S.P.st.renders.some((r) => r.reel_id === item.s.id && (r.status === 'pending' || r.status === 'rendering'));

const needsSong = (P, tab) => !P.st.songs.length && chainOf(P, tab.key).some((inst) => inst.step === 'make');

function press({ single = false } = {}) {
  const P = S.P;
  const tab = model.tabs.find((t) => t.key === P.tab);
  if (!tab || !tab.inst) return;
  if (!single && needsSong(P, tab)) return $('song-quick').click(); // the first song is one step
  const list = ticked(P, tab.key);
  if (!list.length) return;
  if (single) return run(tab.key, list.map((item) => item.code), undefined, { single: true });
  if (tab.step.config.some((f) => f.key === 'caption')) {
    // Posting goes out under people's names: the button opens a panel, and the panel's button sends.
    $('post-pop').hidden = !$('post-pop').hidden;
    $('batch-caption').value = tab.inst.config.caption || '';
    return paintActions();
  }
  // Reviewed reels go on as the videos in front of you, to the accounts in turn.
  const picked = list.filter((item) => item.variant).map((item) => item.variant.id);
  const extra = tab.inst.step === 'approve' && picked.length ? { variantIds: picked } : tab.inst.step === 'approve' && hasStep('make', P) ? { renderIds: list.map((item) => videoCardId(P, item)).filter(Boolean) } : {};
  return run(tab.key, [...new Set(list.map((item) => item.code))], undefined, extra);
}

async function confirmPost() {
  const P = S.P;
  const tab = model.tabs.find((t) => t.key === P.tab);
  const list = ticked(P, tab.key);
  if (!list.length) return;
  if (!P.pub.accounts.length) return (location.hash = '#/accounts');
  const extra = { caption: $('batch-caption').value };
  // With songs, each ticked reel posts the video of the song in front, not every song's.
  if (hasStep('make', P)) extra.renderIds = list.map((item) => videoCardId(P, item)).filter(Boolean);
  $('post-pop').hidden = true;
  const res = await run(tab.key, list.map((item) => item.code), undefined, extra);
  return res;
}

function videoCardId(P, item) {
  const song = currentSong(P);
  const r = song && item.s ? P.st.renders.find((x) => x.reel_id === item.s.id && x.song_id === song.id && x.status === 'done') : null;
  return r ? r.id : null;
}

/** Ticks, and the buttons of the front tab, and what they say. */
export function paintActions() {
  if (!wired) return;
  const P = S.P;
  for (const card of wired.querySelectorAll('.card[data-key]')) {
    const on = P.selected.has(card.dataset.key);
    card.classList.toggle('on', on);
    const box = card.querySelector('.check input');
    if (box) box.checked = on;
  }
  const tab = model.tabs.find((t) => t.key === P.tab);
  const list = shown(P, P.tab);
  const mine = tab && tab.inst ? ticked(P, tab.key) : [];
  const button = $('act');
  if (tab && tab.inst) {
    const chain = chainOf(P, tab.key);
    const busy = lanes(P)[tab.step.lane] || P.busyElsewhere;
    button.hidden = false;
    const noSong = needsSong(P, tab);
    button.disabled = noSong ? false : !mine.length || Boolean(busy) || (tab.step.config.some((f) => f.key === 'caption') && P.pub.posting);
    // The button names everything one press does: "Download & make 3".
    const verbs = chain.map((inst) => stepOf(inst.step).verb);
    // In the four places a press is named by the places it crosses: "Download & edit", "Edit", "Post".
    const places = [...new Set(chain.map((inst) => STAGES.find((s) => s.steps.includes(inst.step))?.verb).filter(Boolean))];
    const what = tab.verb ? cap(places.join(' & ')) : cap(verbs.length > 3 ? `${verbs[0]} … ${verbs[verbs.length - 1]}` : verbs.join(' & '));
    button.textContent = noSong ? 'Add a song' : P.pub.posting && tab.step.config.some((f) => f.key === 'caption') ? `Posting ${P.pub.posting.done}/${P.pub.posting.total}…` : mine.length ? `${what} ${mine.length}` : what;
    button.title = chain.length > 1 ? chain.map((inst) => stepOf(inst.step).label).join(' → ') : '';
    // When one press does several things, the first can be done on its own.
    const alone = $('act-alone');
    alone.hidden = !(chain.length > 1 && mine.length) || (tab.verb && places.length < 2); // only when the press crosses places
    alone.disabled = Boolean(busy);
    alone.textContent = `${cap(tab.step.verb)} only ${mine.length}`;
  } else {
    button.hidden = true;
    $('act-alone').hidden = true;
  }
  const tickable = list.filter(selectable);
  $('tick').hidden = !tab || !tab.inst || !tickable.length;
  const clearBtn = $('clear-found');
  clearBtn.hidden = !(isFound(tab) && (model.by.get(tab.key) || []).length);
  clearBtn.dataset.n = String(isFound(tab) ? (model.by.get(tab.key) || []).length : 0);
  const reviewing = Boolean(tab && tab.inst && tab.inst.step === 'approve');
  $('edit-sel').hidden = !reviewing || !P.project.flow.some((i) => i.step === 'quote');
  $('edit-sel').disabled = !mine.length;
  $('edit-sel').textContent = mine.length ? `Change ${mine.length}` : 'Change';
  if (!mine.length || !reviewing) $('edit-pop').hidden = true;
  $('tick').textContent = tickable.length && tickable.every((item) => P.selected.has(item.key || item.code)) ? 'Clear ticks' : 'Tick all';
  $('stop-download').hidden = !(P.download && tab && tab.step && tab.step.lane === 'net');
  $('open-folder').hidden = !tab || !tab.inst || !list.length;
  // the post panel
  const pop = $('post-pop');
  if (!mine.length) pop.hidden = true;
  const accounts = P.pub.accounts;
  $('post-who').textContent = P.pub.posting ? `Posting${P.pub.posting.current ? ` as @${P.pub.posting.current.username}` : ''}…` : accounts.length ? accounts.map((a) => `@${a.username}`).join(', ') : '';
  $('post-confirm').disabled = Boolean(P.pub.posting) || (accounts.length > 0 && !mine.length);
  $('post-confirm').textContent = accounts.length ? `${tab && tab.step && tab.step.id === 'schedule' ? 'Schedule' : 'Post'} ${count(mine.length, 'video')} to ${count(accounts.length, 'account')}` : 'Add an account first';
  $('post-history').innerHTML = tab && tab.step && tab.step.config.some((f) => f.key === 'caption')
    ? P.pub.posts
        .slice(0, 3)
        .map((p) => {
          const what = p.status === 'done' ? `<a href="${esc(p.permalink)}" target="_blank" rel="noopener">Posted ${new Date(p.created_at).toLocaleString()}</a>` : p.status === 'failed' ? `Failed: ${esc(p.error || '')}` : p.status === 'unknown' ? 'Check Instagram: it may have gone out' : p.status === 'posting' ? 'Posting now…' : p.status === 'scheduled' ? `Scheduled for ${new Date(p.due_at).toLocaleString()}` : 'Waiting its turn';
          return `<div><span class="name">@${esc(p.username)} · ${esc(p.song || p.code)}<small>${what}</small></span></div>`;
        })
        .join('')
    : '';
}

export function paintBoard() {
  if (!wired || !S.P) return;
  const P = S.P;
  build(P);
  // A button on Home asked for a tab: it opens there, with the finished reels in it ticked for the next press.
  if (S.goTab && S.goTab.pid === P.id) {
    const wanted = S.goTab.tab;
    S.goTab = null;
    P.tab = wanted;
    P.follow = null;
    P.selected.clear(); // the finished reels of that tab are what is ticked, nothing else
    for (const item of model.by.get(wanted) || []) if (item.s && P.st.renders.some((r) => r.reel_id === item.s.id && r.status === 'done')) P.selected.add(item.code);
  }
  let front = frontTab(P);
  // After a press, the board goes where the reels went: when none of them are left here, to the tab holding most.
  if (P.follow && P.follow.size) {
    const holds = (key) => (model.by.get(key) || []).filter((item) => P.follow.has(item.code)).length;
    if (!holds(front)) {
      const best = model.tabs.map((t, i) => ({ key: t.key, n: holds(t.key), i })).filter((t) => t.n).sort((a, b) => b.n - a.n || b.i - a.i)[0];
      if (best) front = P.tab = best.key;
    }
  }
  const flow = flowOf(P);
  // sources
  const sources = flow.filter(({ step }) => !step.needs.length);
  const sourceHtml = sources.map((s) => sourcePanel(P, s)).join('');
  const sourcesEl = $('sources');
  // Typing in a search field is never interrupted by a redraw: only the buttons around it change.
  if (sourcesEl.dataset.sig !== JSON.stringify([sources.map((s) => s.inst.key), P.search, P.folders.downloads])) {
    const typed = [...sourcesEl.querySelectorAll('input[type=text]')].map((el) => [el.dataset.key, el.value]);
    sourcesEl.innerHTML = sourceHtml;
    sourcesEl.dataset.sig = JSON.stringify([sources.map((s) => s.inst.key), P.search, P.folders.downloads]);
    for (const [key, value] of typed) {
      const el = sourcesEl.querySelector(`input[data-key="${key}"]`);
      if (el && value) el.value = value;
    }
    // A box the person emptied with × stays empty, although the saved search still names the old words.
    for (const form of sourcesEl.querySelectorAll('form[data-source]')) if (emptied.has(form.dataset.source)) form.querySelector('input[type=text]').value = '';
  }
  // tabs
  const tabsHtml = model.tabs
    .map((tab) => `<button data-tab="${esc(tab.key)}" aria-pressed="${tab.key === front}" class="${tab.key === front ? 'on' : ''}${tab.quiet ? ' quiet-tab' : ''}">${esc(tab.label)} <span class="count">${(model.by.get(tab.key) || []).length || ''}</span></button>`)
    .join('');
  if ($('tabs').dataset.html !== tabsHtml) { // rewritten only when it changed, so a focused tab keeps its focus
    $('tabs').innerHTML = tabsHtml;
    $('tabs').dataset.html = tabsHtml;
  }
  $('tabs').style.setProperty('--n', model.tabs.length);
  const total = model.items.length;
  $('tabs').hidden = !total;
  $('start').hidden = total > 0;
  $('start').innerHTML = total ? '' : startText(P, sources);
  const tab = model.tabs.find((t) => t.key === front);
  // the row of style tags, when this tab holds edited videos of more than one style
  const here = model.by.get(front) || [];
  const styles = tagsOf(here, tab);
  // A filter from another tab means nothing here: drop it before anything is counted under it.
  if (P.tag && !styles.includes(P.tag)) P.tag = '';
  // On the found tab: which searches the reels came from, and that a new search adds to them.
  const note = $('found-note');
  const listed = shown(P, front).length; // the reels under the filter in front
  const names = styles.length > 6 ? `${styles.slice(0, 6).join(', ')} and ${styles.length - 6} more` : styles.join(', ');
  note.hidden = !isFound(tab) || !here.length;
  note.textContent = `Showing ${count(listed, 'reel')}${names ? ` from: ${names}` : ''}. New searches are added to these; Clear results starts fresh.`;
  const all = here;
  const pretty = (r) => (isFound(tab) ? `#${r}` : r);
  $('tags').hidden = styles.length < 2;
  const tagsHtml = styles.length < 2 ? '' : [['', 'All', all.length], ...styles.map((r) => [r, pretty(r), all.filter((i) => hasTag(i, r)).length])].map(([key, label, n]) => `<button data-tag="${esc(key)}" aria-pressed="${(P.tag || '') === key}" class="${(P.tag || '') === key ? 'on' : ''}">${esc(label)} <span class="count">${n}</span></button>`).join('');
  if ($('tags').dataset.html !== tagsHtml) {
    $('tags').innerHTML = tagsHtml;
    $('tags').dataset.html = tagsHtml;
  }
  const list = shown(P, front);
  applySize();
  reconcile($('grid'), list.map((item) => cardFor(P, item, front)));
  $('grid').hidden = !total;
  $('empty').hidden = !total || list.length > 0;
  $('empty').textContent = emptyText(tab);
  $('hint').textContent = hintFor(P, tab);
  if (playing && !$('grid').contains(playing.card)) stopPlaying();
  paintActions();
  paintProgress($('grid'));
}

function startText(P, sources) {
  const first = sources[0];
  if (!first) return '<h2>Nothing here yet.</h2><p>This project has no step that brings reels in.</p>';
  if (first.step.id === 'find') return `<h2>Find reels.<br>Make them yours.</h2><p>Type a hashtag above. Reels with enough views are listed here; tick the ones you like and press the button.</p>`;
  return `<h2>Add some clips.</h2><p>Drop videos in <b>${esc(P.folders.downloads || 'the project folder')}</b>, then press the button above.</p>`;
}

const emptyText = (tab) => (!tab ? '' : tab.key === 'done' ? 'Nothing is posted yet.' : tab.key === 'rejected' ? 'Nothing has been turned away.' : tab.step.id === 'approve' ? 'No edited videos yet. Edit your downloaded reels first.' : `Nothing is waiting to ${tab.step.verb}.`);

function hintFor(P, tab) {
  if (!tab || !tab.inst) return tab && tab.key === 'rejected' ? 'These stay saved here with the reason they were turned away.' : '';
  if (tab.step.id === 'make' && !P.st.songs.length) return 'Add a song first (Assets), then tick the reels to give it to.';
  // A button that is greyed out says why: nothing is ticked yet.
  if (shown(P, tab.key).some(selectable) && !ticked(P, tab.key).length) return `Tick the reels you want to ${tab.verb || tab.step.verb}, then press the button.`;
  return tab.step.blurb;
}

/** Brings the studio's wording up to date (the status line and the busy buttons) without redrawing cards. */
export function boardChanged() {
  paintBoard();
}
