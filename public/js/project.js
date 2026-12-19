/* A project's page: its Board, its Flow, and (when it makes videos) its Assets. */

import { $, esc } from './util.js';
import { S, hasStep } from './state.js';
import { mountBoard, paintBoard } from './board.js';
import { mountFlow } from './flow-editor.js';
import { mountAssets, paintAssets, stopPreview } from './assets.js';

export function mountProject(root, sub) {
  stopPreview(); // a song playing on the Assets page stops when another page is shown
  const P = S.P;
  const base = `#/p/${P.id}`;
  const tabs = [['', 'Board'], ['/flow', 'Flow'], ...(hasStep('make', P) || sub === 'assets' ? [['/assets', 'Assets']] : [])];
  root.innerHTML = `
    <header class="phead"><h2>${esc(P.project.name)}</h2>
      <nav class="ptabs">${tabs.map(([path, label]) => `<a href="${base}${path}" class="${(sub || '') === path.slice(1) ? 'on' : ''}">${label}</a>`).join('')}</nav>
    </header>
    <div id="pbody"></div>`;
  const body = $('pbody');
  if (sub === 'flow') mountFlow(body);
  else if (sub === 'assets') mountAssets(body);
  else mountBoard(body);
  return sub || 'board';
}

/** Redraws what is on screen after the data under it changed. */
export function repaintProject(which) {
  if (which === 'board') paintBoard();
  else if (which === 'assets') paintAssets();
}
