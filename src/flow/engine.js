'use strict';

const steps = require('./steps');
const { tx } = require('../studio/db');

const now = () => Date.now();

/**
 * Walks a project's flow. It does not know what any step does; it respects each step's gate,
 * lets a step let only some reels through (or turn some away, with a reason), and writes down
 * where every reel is in `runs`, so the page can draw a board from it.
 *
 * A reel's next step is the first step of the flow it has not passed. A reel a step turned
 * away stays saved, shows its reason, and goes no further.
 */
class Engine {
  constructor(db, projects, bus) {
    this.db = db;
    this.projects = projects;
    this.bus = bus;
  }

  flow(pid) {
    const project = this.projects.get(pid);
    if (!project) throw new steps.FlowError('No such project.');
    return project.flow;
  }

  /** The steps a chain started at `key` goes through: the start, then each auto step after it. */
  chain(pid, key, { single = false } = {}) {
    const flow = this.flow(pid);
    const at = flow.findIndex((inst) => inst.key === key);
    if (at < 0) throw new steps.FlowError(`That project has no "${key}" step.`);
    const out = [flow[at]];
    for (let i = at + 1; !single && i < flow.length && flow[i].gate === 'auto'; i++) out.push(flow[i]);
    return out;
  }

  /** Lets every step of the chain refuse before any of them has done work. */
  async check(pid, key, ctx, opts) {
    for (const inst of this.chain(pid, key, opts)) await steps.get(inst.step).check?.({ ...ctx, config: inst.config, key: inst.key });
  }

  record(pid, key, codes, status, reason = null) {
    if (!codes.length) return;
    const put = this.db.q('INSERT INTO runs (project_id, code, step_key, status, reason, at) VALUES (?,?,?,?,?,?) ON CONFLICT(project_id, code, step_key) DO UPDATE SET status=excluded.status, reason=excluded.reason, at=excluded.at');
    tx(this.db, () => {
      for (const code of codes) put.run(pid, code, key, status, reason, now());
    });
    this.bus.emit({ type: 'runs', project: pid });
  }

  /**
   * Turns reels away at a step, in one transaction, only those that have not already passed it (a reel that went on
   * is never pulled back by a late click). Returns the codes that were turned away.
   */
  reject(pid, key, codes, reason) {
    const done = [];
    tx(this.db, () => {
      const passed = this.db.q('SELECT 1 FROM runs WHERE project_id=? AND code=? AND step_key=? AND status=?');
      const put = this.db.q("INSERT INTO runs (project_id, code, step_key, status, reason, at) VALUES (?,?,?,'rejected',?,?) ON CONFLICT(project_id, code, step_key) DO UPDATE SET status='rejected', reason=excluded.reason, at=excluded.at");
      for (const code of codes) {
        if (passed.get(pid, code, key, 'passed')) continue;
        put.run(pid, code, key, reason, now());
        done.push(code);
      }
    });
    if (done.length) this.bus.emit({ type: 'runs', project: pid });
    return done;
  }

  passedAt(pid, code, key) {
    return Boolean(this.db.q("SELECT 1 FROM runs WHERE project_id=? AND code=? AND step_key=? AND status='passed'").get(pid, code, key));
  }

  /** Runs the chain over `codes`. Returns the codes that went through every step of it. */
  async advance(pid, key, codes, ctx, opts) {
    let live = [...new Set(codes)];
    for (const inst of this.chain(pid, key, opts)) {
      const step = steps.get(inst.step);
      if (step.needs.length && !live.length) break; // nothing is left to hand on
      let out;
      try {
        out = await step.run({ ...ctx, config: inst.config, key: inst.key, project: this.projects.get(pid) }, live);
      } catch (err) {
        // A step that stops with an unexpected error (not a refusal the person can act on) leaves its reels marked failed, with the reason, so the board does not show them as waiting.
        if (!(err instanceof require('../studio/worker').UserError)) this.record(pid, inst.key, live.filter((code) => !this.passedAt(pid, code, inst.key)), 'failed', String(err.message || err).split('\n')[0].slice(0, 300));
        throw err;
      }
      const result = Array.isArray(out) ? { pass: out } : out || { pass: live };
      const pass = result.pass || [];
      this.record(pid, inst.key, pass, 'passed');
      for (const [reason, group] of groupByReason(result.reject || [])) this.record(pid, inst.key, group, 'rejected', reason);
      live = pass;
    }
    return live;
  }

