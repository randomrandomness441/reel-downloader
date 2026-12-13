'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { harvestMedia, mergeReel, pkToCode } = require('../src/harvest');
const { parseCount, parseHashtags } = require('../src/util');
const { Store, Bus } = require('../src/store');
const { findFile } = require('../src/download');

let passed = 0;
const test = (name, fn) => {
  fn();
  passed += 1;
  console.log(`ok  ${name}`);
};

// Shaped like the feed the hashtag page loads.
const FEED = {
  items: [
    {
      pk: '2600000000000000001',
      code: 'Caaa1111111',
      media_type: 2,
      play_count: 123456,
      video_versions: [
        { url: 'https://cdn/small.mp4', width: 360, height: 640 },
        { url: 'https://cdn/large.mp4', width: 720, height: 1280 },
      ],
      image_versions2: { candidates: [{ url: 'https://cdn/thumb.jpg', width: 320, height: 400 }] },
      caption: { text: 'a fan edit' },
      user: { username: 'fanedits', pk: '9' },
      video_duration: 12.5,
      taken_at: 1700000000,
      like_count: 5,
    },
    { pk: '2600000000000000002', code: 'Cbbb2222222', media_type: 1, image_versions2: { candidates: [{ url: 'x' }] } },
    { pk: '2600000000000000003', code: 'Cccc3333333', media_type: 2, view_count: 7, video_url: 'https://cdn/one.mp4' },
  ],
  more_available: true,
};

test('finds videos in a feed payload, skips photos, picks the best quality', () => {
  const items = harvestMedia({ data: FEED, nested: { deeper: FEED } });
  assert.deepEqual([...items.keys()].sort(), ['Caaa1111111', 'Cccc3333333']);
  const reel = items.get('Caaa1111111');
  assert.equal(reel.videoUrl, 'https://cdn/large.mp4');
  assert.equal(reel.views, 123456);
  assert.equal(reel.username, 'fanedits');
  assert.equal(reel.caption, 'a fan edit');
  assert.equal(reel.thumbnail, 'https://cdn/thumb.jpg');
  assert.equal(reel.duration, 12.5);
  assert.equal(items.get('Cccc3333333').views, 7);
});

test('reads the older GraphQL-style nodes too', () => {
  const node = {
    shortcode: 'Dddd4444444',
    is_video: true,
    video_view_count: 999,
    video_url: 'https://cdn/g.mp4',
    display_url: 'https://cdn/g.jpg',
    edge_media_to_caption: { edges: [{ node: { text: 'old shape' } }] },
    owner: { username: 'someone' },
  };
  const reel = harvestMedia({ data: { x: { y: [{ node }] } } }).get('Dddd4444444');
  assert.ok(reel);
  assert.equal(reel.views, 999);
  assert.equal(reel.videoUrl, 'https://cdn/g.mp4');
});

test('numeric media ids convert to shortcodes the same way yt-dlp does', () => {
  assert.equal(pkToCode('2345646109720900203'), 'CCNaLWCsPJr');
  assert.equal(pkToCode('3152189057820612524'), 'Cu-0z9ARVes');
  assert.equal(pkToCode('360000000000000001'), 'T--he3JAAB');
  assert.equal(pkToCode('nope'), null);
});

test('a better source wins, a worse one only fills gaps', () => {
  const fromLookup = mergeReel(null, { code: 'X', views: 98_500, videoUrl: 'u1' }, 'lookup');
  const afterDom = mergeReel(fromLookup, { code: 'X', views: 100_000, thumbnail: 't.jpg' }, 'dom');
  assert.equal(afterDom.views, 98_500, 'the number on the tile must not replace the real count');
  assert.equal(afterDom.thumbnail, 't.jpg');
  const fresh = mergeReel(null, { code: 'Y', views: 100_000 }, 'dom');
  const real = mergeReel(fresh, { code: 'Y', views: 98_500 }, 'lookup');
  assert.equal(real.views, 98_500);
  const network = mergeReel({ code: 'Z' }, { code: 'Z', videoUrl: 'u2' }, 'network');
  assert.equal(network.videoUrl, 'u2');
  assert.equal(network.views, undefined);
});

test('counts and hashtags are parsed', () => {
  assert.deepEqual(parseCount('123,456'), { value: 123456, exact: true });
  assert.deepEqual(parseCount('12.3K'), { value: 12300, exact: false });
  assert.deepEqual(parseCount('1.2M'), { value: 1200000, exact: false });
  assert.equal(parseCount('24/7'), null);
  assert.equal(parseCount(null), null);
  assert.deepEqual(parseHashtags('nike edits, #nikeedit\nNikeEdit  '), ['nike', 'edits', 'nikeedit']);
  assert.deepEqual(parseHashtags(''), []);
});

test('the reel list survives a restart and forgets half-finished states', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-dl-unit-'));
  const file = path.join(dir, 'state.json');
  const events = [];
  const bus = new Bus();
  bus.on((event) => events.push(event));
  const store = new Store(file, bus);
  assert.ok(store.upsert({ code: 'A1', views: 10, videoUrl: 'u', thumbnail: 't' }, 'network', 'nike'));
  assert.equal(store.upsert({ code: 'A1', views: 10, videoUrl: 'u', thumbnail: 't' }, 'network', 'nike'), false, 'no change, no event');
  assert.ok(store.upsert({ code: 'A1' }, 'dom', 'nikeedits'));
  assert.deepEqual(store.get('A1').hashtags, ['nike', 'nikeedits']);
  store.update('A1', { status: 'downloading' });
  store.upsert({ code: 'B2', views: 3, videoUrl: 'v' }, 'network', 'nike');
  store.update('B2', { status: 'queued' });
  // A1: added, second hashtag, downloading. B2: added, queued. The unchanged repeat emits nothing.
  assert.equal(events.filter((e) => e.type === 'reel').length, 5);

  store.flush(); // saving is normally delayed a moment
  const reopened = new Store(file, new Bus());
  assert.equal(reopened.get('A1').status, 'found');
  assert.equal(reopened.get('B2').status, 'found');
  assert.equal(reopened.get('A1').videoUrl, 'u');
  assert.equal(reopened.clearFound(), 2);
  assert.equal(reopened.list().length, 0);
  // Without this each store would save itself again on exit, and bring the folder back.
  store.dispose();
  reopened.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('downloaded files are recognised by shortcode only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-dl-unit-'));
  fs.writeFileSync(path.join(dir, 'fanedits_Caaa1111111.mp4'), 'x');
  fs.writeFileSync(path.join(dir, 'Caaa1111111.part'), 'x');
  assert.equal(findFile(dir, 'Caaa1111111'), 'fanedits_Caaa1111111.mp4');
  assert.equal(findFile(dir, 'Caaa111'), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(`\n${passed} passed`);
