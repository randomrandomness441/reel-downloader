/* The frame around every screen: the sidebar, the status line, and the new-project sheet. */

import { $, esc, api, act, count, toast } from './util.js';
import { S, loadProjects, setStatus } from './state.js';

export function go(hash) {
  if (location.hash === hash) window.dispatchEvent(new Event('hashchange'));
  else location.hash = hash;
}

export async function refreshProjects() {
  await loadProjects();
  paintSidebar();
}

/** The sidebar: Home, the projects, Accounts, Steps. The one on screen is lit. */
export function paintSidebar() {
  const here = location.hash || '#/';
  const lit = (hash) => (here === hash || here.startsWith(`${hash}/`) ? ' on' : '');
  const busy = (p) => (p.busy && (p.busy.search || p.busy.download) ? '<i class="dot" title="Working"></i>' : '');
  $('nav-projects').innerHTML = S.projects.map((p) => `<a href="#/p/${p.id}" class="item${lit(`#/p/${p.id}`)}">${esc(p.name)}${busy(p)}</a>`).join('');
  for (const a of document.querySelectorAll('#nav a[data-nav]')) a.classList.toggle('on', a.dataset.nav === '#/' ? here === '#/' : here.startsWith(a.dataset.nav));
}

/* ---------- the one line at the bottom ---------- */

export function paintStatus() {
  const P = S.P;
  const st = P ? P.st : { counts: {}, current: null };
  const waiting = (st.counts.pending || 0) + (st.counts.rendering || 0);
  const busy = st.on !== false && (st.current || waiting);
  if (busy && Date.now() - S.status.at > 5000) {
    const cur = st.current;
    const what = !cur ? '' : cur.kind === 'reel' ? ` · preparing ${cur.id}` : ` · ${cur.text} ${st.renders.find((r) => r.id === cur.id)?.reel_id || ''}`;
    S.status = { text: `Making ${count(Math.max(waiting, 1), 'video')}${what}`, level: 'info', at: S.status.at };
  }
  $('status').textContent = S.status.text;
  $('status').className = S.status.level === 'info' ? '' : S.status.level;
}

export function progress(done, total) {
  $('progress-bar').style.width = total ? `${(done / total) * 100}%` : '0';
}

/* ---------- a new project ---------- */

export function openNewProject() {
  $('backdrop').hidden = false;
  const sheet = $('sheet-new');
  sheet.hidden = false;
  sheet.innerHTML = `
    <header class="sheethead"><h2>New project</h2><span class="spacer"></span><button class="quiet" data-close>Cancel</button></header>
    <p class="hint">Pick a starting point. You can change every step afterwards.</p>
    <div class="tpls">${S.templates.map((t, i) => `<label class="tpl"><input type="radio" name="tpl" value="${esc(t.id)}" ${i ? '' : 'checked'}><span><b>${esc(t.name)}</b><small>${esc(t.blurb)}</small><em>${t.flow.map(esc).join(' › ')}</em></span></label>`).join('')}</div>
    <label class="wide">Name <input id="new-name" type="text" maxlength="60" placeholder="e.g. Gym clips for my page" autocomplete="off"></label>
    <div class="row end"><button id="create-project" class="primary">Create</button></div>`;
  $('new-name').focus();
}

export function closeSheet() {
  $('backdrop').hidden = true;
  for (const sheet of document.querySelectorAll('.sheet')) sheet.hidden = true;
}

export function wireShell() {
  $('backdrop').addEventListener('click', act(async (e) => {
    if (e.target === $('backdrop') || e.target.closest('[data-close]')) return closeSheet();
    if (e.target.closest('#create-project')) {
      const template = document.querySelector('input[name=tpl]:checked').value;
      const { id } = await api('POST', '/api/projects', { template, name: $('new-name').value });
      closeSheet();
      await refreshProjects();
      toast('Project created.');
      go(`#/p/${id}`);
    }
  }));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
    if (e.key === 'Enter' && e.target.id === 'new-name') $('create-project').click();
  });
  $('new-project-side').addEventListener('click', openNewProject);
  setInterval(paintStatus, 1500);
}

export { setStatus };
