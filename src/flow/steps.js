'use strict';

/*
 * The step registry. A step is one thing that can be done to a reel, described by what it
 * needs and what it leaves behind:
 *
 *   id      short name, what a flow is saved with
 *   label   what the page calls it;  verb: the action on a button ("download", "approve")
 *   group   find | prepare | make | publish: where the step picker files it
 *   needs   the kinds a reel may be in to enter (a kind, a list of kinds; null: the step brings reels in)
 *   gives   the kind it has afterwards (null: it keeps the kind it came in as)
 *   gate    'auto'   runs by itself right after the step before it
 *           'manual' waits for a person (the step before it is where a chain stops)
 *   config  the settings it offers: [{ key, label, type, default, min, max, options, hint }]
 *           type: number | text | longtext | select | bool | accounts
 *   check   optional, async (ctx): refuses early, before an earlier step has done any work
 *   run     async (ctx, codes) => the codes that go on, or { pass, reject: [{ code, reason }], pending }
 *
 * Kinds, in the order a reel meets them: link (found on Instagram), file (saved here), video
 * (finished), posted. A step that gives what it needs (an edit: video -> video, a validation:
 * file -> file) can sit anywhere its kind exists. Adding a step is `define({...})` and nothing else.
 *
 * A flow is a list of step instances: { key, step, gate, config }. The key is stable per
 * instance, so the same step may appear twice.
 */

const KINDS = ['link', 'file', 'video', 'posted'];
const GROUPS = ['find', 'prepare', 'make', 'publish'];
const FIELD_TYPES = ['number', 'text', 'longtext', 'select', 'bool', 'accounts'];

class FlowError extends Error {}

const registry = new Map();

function define(step) {
  const { id, label, needs = null, gives, gate = 'manual', run, config = [] } = step;
  if (!id || typeof run !== 'function') throw new FlowError('A step needs an id and a run function.');
  const needed = needs === null ? [] : [].concat(needs);
  for (const kind of needed) if (!KINDS.includes(kind)) throw new FlowError(`${id}: unknown kind "${kind}" to need.`);
  if (gives !== null && !KINDS.includes(gives)) throw new FlowError(`${id}: unknown kind "${gives}" to give.`);
  if (gate !== 'auto' && gate !== 'manual') throw new FlowError(`${id}: gate must be auto or manual.`);
  for (const field of config) {
    if (!field.key || !FIELD_TYPES.includes(field.type)) throw new FlowError(`${id}: a setting needs a key and a known type.`);
  }
  registry.set(id, {
    id,
    label: label || id,
    verb: step.verb || id,
    group: GROUPS.includes(step.group) ? step.group : 'prepare',
    blurb: step.blurb || '',
    needs: needed,
    gives,
    gate,
    lane: step.lane || null,
    config,
    run,
    check: step.check || null,
  });
  return registry.get(id);
}

const get = (id) => registry.get(id) || null;
const all = () => [...registry.values()];

/** What the page may show about a step (no functions). */
const describe = (step) => ({
  id: step.id,
  label: step.label,
  verb: step.verb,
  group: step.group,
  blurb: step.blurb,
  needs: step.needs,
  gives: step.gives,
  gate: step.gate,
  lane: step.lane,
  config: step.config,
});

/** A setting's value made safe: the right type, inside its limits, or the default. */
function coerceField(field, value) {
  const fallback = field.default;
  switch (field.type) {
    case 'number': {
      const n = Number(value);
      if (value === '' || value == null || !Number.isFinite(n)) return fallback;
      return Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, n));
    }
    case 'bool':
      return value == null ? Boolean(fallback) : value === true || value === 'true' || value === 1;
    case 'select':
      return (field.options || []).some((o) => String(o.value ?? o) === String(value)) ? value : fallback;
    case 'accounts':
      return Array.isArray(value) ? [...new Set(value.map(Number).filter(Number.isInteger))] : [];
    default:
      return value == null ? fallback ?? '' : String(value).slice(0, field.type === 'longtext' ? 30000 : 300);
  }
}

/** Every setting of a step, from what was saved or the defaults. */
function resolveConfig(step, saved = {}) {
  const out = {};
  for (const field of step.config) out[field.key] = coerceField(field, saved ? saved[field.key] : undefined);
  return out;
}

/**
 * Turns whatever was sent or saved into a clean flow: every instance has a unique key, a gate and
 * a full set of settings. Steps that do not exist are kept as they are, so validate can name them.
 */
function normalizeFlow(list) {
  const taken = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const item = typeof raw === 'string' ? { step: raw } : raw || {};
    const step = registry.get(item.step);
    let key = String(item.key || item.step || 'step').replace(/[^\w-]+/g, '').slice(0, 40) || 'step';
    for (let n = 2; taken.has(key); n++) key = `${String(item.key || item.step).replace(/[^\w-]+/g, '')}-${n}`;
    taken.add(key);
    out.push({
      key,
      step: item.step,
      gate: item.gate === 'auto' || item.gate === 'manual' ? item.gate : step ? step.gate : 'manual',
      config: step ? resolveConfig(step, item.config) : {},
    });
  }
  return out;
}

/**
 * Checks a flow: every step is known, and every step finds, before it, a step that gives what it
 * needs. Returns the list of problems, empty when the flow is sound.
 */
function validate(flow) {
  const problems = [];
  if (!Array.isArray(flow) || !flow.length) return ['A flow needs at least one step.'];
  const have = new Set();
  for (const inst of flow) {
    const step = registry.get(inst.step);
    if (!step) {
      problems.push(`There is no step called "${inst.step}".`);
      continue;
    }
    if (step.needs.length && !step.needs.some((kind) => have.has(kind))) {
      problems.push(`${step.label} needs a ${step.needs.join(' or ')}; put a step that gives one before it.`);
    }
    if (step.gives) have.add(step.gives);
  }
  return problems;
}

module.exports = { KINDS, GROUPS, FlowError, define, get, all, describe, validate, normalizeFlow, resolveConfig };
