/*
 * The flow editor: the steps of a project in order, each with its settings. Add a step from the
 * catalog, move it up or down, decide whether it starts by itself or waits for you. The server
 * checks the order as you go, and Save is only offered for a flow that holds together.
 */

import { $, esc, api, act, confirmClick, fieldHtml, readFields, toast, later } from './util.js';
import { S, stepOf, loadFound } from './state.js';
import { refreshProjects, go } from './shell.js';

let draft = [];
let name = '';
let saved = '';
let problems = [];
let root = null;

const clone = (flow) => flow.map((inst) => ({ key: inst.key, step: inst.step, gate: inst.gate, config: { ...inst.config } }));
const sig = () => JSON.stringify([name, draft]);
const dirty = () => sig() !== saved;

const kindLine = (step) => `${step.needs.length ? step.needs.join(' or ') : 'starts the flow'} → ${step.gives || 'same'}`;

/** What one press does at each step that waits for you: it and every automatic step after it. */
function presses() {
  const groups = [];
  draft.forEach((inst, i) => {
    if (i === 0 || inst.gate !== 'auto') groups.push([inst]);
    else groups[groups.length - 1].push(inst);
  });
  return groups.map((group) => group.map((inst) => stepOf(inst.step).verb).join(' → '));
}

export function mountFlow(host) {
  root = host;
  const P = S.P;
  draft = clone(P.project.flow);
  name = P.project.name;
  saved = sig();
  problems = [];
  host.innerHTML = `
    <div class="flowhead">
      <label class="grow">Project name <input id="proj-name" type="text" value="${esc(name)}" maxlength="60"></label>
      <span class="spacer"></span>
      <button id="delete-project" class="quiet danger" title="Removes the project from the app. Its files are moved to data/backups/deleted-projects, not deleted.">Delete project</button>
      <button id="flow-revert" class="quiet">Revert</button>
      <button id="flow-save" class="primary">Save</button>
    </div>
    <div id="flow-problems" class="problems" hidden></div>
    <ol id="flow-steps" class="flowlist"></ol>
    <div class="row"><button id="add-step" class="quiet">+ Add a step</button></div>
    <div id="catalog" class="catalog" hidden></div>
    <p id="presses" class="hint presses"></p>
`;
  paintList();
  if (!host._wired) {
    host._wired = true;
    host.addEventListener('input', onInput);
    host.addEventListener('change', onInput);
    host.addEventListener('click', act(onClick));
  }
  validate();
}

function paintList() {
  const accounts = S.accounts;
  $('flow-steps').innerHTML = draft
    .map((inst, i) => {
      const step = stepOf(inst.step);
      const source = !step.needs.length;
      return `<li data-i="${i}">
        <div class="stephead">
          <span class="num">${i + 1}</span>
          <span class="grow"><b>${esc(step.label)}</b><small>${esc(kindLine(step))}</small></span>
          ${i && !source ? `<span class="seg" title="Does it start by itself, right after the step before it?"><button data-gate="auto" class="${inst.gate === 'auto' ? 'on' : ''}">Automatic</button><button data-gate="manual" class="${inst.gate === 'manual' ? 'on' : ''}">I start it</button></span>` : ''}
          <button class="quiet icon" data-up title="Move up" ${i ? '' : 'disabled'}>↑</button>
          <button class="quiet icon" data-down title="Move down" ${i < draft.length - 1 ? '' : 'disabled'}>↓</button>
          <button class="quiet icon" data-remove title="Remove">×</button>
        </div>
        <p class="hint">${esc(step.blurb)}</p>
        ${step.config.length ? `<details ${inst.step === 'find' ? '' : 'open'}><summary>Settings</summary><div class="fields">${step.config.map((f) => fieldHtml(f, inst.config[f.key], { accounts })).join('')}</div></details>` : ''}
      </li>`;
    })
    .join('');
  paintMeta();
}

function paintMeta() {
  const box = $('flow-problems');
  box.hidden = !problems.length;
  box.innerHTML = problems.map((p) => `<div>${esc(p)}</div>`).join('');
  $('flow-save').disabled = Boolean(problems.length) || !dirty();
  $('flow-revert').disabled = !dirty();
  $('presses').innerHTML = draft.length ? `One press at a time: ${presses().map((p) => `<b>${esc(p)}</b>`).join(' &nbsp;·&nbsp; ')}` : '';
}

const validate = later(async () => {
  try {
    problems = (await api('POST', '/api/flow/validate', { flow: draft })).problems;
  } catch (err) {
    problems = [err.message];
  }
  if (root && root.isConnected) paintMeta();
}, 150);

function onInput(e) {
  if (e.target.id === 'proj-name') {
    name = e.target.value;
    return paintMeta();
  }
  const li = e.target.closest('li[data-i]');
  if (!li || e.target.closest('.seg')) return;
  const inst = draft[Number(li.dataset.i)];
  Object.assign(inst.config, readFields(li, stepOf(inst.step).config));
  paintMeta();
}

async function onClick(e) {
  const P = S.P;
  const delProject = e.target.closest('#delete-project');
  if (delProject) {
    // Two presses, because it takes the project's reels and videos with it (their files are moved to backups, not deleted).
    if (!confirmClick(delProject, `Delete “${P.project.name}”? Press again`, 'Delete project', 6000)) return;
    await api('DELETE', `/api/p/${P.id}/project`);
    toast(`“${P.project.name}” is deleted. Its files are in data/backups/deleted-projects.`);
    await refreshProjects();
    return go('#/');
  }
  const li = e.target.closest('li[data-i]');
  const i = li ? Number(li.dataset.i) : -1;
  const move = (from, to) => {
    draft.splice(to, 0, draft.splice(from, 1)[0]);
    paintList();
    validate();
  };
  if (e.target.closest('[data-up]')) return move(i, i - 1);
  if (e.target.closest('[data-down]')) return move(i, i + 1);
  if (e.target.closest('[data-remove]')) {
    draft.splice(i, 1);
    paintList();
    return validate();
  }
  const gate = e.target.closest('[data-gate]');
  if (gate) {
    draft[i].gate = gate.dataset.gate;
    paintList();
    return validate();
  }
  if (e.target.closest('#add-step')) {
    const catalog = $('catalog');
    catalog.hidden = !catalog.hidden;
    if (!catalog.hidden) setTimeout(() => catalog.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 0);
    catalog.innerHTML = S.groups
      .map((group) => {
        const steps = S.steps.filter((step) => step.group === group);
        return steps.length
          ? `<div class="group"><h4>${esc(group)}</h4>${steps.map((step) => `<button class="pick" data-add="${esc(step.id)}"><b>${esc(step.label)}</b><small>${esc(step.blurb)}</small></button>`).join('')}</div>`
          : '';
      })
      .join('');
    return;
  }
  const add = e.target.closest('[data-add]');
  if (add) {
    const step = stepOf(add.dataset.add);
    let key = step.id;
    for (let n = 2; draft.some((inst) => inst.key === key); n++) key = `${step.id}-${n}`;
    const config = {};
    for (const f of step.config) config[f.key] = f.default;
    draft.push({ key, step: step.id, gate: step.gate, config });
    $('catalog').hidden = true;
    paintList();
    return validate();
  }
  if (e.target.closest('#flow-revert')) return mountFlow(root);
  if (e.target.closest('#flow-save')) {
    await api('PUT', `/api/p/${P.id}/project`, { name, flow: draft });
    await loadFound(P);
    await refreshProjects();
    toast('Saved.');
    return mountFlow(root);
  }
}
