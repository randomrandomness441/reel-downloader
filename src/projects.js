'use strict';

const fs = require('node:fs');
const path = require('node:path');
const steps = require('./flow/steps');
const templates = require('./flow/templates');
const { tx } = require('./studio/db');

const FIRST = 1; // the project everything that existed before projects became; it keeps the downloads folder itself

const slugOf = (name) =>
  String(name)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30) || 'project';

/**
 * Projects: a name, a flow, and a folder. Rows are kept parsed in memory (there are a handful)
 * and read again only after a change.
 */
class Projects {
  constructor(db, { downloadDir, dataDir = null, outputDir = null }) {
    this.db = db;
    this.dataDir = dataDir && path.resolve(dataDir);
    this.outputDir = outputDir && path.resolve(outputDir);
    this.root = path.resolve(downloadDir);
    this.cache = null;
  }

  all() {
    if (!this.cache) {
      this.cache = new Map(
        this.db.q('SELECT id, name, slug, template, flow, created_at AS createdAt FROM projects ORDER BY id').all().map((row) => {
          let flow = [];
          try {
            flow = steps.normalizeFlow(JSON.parse(row.flow));
          } catch {
            /* an unreadable flow is an empty one: the editor will say so */
          }
          return [row.id, { ...row, flow }];
        }),
      );
    }
    return [...this.cache.values()];
  }

  get(id) {
    this.all();
    return this.cache.get(Number(id)) || null;
  }

  /** The folder this project's reels are downloaded to (and its dropped-in files are read from). */
  dir(project) {
    return project.id === FIRST ? this.root : path.join(this.root, project.slug);
  }

  /** What a file name is stored under, relative to the downloads folder. */
  rel(project, name) {
    return project.id === FIRST ? name : `${project.slug}/${name}`;
  }

  create({ name, template = 'review' }) {
    const tpl = templates.get(template) || templates.get('review');
    const title = String(name || tpl.name).trim().slice(0, 60) || tpl.name;
    const taken = new Set(this.all().map((p) => p.slug));
    let slug = slugOf(title);
    for (let n = 2; taken.has(slug) || slug === 'songs'; n++) slug = `${slugOf(title)}-${n}`;
    const flow = steps.normalizeFlow(tpl.flow.map((id) => (tpl.gates?.[id] || tpl.settings?.[id] ? { step: id, gate: tpl.gates?.[id], config: tpl.settings?.[id] } : id)));
    const problems = steps.validate(flow);
    if (problems.length) throw new steps.FlowError(problems.join(' '));
    const id = this.db
      .q('INSERT INTO projects (name, slug, template, flow, created_at) VALUES (?,?,?,?,?) RETURNING id')
      .get(title, slug, tpl.id, JSON.stringify(flow), Date.now()).id;
    this.cache = null;
    fs.mkdirSync(path.join(this.root, slug), { recursive: true });
    return this.get(id);
  }

  /** Renames a project and/or saves its flow. A flow that does not hold together is refused with the reasons. */
  save(id, { name, flow }) {
    const project = this.get(id);
    if (!project) throw new steps.FlowError('No such project.');
    const next = { name: project.name, flow: project.flow };
    if (name != null) next.name = String(name).trim().slice(0, 60) || project.name;
    if (flow != null) {
      next.flow = steps.normalizeFlow(flow);
      const problems = steps.validate(next.flow);
      if (problems.length) throw new steps.FlowError(problems.join(' '));
    }
    this.db.q('UPDATE projects SET name=?, flow=? WHERE id=?').run(next.name, JSON.stringify(next.flow), project.id);
    this.cache = null;
    return this.get(project.id);
  }

  /**
   * Forgets a project. Its rows go in one step (its posts go first, finished ones included: a project is removed as a
   * whole; the database's cascades take the reels, their videos, edited videos, songs, photos and the rest with it);
   * its files are then moved, not deleted, into
   * data/backups/deleted-projects/<name>-<time>/, so nothing is lost for good by a click.
   */
  remove(id) {
    const project = this.get(id);
    if (!project) return false;
    if (this.all().length < 2) throw new steps.FlowError('Keep at least one project.');
    const db = this.db;
    // What is on disk for this project, found before the rows are gone.
    const moves = [];
    if (this.dataDir && this.outputDir) {
      const rows = (sql) => db.q(sql).all(project.id);
      for (const r of rows('SELECT r.output AS f FROM renders r JOIN reels re ON re.id=r.reel_id WHERE re.project_id=? AND r.output IS NOT NULL')) moves.push([this.outputDir, r.f, 'output']);
      for (const r of rows('SELECT file AS f FROM variants WHERE project_id=?')) moves.push([this.outputDir, r.f, 'output']);
      for (const r of rows('SELECT file AS f FROM songs WHERE project_id=?')) moves.push([this.dataDir, r.f, 'data']);
      for (const r of rows('SELECT slice_file AS f FROM songs WHERE project_id=? AND slice_file IS NOT NULL')) moves.push([this.dataDir, r.f, 'data']);
      for (const r of rows('SELECT file AS f FROM photos WHERE project_id=?')) moves.push([this.dataDir, r.f, 'data']);
      if (project.id === FIRST) for (const r of rows('SELECT source AS f FROM reels WHERE project_id=?')) moves.push([this.root, r.f, 'downloads']);
    }
    tx(db, () => {
      // Posts go before the reels, so no post is left pointing at a video that goes with the reel.
      db.q('DELETE FROM posts WHERE project_id=?').run(project.id);
      db.q('DELETE FROM activity WHERE project_id=?').run(project.id);
      db.q('DELETE FROM projects WHERE id=?').run(project.id);
    });
    this.cache = null;
    if (this.dataDir && this.outputDir) {
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const archive = path.join(this.dataDir, 'backups', 'deleted-projects', `${project.slug}-${stamp}`);
      const keep = (from, to) => {
        try {
          if (!fs.existsSync(from)) return;
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.renameSync(from, to);
        } catch {
          /* a file that cannot be moved stays where it is */
        }
      };
      const within = (root, rel) => {
        const abs = path.resolve(root, rel);
        return abs.startsWith(root + path.sep) ? abs : null;
      };
      for (const [root, rel, label] of moves) {
        const abs = within(root, rel);
        if (abs) keep(abs, path.join(archive, label, rel));
      }
      if (project.id !== FIRST) keep(this.dir(project), path.join(archive, 'downloads'));
    }
    this.cache = null;
    return true;
  }
}

module.exports = { Projects, FIRST };
