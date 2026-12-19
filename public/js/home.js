/* Home: every project with its flow and its numbers, and what each account has been asked to do. */

import { $, esc, api, act, count, toast } from './util.js';
import { S, stepOf } from './state.js';
import { go, refreshProjects, openNewProject } from './shell.js';

const KIND = {
  lookup: 'view-count requests',
  page_open: 'pages opened',
  scroll: 'scrolls',
  download_cdn: 'direct downloads',
  download_ytdlp: 'downloads',
  window_open: 'Chrome windows',
  post: 'posts',
  post_failed: 'failed posts',
};
const QUIET = new Set(['post_failed']);

const kinds = (flow) =>
  flow
    .map(({ step, gate }) => `<span class="chip ${gate === 'auto' ? 'auto' : ''}" title="${gate === 'auto' ? 'starts by itself' : 'you start it'}">${esc(stepOf(step).label)}</span>`)
    .join('<i>›</i>');

/** The steps whose reels a person edits: the board's Downloaded tab is the first of them in the flow. */
const EDIT_STEPS = ['validate', 'trim', 'make', 'quote'];

/** The one thing this project is waiting for you to do, and the board tab that shows it when there is one. */
function nextAction(p) {
  if (p.busy.search) return { text: 'Searching…' };
  if (p.busy.download) return { text: 'Downloading…' };
  const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  if (p.unsure) return { text: `Check ${n(p.unsure, 'post', 'posts')} on Instagram` };
  if (p.toPost) return { text: `${n(p.toPost, 'edited video', 'edited videos')} to review and post` };
  if (p.toEdit) return { text: `${n(p.toEdit, 'reel', 'reels')} ready to edit`, tab: (p.flow.find((inst) => EDIT_STEPS.includes(inst.step)) || {}).key };
  if (p.saved) return { text: 'All caught up' };
  return { text: p.found ? 'Pick reels to download' : 'Find reels' };
}

function projectCard(p) {
  const num = (n, label) => (n ? `<span><b>${n}</b> ${label}</span>` : '');
  const next = nextAction(p);
  // With a board tab to show, the line is a button that opens it (a button, not a link: the card is a link itself).
  const line = next.tab
    ? `<p class="next"><button type="button" class="go" data-go-tab="${esc(next.tab)}">${esc(next.text)} <span aria-hidden="true">›</span></button></p>`
    : `<p class="next ${p.unsure ? 'bad' : ''}">${esc(next.text)}</p>`;
  return `<a class="pcard" href="#/p/${p.id}" data-project="${p.id}">
    <h3>${esc(p.name)}</h3>
    ${line}
    <div class="nums">
      <span><b>${p.found}</b> found</span><span><b>${p.saved}</b> saved</span>
      ${num(p.finished, 'made')}${num(p.scheduled, 'scheduled')}${num(p.posted, 'posted')}${num(p.rejected, 'turned away')}
    </div>
  </a>`;
}

/** What each account did: a card per account, with its week as small columns and its kinds as bars. */
export function activityHtml(m, { only = null, extra = () => '' } = {}) {
  const actors = new Map(); // actor -> { kinds: Map(kind -> {today, week}), days: Map(day -> n) }
  for (const row of m.rows) {
    const a = actors.get(row.actor) || actors.set(row.actor, { kinds: new Map(), days: new Map() }).get(row.actor);
    const sum = a.kinds.get(row.kind) || a.kinds.set(row.kind, { today: 0, week: 0 }).get(row.kind);
    sum.week += row.n;
    if (row.day === m.today) sum.today += row.n;
    if (!QUIET.has(row.kind)) a.days.set(row.day, (a.days.get(row.day) || 0) + row.n);
  }
  // Accounts that have done nothing still get a card, so a quiet one is visible too.
  for (const username of S.accounts.map((a) => `@${a.username}`)) if (!actors.has(username)) actors.set(username, { kinds: new Map(), days: new Map() });
  if (!actors.has('finder')) actors.set('finder', { kinds: new Map(), days: new Map() });
  const days = [];
  for (let t = Date.parse(`${m.since}T12:00:00`); days.length < 7; t += 86400000) days.push(new Intl.DateTimeFormat('sv-SE').format(new Date(t)));
  const tall = Math.max(1, ...[...actors.values()].flatMap((a) => [...a.days.values()])); // one scale, so accounts can be compared
  const list = [...actors].filter(([name]) => (only ? only === name : true)).sort(([a], [b]) => (a === 'finder' ? -1 : b === 'finder' ? 1 : a.localeCompare(b)));
  return list
    .map(([actor, a]) => {
      const title = actor === 'finder' ? `Finder account${m.finder ? ` <small>@${esc(m.finder)}</small>` : ''}` : esc(actor);
      const sub = actor === 'finder' ? 'Searches and downloads' : 'Posts from its own Chrome window';
      const top = Math.max(1, ...[...a.kinds.values()].map((c) => c.week));
      return `<div class="acard">
        <header><b>${title}</b><span class="hint grow">${sub}</span>${extra(actor)}</header>
        ${a.days.size ? `<div class="week" title="Requests per day, the last 7 days, on the same scale for every account">${days.map((d) => `<i style="height:${Math.max(a.days.get(d) ? 6 : 2, ((a.days.get(d) || 0) / tall) * 100)}%" class="${d === m.today ? 'today' : ''}" title="${d}: ${a.days.get(d) || 0}"></i>`).join('')}</div>` : ''}
        ${
          a.kinds.size
            ? `<table class="kinds">${[...a.kinds].map(([kind, c]) => `<tr class="${QUIET.has(kind) ? 'bad' : ''}"><td>${esc(KIND[kind] || kind)}</td><td class="bar"><i style="width:${(c.week / top) * 100}%"></i></td><td class="n">${c.today}<small> today</small></td><td class="n">${c.week}<small> in 7 days</small></td></tr>`).join('')}</table>`
            : '<p class="hint">Nothing yet. Counts start with the next search or post.</p>'
        }
      </div>`;
    })
    .join('');
}

export async function mountHome(root) {
  root.innerHTML = `
    <div class="homehead"><h2>Projects</h2><span class="spacer"></span><button id="new-project" class="primary">New project</button></div>
    <div id="projects" class="pgrid"></div>
`;
  root.addEventListener('click', act(async (e) => {
    if (e.target.closest('#new-project')) openNewProject();
    const target = e.target.closest('[data-go-tab]');
    if (target) {
      // The button sits inside the card's link: this press goes to the board's tab instead of the card's default.
      e.preventDefault();
      const pid = Number(target.closest('.pcard').dataset.project);
      S.goTab = { pid, tab: target.dataset.goTab }; // the board opens this tab, with its finished reels ticked
      return go(`#/p/${pid}`);
    }
  }));
  await paintHome();
}

export async function paintHome() {
  if (!$('projects')) return;
  await refreshProjects();
  $('projects').innerHTML = S.projects.map(projectCard).join('');
  const pub = await api('GET', '/api/publish/state').catch(() => ({}));
  S.accounts = pub.accounts || [];
}