  /**
   * A step that finishes later (the studio's videos) reports in here: the step is marked passed
   * for these reels, and the auto steps after it carry on.
   */
  async complete(pid, stepId, codes, ctx) {
    const flow = this.flow(pid);
    const at = flow.findIndex((inst) => inst.step === stepId);
    if (at < 0 || !codes.length) return;
    const have = new Set(this.db.q('SELECT code FROM runs WHERE project_id=? AND step_key=? AND status=?').all(pid, flow[at].key, 'passed').map((r) => r.code));
    const fresh = codes.filter((code) => !have.has(code));
    if (!fresh.length) return;
    this.record(pid, flow[at].key, fresh, 'passed');
    const next = flow[at + 1];
    if (next && next.gate === 'auto') await this.advance(pid, next.key, fresh, ctx);
  }

  /** A file that appeared without being found (dropped in the folder) has, by definition, passed the steps that bring files in. */
  arrive(pid, code) {
    const flow = this.flow(pid);
    const at = flow.findIndex((inst) => steps.get(inst.step)?.gives === 'file');
    if (at < 0) return;
    this.record(pid, flow[at].key, [code], 'passed');
    for (let i = 0; i < at; i++) this.record(pid, flow[i].key, [code], 'passed');
  }

  /** Where every reel of the project is: { code: { passed: [keys], rejected: { key, reason } | null } }. */
  position(pid) {
    const out = {};
    for (const r of this.db.q('SELECT code, step_key, status, reason FROM runs WHERE project_id=?').all(pid)) {
      const at = out[r.code] || (out[r.code] = { passed: [], rejected: null });
      if (r.status === 'passed') at.passed.push(r.step_key);
      else if (r.status === 'rejected') at.rejected = { key: r.step_key, reason: r.reason };
    }
    return out;
  }

  /**
   * Forgets that these reels passed (or were turned away at) the steps with these step ids, so the next Edit runs them again.
   * Plain statements (no transaction of its own), so it can run inside the studio's. A reel that was posted, or is scheduled
   * to post, keeps its runs: its posts are on record and it stays where it is.
   */
  forgetSteps(pid, codes, stepIds) {
    const flow = this.flow(pid);
    const keys = flow.filter((inst) => stepIds.includes(inst.step)).map((inst) => inst.key);
    const postKeys = flow.filter((inst) => inst.step === 'post' || inst.step === 'schedule').map((inst) => inst.key);
    if (!codes.length || !keys.length) return;
    const posts = this.db.q('SELECT 1 FROM posts WHERE project_id=? AND code=? LIMIT 1');
    const postRun = this.db.q("SELECT 1 FROM runs WHERE project_id=? AND code=? AND step_key=? AND status='passed'");
    const del = this.db.q('DELETE FROM runs WHERE project_id=? AND code=? AND step_key=?');
    for (const code of codes) {
      if (posts.get(pid, code) || postKeys.some((key) => postRun.get(pid, code, key))) continue;
      for (const key of keys) del.run(pid, code, key);
    }
    this.bus.emit({ type: 'runs', project: pid });
  }

  /** Forget where reels were (they were removed, or are starting over). */
  forget(pid, codes) {
    const del = this.db.q('DELETE FROM runs WHERE project_id=? AND code=?');
    tx(this.db, () => codes.forEach((code) => del.run(pid, code)));
  }
}

function groupByReason(rejects) {
  const groups = new Map();
  for (const { code, reason } of rejects) {
    if (!groups.has(reason)) groups.set(reason, []);
    groups.get(reason).push(code);
  }
  return groups;
}

module.exports = { Engine };
