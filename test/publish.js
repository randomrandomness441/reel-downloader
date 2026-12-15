'use strict';

/**
 * Checks the posting code against a stand-in for Instagram's API: what a token connects to,
 * the search for sounds the API can attach, and posting a reel with the sound kept in the video
 * or a sound attached. The real API is only met once an account is connected in the app.
 * Usage: node test/publish.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../src/studio/db');

const FB_OK = 'facebook-token-that-is-long-enough';
const FB_NOIG = 'facebook-token-without-any-instagram-page';
const IG_OK = 'instagram-token-that-is-long-enough';
const VIDEO = Buffer.alloc(12345, 7);

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`ok  ${name}`);
};

/** The stand-in. It remembers what it was asked, so the requests can be checked. */
function startStandIn() {
  const seen = { containers: [], uploads: [], polls: 0 };
  const refuse = (res, message, code) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message, code, error_subcode: 33, fbtrace_id: 'X' } }));
  };
  const ok = (res, data) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stand-in');
    const [, host, route] = url.pathname.split('/');
    const token = url.searchParams.get('access_token');
    const page = (data) => ok(res, { id: 'c1', uri: `http://127.0.0.1:${server.address().port}/${host}-upload/c1`, ...data });
    if (url.pathname.endsWith('/me/accounts')) {
      const pages = token === FB_OK ? [
        { id: 'p1', name: 'Main Page', access_token: 'PAGE_TOK', instagram_business_account: { id: 'ig1', username: 'artist' } },
        { id: 'p2', name: 'Bare Page', access_token: 'PAGE2', instagram_business_account: null },
      ] : [{ id: 'p9', name: 'Bare', access_token: 'PAGE9', instagram_business_account: null }];
      return ok(res, { data: pages });
    }
    if (route === 'me') {
      if (host === 'facebook') return token === FB_OK || token === FB_NOIG ? ok(res, { id: 'fbu', name: 'Me' }) : refuse(res, 'Invalid OAuth access token.', 190);
      return token === IG_OK ? ok(res, { user_id: 'ig9', username: 'solo' }) : refuse(res, 'Invalid token', 190);
    }
    if (route === 'ig_audio') {
      if (token !== 'PAGE_TOK' || url.searchParams.get('user_id') !== 'ig1') return refuse(res, 'Not allowed', 10);
      return ok(res, { audio: url.searchParams.get('search_query') === 'Rihaayi' ? [{ audio_id: 9001, title: 'Rihaayi', display_artist: 'Someone', audio_type: 'music', duration_in_ms: 185000 }] : [] });
    }
    if (req.method === 'POST' && /\/(ig1|ig9)\/media$/.test(url.pathname)) {
      let body = '';
      req.on('data', (d) => (body += d));
      return req.on('end', () => {
        const form = Object.fromEntries(new URLSearchParams(body));
        seen.containers.push({ token, igUser: url.pathname.split('/')[2], form });
        if (form.audio_configuration && form.audio_configuration.includes('"bad"')) return refuse(res, 'Invalid audio id', 100);
        if (form.upload_type !== 'resumable' || form.media_type !== 'REELS') return refuse(res, 'Unsupported media', 100);
        ok(res, { id: 'c1', uri: `http://127.0.0.1:${server.address().port}/${host}-upload/c1` });
      });
    }
    if (/-upload\/c1$/.test(url.pathname)) {
      let size = 0;
      req.on('data', (d) => (size += d.length));
      return req.on('end', () => {
        seen.uploads.push({ token: req.headers.authorization, offset: req.headers.offset, fileSize: req.headers.file_size, size });
        ok(res, { success: true });
      });
    }
    if (url.pathname.endsWith('/c1')) {
      seen.polls += 1;
      return ok(res, { status_code: seen.polls % 2 ? 'IN_PROGRESS' : 'FINISHED' });
    }
    if (url.pathname.endsWith('/media_publish')) {
      const igUser = url.pathname.split('/')[2];
      return ok(res, { id: `m-${igUser}` });
    }
    if (/\/m-(ig1|ig9)$/.test(url.pathname)) return ok(res, { permalink: `https://www.instagram.com/reel/${url.pathname.split('/')[2]}/` });
    refuse(res, `Unknown route ${req.method} ${url.pathname}`, 1);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function main() {
  const standIn = await startStandIn();
  // The posting code reads these when it loads, so they are set before it is required.
  process.env.PUBLISH_FB_HOST = `${standIn.base}/facebook`;
  process.env.PUBLISH_IG_HOST = `${standIn.base}/instagram`;
  process.env.PUBLISH_POLL_MS = '10';
  const publish = require('../src/studio/publish');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
  const outputDir = path.join(work, 'output');
  fs.mkdirSync(path.join(outputDir, 'r1'), { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'r1', 'v.mp4'), VIDEO);
  fs.writeFileSync(path.join(outputDir, 'r1', 'v2.mp4'), VIDEO);
  const db = openDb(path.join(work, 'studio.db'));
  const studio = { db, outputDir };
  const t = Date.now();
  db.prepare("INSERT INTO songs (id, name, file, duration, created_at, updated_at) VALUES (1,'Song','songs/s.mp3',40,?,?)").run(t, t);
  // Two finished videos; a video goes to each account only once, so some checks need their own.
  const renderIds = ['r1', 'r2'].map((reel) => {
    db.prepare("INSERT INTO reels (id, source, file_size, file_mtime, queued, added_at, updated_at) VALUES (?,?,1,1,1,?,?)").run(reel, `${reel}.mp4`, t, t);
    return db.prepare("INSERT INTO renders (reel_id, song_id, status, mode, output, seed, reel_rev, song_rev, created_at) VALUES (?,1,'done','extend',?,1,1,1,?)").run(reel, `r1/v${reel === 'r1' ? '' : '2'}.mp4`, t).lastInsertRowid;
  });
  const [renderId, renderId2] = renderIds;

  try {
    await check('a Facebook login connects the Instagram accounts linked to its Pages', async () => {
      const accounts = (await publish.addAccount(db, FB_OK)).map((a) => ({ ...a }));
      assert.deepEqual(accounts, [{ id: 'ig1', username: 'artist', kind: 'facebook', page_id: 'p1', created_at: accounts[0].created_at }]);
      assert.equal(db.prepare('SELECT token FROM accounts WHERE id=?').get('ig1').token, 'PAGE_TOK', 'the Page token is kept, not the login token');
    });

    await check('an Instagram login connects one account, without Pages', async () => {
      const accounts = await publish.addAccount(db, IG_OK);
      assert.deepEqual(accounts.map((a) => [a.id, a.username, a.kind]), [
        ['ig1', 'artist', 'facebook'],
        ['ig9', 'solo', 'instagram'],
      ]);
    });

    await check('tokens that post to nothing, or are not tokens, are refused with a reason', async () => {
      await assert.rejects(publish.addAccount(db, FB_NOIG), /no Instagram professional account linked to a Facebook Page/);
      await assert.rejects(publish.addAccount(db, 'neither-facebook-nor-instagram-token'), /did not recognise/);
      await assert.rejects(publish.addAccount(db, 'short'), /does not look like an access token/);
      assert.equal(publish.listAccounts(db).length, 2, 'nothing was added');
    });

    await check('the search lists the sounds the API can attach', async () => {
      assert.deepEqual(await publish.searchAudio(db, { accountId: 'ig1', query: 'Rihaayi' }), [{ id: '9001', title: 'Rihaayi', artist: 'Someone', duration: 185000 }]);
      assert.deepEqual(await publish.searchAudio(db, { accountId: 'ig1', query: 'nothing by that name' }), []);
      await assert.rejects(publish.searchAudio(db, { accountId: 'ig9', query: 'Rihaayi' }), /needs a login through Facebook/);
    });

    await check('a reel is posted with a sound attached and the video kept almost silent', async () => {
      const { permalink, igMediaId } = await publish.postReel(studio, { accountId: 'ig1', renderId, sound: 'attach', audioId: '9001', videoVolume: '1', audioName: 'Artist – Rihaayi', caption: 'first post' });
      assert.equal(permalink, 'https://www.instagram.com/reel/m-ig1/');
      assert.equal(igMediaId, 'm-ig1');
      const container = standIn.seen.containers.at(-1);
      assert.equal(container.token, 'PAGE_TOK');
      assert.equal(container.igUser, 'ig1');
      assert.equal(container.form.upload_type, 'resumable');
      assert.equal(container.form.media_type, 'REELS');
      assert.equal(container.form.caption, 'first post');
      assert.equal(container.form.audio_name, 'Artist – Rihaayi');
      assert.deepEqual(JSON.parse(container.form.audio_configuration), { audio_id: '9001', audio_volume: 100, video_volume: 1 });
      const upload = standIn.seen.uploads.at(-1);
      assert.equal(upload.token, 'OAuth PAGE_TOK');
      assert.equal(upload.offset, '0');
      assert.equal(upload.fileSize, String(VIDEO.length));
      assert.equal(upload.size, VIDEO.length, 'the whole video was sent');
      assert.ok(standIn.seen.polls >= 2, 'the upload was waited for until Instagram had the video');
      const post = db.prepare('SELECT * FROM posts WHERE render_id=? AND account_id=?').get(renderId, 'ig1');
      assert.deepEqual([post.ig_media_id, post.permalink, post.error], ['m-ig1', 'https://www.instagram.com/reel/m-ig1/', null]);
    });

    await check('the same video does not go to the same account twice', async () => {
      await assert.rejects(publish.postReel(studio, { accountId: 'ig1', renderId, sound: 'video' }), /already been posted/);
    });

    await check('a reel keeps the sound that is in the video, through an Instagram login', async () => {
      const { permalink } = await publish.postReel(studio, { accountId: 'ig9', renderId, sound: 'video', caption: 'second' });
      assert.equal(permalink, 'https://www.instagram.com/reel/m-ig9/');
      const container = standIn.seen.containers.at(-1);
      assert.equal(container.token, IG_OK);
      assert.equal('audio_configuration' in container.form, false);
      assert.equal('audio_name' in container.form, false);
      assert.equal(standIn.seen.uploads.at(-1).token, `OAuth ${IG_OK}`);
    });

    await check('what Instagram refuses comes back as the reason, and is remembered', async () => {
      await assert.rejects(publish.postReel(studio, { accountId: 'ig9', renderId: renderId2, sound: 'attach', audioId: 'bad' }), /Invalid audio id \(code 100\/33\)/);
      const failed = db.prepare("SELECT * FROM posts WHERE account_id='ig9' AND error IS NOT NULL").all();
      assert.equal(failed.length, 1);
      assert.match(failed[0].error, /Invalid audio id/);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM posts WHERE account_id='ig9'").get().n, 2, 'failed attempts do not count as posted');
    });

    await check('requests that cannot work are refused before anything is sent', async () => {
      const before = standIn.seen.containers.length;
      await assert.rejects(publish.postReel(studio, { accountId: 'ig9', renderId, sound: 'attach' }), /Search a sound/);
      await assert.rejects(publish.postReel(studio, { accountId: 'ig9', renderId, sound: 'louder' }), /Choose how the reel should sound/);
      await assert.rejects(publish.postReel(studio, { accountId: 'nobody', renderId, sound: 'video' }), /Connect that Instagram account first/);
      await assert.rejects(publish.postReel(studio, { accountId: 'ig9', renderId: 9999, sound: 'video' }), /not a finished video/);
      assert.equal(standIn.seen.containers.length, before);
    });

    await check('the bench shows its accounts, finished videos and posts; removing an account drops its posts', async () => {
      const state = publish.publishState(studio);
      assert.deepEqual(state.accounts.map((a) => a.username), ['artist', 'solo']);
      assert.deepEqual(state.videos.map((v) => v.output).sort(), ['r1/v.mp4', 'r1/v2.mp4']);
      assert.equal(state.posts.length, 3);
      assert.equal(JSON.stringify(state).includes(IG_OK), false, 'no token is ever shown');
      publish.removeAccount(db, 'ig9');
      assert.equal(publish.listAccounts(db).length, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM posts').get().n, 1);
    });
  } finally {
    db.close();
    standIn.server.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log(`\n${passed} publish tests passed`);
}

main().catch((err) => {
  console.error('\nPUBLISH TESTS FAILED');
  console.error(err);
  process.exit(1);
});
