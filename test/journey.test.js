'use strict';

/*
 * What a person does, in the real page: find reels by two hashtags, add a song, press once to take
 * three reels all the way to finished videos, post them to two accounts. One stack, steps in order;
 * each step is a promise the app makes, and fails by name when it is broken.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startStack, makeSong, media } = require('./helpers');

const MIN_VIEWS = 100000;
const TAGS = ['aura', 'auraedits'];

test('the journey: find, song, one press, post', { timeout: 600000 }, async (t) => {
  const stack = await startStack();
  t.after(() => stack.stop());
  const { app, api, mock } = stack;
  const page = await stack.page();
  const text = (sel) => page.locator(sel).textContent();
  const goTo = async (hash) => {
    await page.evaluate((h) => (location.hash = h), hash);
    await page.waitForFunction((h) => location.hash === h, hash);
  };
  const tabNow = () => page.evaluate(() => document.querySelector('#tabs button.on')?.dataset.tab);
  let chosen;
  /** What the activity list says one account did today, as { kind: n }. */
  const activity = async (actor) => {
    const m = await api('GET', '/api/metrics');
    return Object.fromEntries(m.rows.filter((r) => r.actor === actor && r.day === m.today).map((r) => [r.kind, r.n]));
  };

  await t.test('find: two hashtags, one after another, reels filtered by views, shared reels merged', async () => {
    await goTo('#/p/1');
    await page.waitForSelector('.find input[data-key="hashtags"]');
    const done = stack.waitFor((e) => e.type === 'search' && !e.running, 300000, 'the search to end');
    await page.fill('.find input[data-key="hashtags"]', TAGS.join(', '));
    await page.click('.find button[type=submit]');
    await page.waitForFunction(() => document.querySelector('[data-stop-search]:not([hidden])'), null, { timeout: 10000 });
    assert.equal((await api('POST', '/api/p/1/run', { step: 'find', config: { hashtags: 'aura' } })).error, 'A search is already running.', 'a second search is refused while one runs');
    await done;

    for (const tag of TAGS) {
      const all = mock.reelsFor(tag);
      const expected = all.filter((r) => !mock.isPhoto(r) && r.views >= MIN_VIEWS).map((r) => r.code).sort();
      const kept = app.store.list().filter((r) => r.hashtags.includes(tag)).map((r) => r.code).sort();
      assert.deepEqual(kept, expected, `exactly the reels with enough views are kept for #${tag}`);
      for (const photo of all.filter(mock.isPhoto)) assert.equal(app.store.get(photo.code), null, 'photos are never listed');
    }
    for (const reel of app.store.list().filter((r) => r.code.startsWith('shared'))) {
      assert.deepEqual(reel.hashtags, TAGS, 'a reel found under both hashtags is one card that lists both');
    }
    const at = (predicate) => stack.events.findIndex(predicate);
    const firstDone = at((e) => e.type === 'tag:done' && e.tag === TAGS[0]);
    const secondLoad = at((e) => e.type === 'status' && /Loading #auraedits/.test(e.message || ''));
    assert.ok(firstDone >= 0 && secondLoad > firstDone, 'the second hashtag starts only after the first one is finished');

    const total = app.store.list().length;
    await page.waitForFunction((n) => document.querySelectorAll('#grid .card').length === n, total, { timeout: 30000 });
    assert.equal(await tabNow(), 'download', 'the board opens on the step the finds are waiting for');
    assert.equal(await page.locator('#grid .card.on').count(), 0, 'new finds are not ticked for you: a press can be big and slow');
    await page.click('#tick');
    assert.equal(await page.locator('#grid .card.on').count(), total, 'Tick all ticks them');
    // Searching two words leaves both lists together, so the page filters by search word, and a word's list is only its own.
    const words = await page.locator('#tags button[data-tag]').allTextContents();
    assert.ok(words.length >= 3 && /^All/.test(words[0]), `All and one button per search word: ${words}`);
    const first = page.locator('#tags button[data-tag]:not([data-tag=""])').first();
    await first.click();
    const only = await page.locator('#grid .card').count();
    assert.ok(only > 0 && only < total, `one search word shows only its reels (${only} of ${total})`);
    await page.click('#tags button[data-tag=""]');
    assert.equal(await page.locator('#grid .card').count(), total, 'All shows everything again');
    assert.match(await text('#tabs'), new RegExp(`Found\\s*${total}`));

    // The finder account's activity is counted: one lookup per view count checked, a page per hashtag.
    const counted = await activity('finder');
    const checked = stack.events.filter((e) => e.type === 'tag:done').reduce((sum, e) => sum + e.lookedUp, 0);
    assert.ok(checked > 0);
    assert.equal(counted.lookup, checked, 'every view-count check was counted, none twice');
    assert.ok(counted.page_open >= TAGS.length && counted.scroll > 0, 'pages and scrolls are counted');
  });

  await t.test('with no song the main button asks for one (and Download only still works); adding a song is one step', async () => {
    const total = app.store.list().length;
    assert.equal(await text('#act'), 'Add a song');
    assert.equal(await text('#act-alone'), `Download only ${total}`);
    const songFile = path.join(stack.work, 'my song.wav');
    makeSong(songFile, 8);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#act')]);
    await chooser.setFiles(songFile);
    await page.waitForFunction((n) => document.getElementById('act').textContent === `Download & edit ${n}`, total, { timeout: 15000 });
    assert.equal(app.studio.state().songs[0].name, 'my song', 'the song is named after its file');
    assert.match(await page.getAttribute('#act', 'title'), /Download → Make with the song/, 'the button says what one press does');
  });

  await t.test('one press: three reels become three finished videos, none dropped, and the board follows them', async () => {
    // One reel per road: direct, expired link (yt-dlp, a file name that is not the shortcode), and a 1080p best copy.
    const codes = app.store.list().map((r) => r.code);
    const pick = (suffix) => codes.find((c) => c.endsWith(suffix) && !c.startsWith('shared'));
    chosen = [pick('1'), pick('3'), pick('5')];
    assert.ok(chosen.every(Boolean), `three reels to pick from (${chosen})`);

    await page.click('#tick'); // all are ticked: this clears them
    for (const code of chosen) await page.locator(`#grid .card[data-code="${code}"] .check`).click();
    assert.equal(await text('#act'), 'Download & edit 3');
    await page.evaluate(() => {
      window.__tabs = [document.querySelector('#tabs button.on')?.dataset.tab];
      new MutationObserver(() => {
        const on = document.querySelector('#tabs button.on')?.dataset.tab;
        if (on && window.__tabs.at(-1) !== on) window.__tabs.push(on);
      }).observe(document.getElementById('tabs'), { subtree: true, childList: true, attributes: true });
    });

    await page.click('#act');
    await page.waitForFunction(() => document.querySelector('#tabs button.on')?.dataset.tab === 'post' && document.querySelectorAll('#grid .card .save').length === 3, null, { timeout: 300000 });

    const state = app.studio.state();
    for (const code of chosen) {
      const reel = state.reels.find((r) => r.code === code);
      assert.ok(reel, `${code}: the studio knows the reel by its shortcode, whatever its file is called`);
      const render = state.renders.find((r) => r.reel_id === reel.id);
      assert.equal(render && render.status, 'done', `${code}: a finished video`);
      const info = await media.probe(path.join(stack.dirs.outputDir, render.output));
      assert.deepEqual([info.width, info.height], [1080, 1920], `${code}: an upright video`);
      assert.ok(info.hasAudio, `${code}: with the song`);
    }
    const finder = await activity('finder');
    assert.equal(finder.download_cdn, 3, 'three direct attempts (one was an expired link) are counted');
    assert.equal(finder.download_ytdlp, 1, 'and the one that went through yt-dlp with the login');
    assert.equal(app.store.get(chosen[1]).via, 'ytdlp');
    assert.equal(app.store.get(chosen[2]).via, 'dash');
    assert.equal(state.reels.filter((r) => r.queued).length, 3, 'exactly the three that were picked are in the pipeline');

    const tabs = await page.evaluate(() => window.__tabs);
    assert.deepEqual(tabs.filter((tab, i) => tab !== tabs[i - 1]), ['download', 'make', 'post'], `the board went from the finds, to the videos being made, to the finished ones (${tabs})`);
    const runs = (await api('GET', '/api/p/1/state')).runs;
    for (const code of chosen) assert.deepEqual([...runs[code].passed].sort(), ['download', 'find', 'make'], `${code} has passed find, download and make, and waits for post`);
    assert.match(await text('#tabs button[data-tab="download"]'), new RegExp(`${app.store.list().length - 3}`), 'the three left the Found list');
    await page.waitForFunction(() => [...document.querySelectorAll('#grid .card video')].every((v) => v.readyState >= 1), null, { timeout: 20000 });
  });

  await t.test('post: from the finished videos, two accounts, round and round, two presses', async () => {
    assert.equal(await text('#act'), 'Post 3', 'the videos just made are already ticked');
    await page.click('#act');
    assert.equal(await text('#post-confirm'), 'Add an account first');
    await page.click('#post-confirm');
    await page.waitForFunction(() => location.hash === '#/accounts', null, { timeout: 5000 });
    await page.click('#add-account');
    await page.waitForFunction(() => document.getElementById('account-cards').textContent.includes('@fake_user'), null, { timeout: 15000 });
    app.studio.db.q('INSERT INTO accounts (username, profile_dir, created_at) VALUES (?,?,?)').run('second_user', 'accounts/second_user', Date.now());
    await goTo('#/p/1');
    await page.waitForFunction(() => document.querySelector('#tabs button.on')?.dataset.tab === 'post', null, { timeout: 5000 });
    await page.click('#act');
    await page.waitForFunction(() => document.getElementById('post-confirm').textContent === 'Post 3 videos to 2 accounts', null, { timeout: 5000 });

    await page.fill('#batch-caption', 'Rihaayi #reels');
    await page.click('#post-confirm');
    await page.waitForFunction(() => document.querySelectorAll('#post-history a').length === 3, null, { timeout: 20000 });
    const perAccount = app.studio.db.q("SELECT a.username, COUNT(*) AS n FROM posts p JOIN accounts a ON a.id=p.account_id WHERE p.status='done' GROUP BY a.username ORDER BY n").all();
    assert.deepEqual(perAccount.map((r) => r.n), [1, 2], 'three videos over two accounts: two and one');
    assert.equal(app.studio.db.q('SELECT COUNT(*) AS n FROM posts WHERE caption=?').get('Rihaayi #reels').n, 3, 'the caption went with every post');
    await page.waitForFunction(() => document.querySelectorAll('#grid .pill.ok').length === 3, null, { timeout: 10000 });
    assert.equal(await page.locator('#grid .pill.ok').first().textContent(), 'posted 1/2');
    assert.equal(await tabNow(), 'post', 'a video not yet on every account stays under Edited');

    // They stay ticked until every account has had them: one more press, and they are done.
    assert.equal(await text('#act'), 'Post 3');
    await page.click('#act');
    await page.click('#post-confirm');
    // The reels move to Done as soon as every account has been promised them; the pills say "posted" as each send lands.
    await page.waitForFunction(() => document.querySelector('#tabs button.on')?.dataset.tab === 'done', null, { timeout: 20000 });
    await page.waitForFunction(() => [...document.querySelectorAll('#grid .pill.ok')].length === 3 && [...document.querySelectorAll('#grid .pill.ok')].every((p) => p.textContent === 'posted'), null, { timeout: 20000 });
    assert.equal(await page.locator('#grid .check').count(), 0, 'a video every account had cannot be ticked again');
    assert.equal(app.studio.db.q("SELECT COUNT(DISTINCT render_id || '-' || account_id) AS n FROM posts WHERE status='done'").get().n, 6, 'every video reached every account exactly once');
    for (const name of ['fake_user', 'second_user']) {
      const done = app.studio.db.q("SELECT COUNT(*) AS n FROM posts p JOIN accounts a ON a.id=p.account_id WHERE a.username=? AND p.status='done'").get(name).n;
      assert.equal((await activity(`@${name}`)).post, done, `@${name}: its posts are counted, and only its own`);
    }
    // Home and Accounts show it: one card per account, the finder's first.
    await goTo('#/accounts');
    await page.waitForFunction(() => document.querySelectorAll('#account-cards .acard').length === 2, null, { timeout: 5000 });
    assert.match(await page.locator('#finder-activity').textContent(), /view-count requests/);
    await goTo('#/');
    assert.equal(await page.locator('#activity').count(), 0, 'Home is about the projects; what each account did is on Accounts');
    const card = await page.locator('.pcard').first().textContent();
    assert.match(card, /3\s*made/);
    assert.match(card, /6\s*posted/, 'Home counts posts: three videos on two accounts is six');
  });

  await t.test('Clear results forgets the reels that were only found, and keeps the downloaded ones', async () => {
    await goTo('#/p/1');
    await page.waitForSelector('#tabs button[data-tab="download"]');
    await page.click('#tabs button[data-tab="download"]');
    const found = await page.locator('#grid .card').count();
    assert.ok(found > 0, 'some reels are still only found');
    const saved = app.store.list().filter((r) => r.status === 'downloaded').length;
    await page.click('#clear-found');
    assert.match(await text('#clear-found'), /Clear \d+ found reels\? Press again/, 'the first press asks');
    assert.equal(app.store.list().length, found + saved, 'and nothing is forgotten yet');
    await page.click('#clear-found');
    await page.waitForFunction(() => document.querySelectorAll('#grid .card').length === 0, null, { timeout: 10000 });
    assert.equal(app.store.list().length, saved, 'only the downloaded reels are left');
    assert.ok(app.store.list().every((r) => r.status === 'downloaded'));
  });

  assert.deepEqual(stack.pageErrors, [], 'no error was thrown in the page during the whole journey');
});
