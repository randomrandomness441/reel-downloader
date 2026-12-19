/*
 * Reel Studio. A sidebar (Home, the projects, Accounts, Steps) and one screen at a time, chosen by
 * the address: #/ home, #/p/3 a project's board, #/p/3/flow its flow, #/p/3/assets its songs and
 * photos, #/accounts, #/steps. Each project is its own world; the accounts are shared.
 */

import { $, esc, act, toast, later } from './util.js';
import { S, openProject, loadCatalog, loadFound, loadStudio, loadPublish, setStatus } from './state.js';
import { paintSidebar, paintStatus, progress, wireShell, refreshProjects } from './shell.js';
import { mountHome, paintHome } from './home.js';
import { mountAccounts, paintLogin } from './accounts.js';
import { mountSteps } from './steps-page.js';
import { mountProject, repaintProject } from './project.js';
import { addSongFile, stopPreview } from './assets.js';

let view = { name: 'home' }; // the screen on screen: { name, pid, which }
let token = 0; // a screen that finished loading after the user moved on is dropped

async function route() {
  const mine = ++token;
  stopPreview(); // a song playing from the Assets page stops when any other screen is shown
  const parts = (location.hash || '#/').replace(/^#\/?/, '').split('/').filter(Boolean);
  // A board tab asked for from Home is for that project only: any other screen drops it.
  if (S.goTab && !(parts[0] === 'p' && Number(parts[1]) === S.goTab.pid)) S.goTab = null;
  const main = $('view');
  window.scrollTo(0, 0);
  if (parts[0] === 'p' && Number(parts[1])) {
    const pid = Number(parts[1]);
    const P = openProject(pid);
    main.innerHTML = '<p class="hint loading">Loading…</p>';
    paintSidebar();
    try {
      await Promise.all([loadFound(P), loadStudio(P)]);
      await loadPublish(P);
    } catch (err) {
      if (mine !== token) return;
      main.innerHTML = `<p class="empty">${esc(err.message)}. <a href="" id="retry">Try again</a> · <a href="#/">Back to Home</a></p>`;
      main.querySelector('#retry').addEventListener('click', (e) => { e.preventDefault(); route(); });
      return;
    }
    if (mine !== token) return;
    view = { name: 'project', pid, which: mountProject(main, parts[2]) };
  } else if (parts[0] === 'accounts') {
    view = { name: 'accounts' };
    await mountAccounts(main);
  } else if (parts[0] === 'steps') {
    view = { name: 'steps' };
    mountSteps(main);
  } else {
    view = { name: 'home' };
    await mountHome(main);
  }
  paintSidebar();
  paintStatus();
}

/** After a burst of changes, once: bring what is on screen in line with the data. */
const repaint = later(() => {
  if (view.name === 'project') repaintProject(view.which);
  else if (view.name === 'home') paintHome().catch(() => {});
  paintStatus();
}, 120);

const reloadFound = later(async () => {
  if (view.name !== 'project') return repaint();
  await loadFound().catch(() => {});
  repaint();
}, 200);

const reloadStudio = later(async () => {
  if (view.name !== 'project') return repaint();
  await Promise.all([loadStudio(), loadPublish()]).catch(() => {});
  repaint();
}, 200);

function onEvent(event) {
  const P = S.P;
  const mine = Boolean(P && view.name === 'project' && event.project === P.id);
  switch (event.type) {
    case 'reel':
      if (mine) P.reels.set(event.reel.code, event.reel);
      return repaint();
    case 'reel:remove':
      if (mine) {
        P.reels.delete(event.code);
        P.selected.delete(event.code);
      }
      return repaint();
    case 'runs':
    case 'project':
      return mine || view.name === 'home' ? reloadFound() : undefined;
    case 'status':
      setStatus(event.message, event.level || 'info');
      return paintStatus();
    case 'toast':
      return toast(event.message, event.level !== 'info');
    case 'tag:done':
      setStatus(`#${event.tag}: ${event.found} reels seen, ${event.passed} kept`);
      return paintStatus();
    case 'login':
      S.loggedIn = event.loggedIn;
      return paintLogin();
    case 'search':
      if (P) {
        if (event.project === P.id) {
          P.search = event.running;
          if (event.running) P.tab = null; // show what is found, as it comes
        } else P.busyElsewhere = event.running;
      }
      if (event.running) setStatus('Finding reels…');
      return view.name === 'home' ? repaint() : P && mine ? repaint() : undefined;
    case 'download':
      if (mine) P.download = event.running;
      progress(event.running ? event.done : 0, event.running ? event.total : 0);
      if (!event.running && event.ok) reloadFound();
      return repaint();
    case 'studio':
      return reloadStudio();
    case 'studio:progress':
      if (P) P.st.current = event.current;
      return paintStatus();
    default:
  }
}

// The song button: with a hidden file chooser, so the first song is one step.
$('song-quick').addEventListener('change', act(async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  await addSongFile(file);
  toast('Song added. Tick reels and press Make.');
  await reloadStudio();
}));

async function init() {
  wireShell();
  await Promise.all([loadCatalog(), refreshProjects()]);
  window.addEventListener('hashchange', route);
  await route();
  const events = new EventSource('/api/events');
  let first = true;
  // After the app restarts, the connection returns by itself; catch up on what was missed.
  events.onopen = () => {
    if (first) {
      first = false;
      return;
    }
    route().catch(() => {});
  };
  events.onmessage = (message) => onEvent(JSON.parse(message.data));
}

// A fault must stay on screen: a page that fails quietly only looks empty.
const shown = (err) => toast(`Something went wrong in the page: ${err?.message || err}`, true);
window.addEventListener('error', (event) => shown(event.error || event.message));
window.addEventListener('unhandledrejection', (event) => shown(event.reason));

init().catch(shown);
