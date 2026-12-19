'use strict';

/*
 * The plumbing under the features: work survives a restart, Open folder opens the folder, a video
 * that is sought in does not leak, saving costs what changed and not what exists, and an event
 * is serialised once however many pages are listening.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startStack, sleep } = require('./helpers');
const { openDb } = require('../src/studio/db');
const { Store, Bus } = require('../src/store');

test('a restart keeps the found reels, forgets a half-finished download, and imports an old state.json once', { timeout: 300000 }, async (t) => {
  let stack = await startStack();
  t.after(() => stack.stop());
  await stack.search('aura');
  const [done, interrupted] = stack.app.store.list().map((r) => r.code);
  const total = stack.app.store.list().length;
  stack.app.store.update(done, { status: 'downloaded', file: 'x_done.mp4' });
  stack.app.store.update(interrupted, { status: 'downloading' });

  stack = await stack.restart();
  assert.equal(stack.app.store.list().length, total, 'every found reel is still listed');
  assert.equal(stack.app.store.get(done).status, 'downloaded');
  assert.equal(stack.app.store.get(interrupted).status, 'found', 'a download that was cut off is simply found again');
  assert.equal(stack.app.store.countTag('aura'), total, 'the per-hashtag count is rebuilt');

  // An old install: reels in data/state.json.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-legacy-'));
  fs.mkdirSync(path.join(work, 'data'));
  fs.writeFileSync(path.join(work, 'data', 'state.json'), JSON.stringify([{ code: 'OLD1', views: 5, hashtags: ['old'], addedAt: 1, status: 'found' }]));
  const legacy = await startStack({ withMock: false, work });
  t.after(async () => {
    await legacy.stop();
    fs.rmSync(work, { recursive: true, force: true });
  });
  assert.equal((await legacy.api('GET', '/api/state')).reels.length, 1, 'the old list is imported');
  assert.ok(fs.existsSync(path.join(work, 'data', 'state.json.imported')) && !fs.existsSync(path.join(work, 'data', 'state.json')), 'and set aside, so it is not imported twice');
});

test('Open folder hands the folder to the computer', { skip: process.platform === 'win32' }, async (t) => {
  const stack = await startStack({ withMock: false, studio: false });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-bin-'));
  const log = path.join(bin, 'args.txt');
  const tool = path.join(bin, process.platform === 'darwin' ? 'open' : 'xdg-open');
  fs.writeFileSync(tool, `#!/bin/sh\nprintf '%s' "$1" > "${log}"\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  t.after(async () => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
    await stack.stop();
  });
  assert.equal((await stack.api('POST', '/api/open/downloads')).ok, true);
  await stack.until(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8'), 5000, 'the opener to be called');
  assert.equal(fs.readFileSync(log, 'utf8'), stack.dirs.downloadDir, 'it was asked to open the downloads folder, not nothing');
});

test('seeking in a video and dropping the connection does not leak file handles', async (t) => {
  const stack = await startStack({ withMock: false, studio: false });
  t.after(() => stack.stop());
  fs.writeFileSync(path.join(stack.dirs.downloadDir, 'big.mp4'), Buffer.alloc(24 * 1024 * 1024, 1));
  const fds = () => fs.readdirSync(process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd').length;
  let n = 0;
  // Browsers ask for a range when they play or seek; a plain download is the other branch of the same code.
  const seek = () =>
    new Promise((resolve) => {
      const headers = (n += 1) % 2 ? { Range: 'bytes=0-' } : {};
      const req = http.get(`${stack.base}/files/big.mp4`, { headers }, (res) => {
        res.once('data', () => {
          req.destroy(); // the browser moved on
          resolve();
        });
      });
      req.on('error', () => resolve());
    });
  await seek(); // warm up
  await sleep(300);
  const before = fds();
  for (let i = 0; i < 10; i += 1) await Promise.all(Array.from({ length: 20 }, seek));
  await sleep(500);
  const grown = fds() - before;
  assert.ok(grown < 10, `200 dropped requests left ${grown} more handles open`);
});

test('saving writes only what changed, and the hot paths reuse what they built', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-store-'));
  const db = openDb(path.join(dir, 'studio.db'));
  const store = new Store(db, new Bus());
  t.after(() => {
    store.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 500; i += 1) store.upsert({ code: `R${i}`, views: i, videoUrl: 'u' }, 'network', 'tag');
  store.flush();
  const written = () => db.q('SELECT total_changes() AS n').get().n;
  const base = written();
  store.update('R7', { status: 'downloading' });
  store.flush();
  assert.equal(written() - base, 1, 'one reel changed, one row written (not all 500)');
  assert.equal(store.countTag('tag'), 500);
  assert.equal(store.list(), store.list(), 'the sorted list is built once until something changes');
  assert.equal(db.q('SELECT 1'), db.q('SELECT 1'), 'the same SQL is compiled once');
});

test('one event is serialised once, however many pages listen, and not at all with none', async (t) => {
  const stack = await startStack({ withMock: false, studio: false });
  t.after(() => stack.stop());
  let serialised = 0;
  const probe = { type: 'probe', toJSON() { serialised += 1; return { type: 'probe' }; } };
  stack.app.bus.emit(probe);
  assert.equal(serialised, 0, 'nobody listening: nothing is serialised');

  const seen = [];
  const listeners = Array.from({ length: 3 }, () =>
    new Promise((resolve) => {
      let got = '';
      http.get(`${stack.base}/api/events`, (res) => {
        res.on('data', (chunk) => {
          got += chunk;
          if (got.includes('retry:')) seen.push(res); // connected
          if (got.includes('"type":"probe"')) resolve();
        });
      });
    }),
  );
  await stack.until(() => seen.length === 3, 5000, 'three pages to be listening');
  stack.app.bus.emit(probe);
  await Promise.all(listeners);
  assert.equal(serialised, 1, 'three pages, one serialisation');
  for (const res of seen) res.destroy();
});
