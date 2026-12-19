/* What the page knows. One object, read by every screen, filled by the loaders below. */

import { api } from './util.js';

export const S = {
  projects: [], // the home page's numbers, one per project
  templates: [],
  steps: [],
  stepById: new Map(),
  loggedIn: null,
  accounts: [], // the posting accounts, shared by every project
  P: null, // the project on screen
  goTab: null, // a board tab to open first, from a button on Home: { pid, tab }
  status: { text: 'Ready.', level: 'info', at: 0 },
};

export const stepOf = (id) => S.stepById.get(id) || { id, label: id, verb: id, needs: [], gives: null, config: [], group: 'prepare', blurb: '' };

export async function loadCatalog() {
  const { steps, groups } = await api('GET', '/api/steps');
  S.steps = steps;
  S.groups = groups;
  S.stepById = new Map(steps.map((step) => [step.id, step]));
}

export async function loadProjects() {
  const { projects, templates } = await api('GET', '/api/projects');
  S.projects = projects;
  S.templates = templates;
}

const rememberSong = (pid, id) => {
  try {
    if (id) localStorage.setItem(`reel.song.${pid}`, String(id));
    else localStorage.removeItem(`reel.song.${pid}`);
  } catch {
    /* remembering is a convenience only */
  }
};
const savedSong = (pid) => {
  try {
    return Number(localStorage.getItem(`reel.song.${pid}`)) || null;
  } catch {
    return null;
  }
};

/** An empty record for a project, before anything has been loaded into it. */
function blank(pid) {
  return {
    id: pid,
    project: { id: pid, name: '', flow: [] },
    runs: {},
    filesPrefix: '',
    reels: new Map(), // the finds, by shortcode
    search: false,
    download: false,
    busyElsewhere: false,
    folders: {},
    st: { on: true, reels: [], songs: [], photos: [], renders: [], counts: {}, current: null },
    pub: { accounts: [], videos: [], posts: [], posted: {}, adding: null, note: null, posting: null },
    selected: new Set(),
    songId: savedSong(pid),
    tab: null,
    seen: new Map(), // code -> the tab it was last in: a reel that arrives in a tab is ticked
    first: true,
  };
}

export function openProject(pid) {
  if (!S.P || S.P.id !== pid) S.P = blank(pid);
  return S.P;
}

export const currentSong = (P = S.P) => P.st.songs.find((s) => s.id === P.songId) || P.st.songs[0] || null;
export function chooseSong(id) {
  S.P.songId = id;
  rememberSong(S.P.id, id);
}

/** The finds and the runs: what the Board is drawn from. */
export async function loadFound(P = S.P) {
  const snap = await api('GET', `/api/p/${P.id}/state`);
  if (S.P !== P) return; // the person has gone to another project since
  P.project = snap.project;
  P.runs = snap.runs;
  P.variants = snap.variants || [];
  P.captions = snap.captions || {};
  P.filesPrefix = snap.filesPrefix;
  P.reels = new Map(snap.reels.map((reel) => [reel.code, reel]));
  P.search = snap.search;
  P.download = snap.download;
  P.busyElsewhere = snap.busyElsewhere;
  P.folders = snap.folders || {};
  P.defaults = snap.defaults;
  S.loggedIn = snap.loggedIn;
  if (snap.lastStatus && S.status.at === 0) setStatus(snap.lastStatus.message, snap.lastStatus.level);
}

/** The studio's tables for the project (songs, photos, videos). */
export async function loadStudio(P = S.P) {
  try {
    Object.assign(P.st, await api('GET', `/api/p/${P.id}/studio/state`), { on: true });
  } catch {
    P.st.on = false; // the studio is switched off in this app
  }
  if (!currentSong(P)) P.songId = null;
}

export async function loadPublish(P = S.P) {
  try {
    const s = P.st.on ? await api('GET', `/api/p/${P.id}/publish/state`) : {};
    Object.assign(P.pub, { accounts: s.accounts || [], videos: s.videos || [], posts: s.posts || [], posted: s.posted || {}, adding: s.adding || null, note: s.note || null, posting: s.posting || null });
  } catch {
    Object.assign(P.pub, { accounts: [], videos: [], posts: [], posted: {}, adding: null, posting: null });
  }
  S.accounts = P.pub.accounts;
}

export function setStatus(text, level = 'info') {
  S.status = { text, level, at: Date.now() };
}

/** The flow as a project says it, with each instance's step beside it. */
export const flowOf = (P = S.P) => P.project.flow.map((inst) => ({ inst, step: stepOf(inst.step) }));
export const hasStep = (id, P = S.P) => P.project.flow.some((inst) => inst.step === id);
