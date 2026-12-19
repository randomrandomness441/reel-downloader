/* Steps: what the studio can do, and what each step needs and leaves behind. Read-only. */

import { esc } from './util.js';
import { S } from './state.js';

const kind = (list) => (list && list.length ? [].concat(list).join(' or ') : 'starts the flow');

export function mountSteps(root) {
  root.innerHTML = `<div class="homehead"><h2>Steps</h2><span class="spacer"></span><span class="hint">Pick and order them in a project's Flow tab. A step can sit wherever what it needs already exists.</span></div>
    <div class="steps">${S.groups
      .map((group) => {
        const steps = S.steps.filter((step) => step.group === group);
        if (!steps.length) return '';
        return `<h3 class="gtitle">${esc(group)}</h3><div class="sgrid">${steps
          .map(
            (step) => `<article class="scard">
              <h4>${esc(step.label)}</h4><p class="hint">${esc(step.blurb)}</p>
              <p class="kinds"><span class="chip">${esc(kind(step.needs))}</span><i>›</i><span class="chip">${esc(step.gives || 'the same')}</span><span class="gate">${step.gate === 'auto' ? 'starts by itself' : 'you start it'}</span></p>
              ${step.config.length ? `<ul class="cfg">${step.config.map((f) => `<li>${esc(f.label)}</li>`).join('')}</ul>` : ''}
            </article>`,
          )
          .join('')}</div>`;
      })
      .join('')}</div>`;
}
