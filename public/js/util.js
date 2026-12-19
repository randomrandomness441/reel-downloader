/* Small things every screen uses. */

export const $ = (id) => document.getElementById(id);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const fmtViews = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K` : String(n));
export const secs = (n) => (n == null ? '' : n >= 60 ? `${Math.floor(n / 60)}:${String(Math.round(n % 60)).padStart(2, '0')}` : `${n.toFixed(1)}s`);
export const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const urlPath = (rel) => String(rel).split('/').map(encodeURIComponent).join('/');

export async function api(method, url, body, raw) {
  const res = await fetch(url, {
    method,
    headers: raw ? { 'Content-Type': 'application/octet-stream' } : body ? { 'Content-Type': 'application/json' } : {},
    body: raw || (body ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let toastTimer;
export function toast(message, bad = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast${bad ? ' bad' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), bad ? 7000 : 4500);
}

/** Runs a click handler and shows what went wrong, instead of failing quietly. */
export const act = (fn) => (...args) => Promise.resolve(fn(...args)).catch((err) => toast(err.message, true));

/**
 * A button that asks "sure?" by changing its own label: the first press arms it, a second press
 * within `ms` goes through. Returns true on the confirming press.
 */
export function confirmClick(button, question, label, ms = 5000) {
  if (button.dataset.armed) {
    clearTimeout(Number(button.dataset.armed));
    delete button.dataset.armed;
    button.textContent = label;
    return true;
  }
  const was = label;
  button.textContent = question;
  button.dataset.armed = String(
    setTimeout(() => {
      delete button.dataset.armed;
      button.textContent = was;
    }, ms),
  );
  return false;
}

/** A tiny debounce, for things that redraw after a burst of events. */
export function later(fn, ms = 120) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

/* ---------- settings forms, made from what a step declares ---------- */

/** One field of a step's settings. `name` is the data attribute that finds it again. */
export function fieldHtml(field, value, { accounts = [] } = {}) {
  const id = esc(field.key);
  const hint = field.hint ? ` <span class="hint">${esc(field.hint)}</span>` : '';
  switch (field.type) {
    case 'number':
      return `<label>${esc(field.label)}${hint}<input type="number" data-key="${id}" value="${esc(value)}" ${field.min != null ? `min="${field.min}"` : ''} ${field.max != null ? `max="${field.max}"` : ''} step="any"></label>`;
    case 'bool':
      return `<label class="inline"><input type="checkbox" data-key="${id}" ${value ? 'checked' : ''}> ${esc(field.label)}${hint}</label>`;
    case 'longtext':
      return `<label class="wide">${esc(field.label)}${hint}<textarea data-key="${id}" rows="3">${esc(value)}</textarea></label>`;
    case 'select':
      return `<label>${esc(field.label)}${hint}<select data-key="${id}">${(field.options || []).map((o) => `<option value="${esc(o.value ?? o)}" ${String(o.value ?? o) === String(value) ? 'selected' : ''}>${esc(o.label ?? o)}</option>`).join('')}</select></label>`;
    case 'accounts':
      return `<div class="wide who" data-key="${id}" data-type="accounts"><span class="label">${esc(field.label)}${hint}</span>${
        accounts.length
          ? accounts.map((a) => `<label class="inline"><input type="checkbox" value="${a.id}" ${(value || []).includes(a.id) ? 'checked' : ''}> @${esc(a.username)}</label>`).join('')
          : '<span class="hint">No account yet. Add one under Accounts.</span>'
      }</div>`;
    default:
      return `<label class="wide">${esc(field.label)}${hint}<input type="text" data-key="${id}" value="${esc(value)}" autocomplete="off" spellcheck="false"></label>`;
  }
}

/** Reads a settings form back into an object. */
export function readFields(root, fields) {
  const out = {};
  for (const field of fields) {
    const el = root.querySelector(`[data-key="${field.key}"]`);
    if (!el) continue;
    if (field.type === 'accounts') out[field.key] = [...el.querySelectorAll('input:checked')].map((box) => Number(box.value));
    else if (field.type === 'bool') out[field.key] = el.checked;
    else if (field.type === 'number') out[field.key] = el.value === '' ? field.default : Number(el.value);
    else out[field.key] = el.value;
  }
  return out;
}
