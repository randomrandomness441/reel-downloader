'use strict';

/*
 * Posting finished reels through Instagram's official API (the Instagram Platform).
 *
 * A Facebook login (an Instagram professional account linked to a Facebook Page) is what the
 * sound features need: searching the sounds the API can attach, and attaching one. An
 * Instagram login can post, without them.
 *
 * The video is sent straight from this computer (a resumable upload), so it needs no
 * public address. Nothing is posted except through an explicit request.
 */

const fs = require('node:fs');
const path = require('node:path');
const { tx } = require('./db');
const { UserError } = require('./worker');

const VERSION = 'v27.0';
const hosts = {
  facebook: process.env.PUBLISH_FB_HOST || `https://graph.facebook.com/${VERSION}`,
  instagram: process.env.PUBLISH_IG_HOST || `https://graph.instagram.com/${VERSION}`,
};
const POLL_MS = Number(process.env.PUBLISH_POLL_MS) || 3000;
const WAIT_MS = 10 * 60 * 1000;

const now = () => Date.now();

const describe = (data) => {
  const e = data && data.error ? data.error : data || {};
  const text = e.error_user_msg || e.message || e.error || 'Instagram refused the request';
  return typeof text === 'string' ? `${text}${e.code ? ` (code ${e.code}${e.error_subcode ? `/${e.error_subcode}` : ''})` : ''}` : 'Instagram refused the request';
};

/** One call to the API. `form` makes it a POST; the token is never put into an error message. */
async function call(host, route, { token, params, form } = {}) {
  const url = `${host}/${route}?${new URLSearchParams({ access_token: token, ...params })}`;
  let res;
  try {
    res = await fetch(url, {
      method: form ? 'POST' : 'GET',
      headers: form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {},
      body: form,
    });
  } catch (err) {
    throw new Error(`Instagram could not be reached (${err.message}).`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new UserError(describe(data));
  return data;
}

/** Asks the token who it is for, and which Instagram accounts it can post to. */
async function inspectToken(token) {
  const value = String(token || '').trim();
  if (value.length < 20) throw new UserError('That does not look like an access token.');
  let viaFacebook = true;
  try {
    await call(hosts.facebook, 'me', { token: value });
  } catch {
    viaFacebook = false;
  }
  if (!viaFacebook) {
    let me;
    try {
      me = await call(hosts.instagram, 'me', { token: value, params: { fields: 'user_id,username' } });
    } catch {
      throw new UserError('Instagram did not recognise that token.');
    }
    return [{ id: String(me.user_id), username: me.username, kind: 'instagram', pageId: null, token: value }];
  }
  const pages = await call(hosts.facebook, 'me/accounts', {
    token: value,
    params: { fields: 'name,instagram_business_account{id,username},access_token', limit: '100' },
  });
  const out = (pages.data || [])
    .filter((page) => page.instagram_business_account)
    .map((page) => ({
      id: String(page.instagram_business_account.id),
      username: page.instagram_business_account.username,
      kind: 'facebook',
      pageId: String(page.id),
      token: page.access_token || value,
    }));
  if (!out.length) {
    throw new UserError('This login has no Instagram professional account linked to a Facebook Page. Switch the account to Creator or Business and link it to a Page first.');
  }
  return out;
}

const listAccounts = (db) => db.prepare('SELECT id, username, kind, page_id, created_at FROM accounts ORDER BY username').all();

/** Connects every account the token can post to. The token stays in the local tables. */
async function addAccount(db, token) {
  const accounts = await inspectToken(token);
  tx(db, () => {
    for (const a of accounts) {
      db.prepare(
        `INSERT INTO accounts (id, username, kind, page_id, token, created_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET username=excluded.username, kind=excluded.kind, page_id=excluded.page_id, token=excluded.token`,
      ).run(a.id, a.username, a.kind, a.pageId, a.token, now());
    }
  });
  return listAccounts(db);
}

function removeAccount(db, id) {
  db.prepare('DELETE FROM accounts WHERE id=?').run(String(id));
}

function accountFor(db, id) {
  const account = db.prepare('SELECT * FROM accounts WHERE id=?').get(String(id));
  if (!account) throw new UserError('Connect that Instagram account first.');
  return account;
}

/** Searches the sounds the API can attach to a reel: music, or sounds from existing reels. */
async function searchAudio(db, { accountId, query, type = 'music' }) {
  if (type !== 'music' && type !== 'original_sound') throw new UserError('Unknown kind of sound.');
  const account = accountFor(db, accountId);
  if (account.kind !== 'facebook') throw new UserError('Searching sounds needs a login through Facebook, with a Page linked to the account.');
  const data = await call(hosts.facebook, 'ig_audio', {
    token: account.token,
    params: { audio_type: type, user_id: account.id, search_query: String(query || '').slice(0, 100) },
  });
  return (data.audio || []).map((a) => ({ id: String(a.audio_id), title: a.title || '', artist: a.display_artist || '', duration: a.duration_in_ms || null }));
}

/** Waits until the container has the video, or reports why it could not. */
async function settled(host, token, id) {
  const until = Date.now() + WAIT_MS;
  for (;;) {
    const { status_code: status } = await call(host, id, { token, params: { fields: 'status_code' } });
    if (status === 'FINISHED') return;
    if (status === 'ERROR' || status === 'EXPIRED') throw new UserError(`Instagram could not take the video (status ${status}).`);
    if (Date.now() > until) throw new UserError('Instagram took too long to take the video.');
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/**
 * Posts one finished video to one account, once.
 * sound: 'video' keeps the sound that is in the video; 'attach' adds a sound found with
 * searchAudio and sets how loud the video's own sound stays.
 */
async function postReel(studio, job) {
  const { db, outputDir } = studio;
  if (job.sound !== 'video' && job.sound !== 'attach') throw new UserError('Choose how the reel should sound.');
  if (job.sound === 'attach' && !job.audioId) throw new UserError('Search a sound and pick one to attach.');
  const account = accountFor(db, job.accountId);
  const render = db
    .prepare("SELECT id, output FROM renders WHERE id=? AND status='done' AND output IS NOT NULL")
    .get(Number(job.renderId));
  if (!render) throw new UserError('That is not a finished video.');
  if (db.prepare('SELECT 1 FROM posts WHERE render_id=? AND account_id=? AND ig_media_id IS NOT NULL').get(render.id, account.id)) {
    throw new UserError('That video has already been posted to that account.');
  }
  const file = path.join(outputDir, render.output);
  if (!fs.existsSync(file)) throw new UserError('The finished video is not on disk any more.');

  const { lastInsertRowid: postId } = db.prepare('INSERT INTO posts (render_id, account_id, created_at) VALUES (?,?,?)').run(render.id, account.id, now());
  const host = hosts[account.kind];
  const token = account.token;
  try {
    const form = new URLSearchParams({ media_type: 'REELS', upload_type: 'resumable' });
    if (job.caption) form.set('caption', String(job.caption).slice(0, 2200));
    if (job.audioName) form.set('audio_name', String(job.audioName).slice(0, 100));
    if (job.sound === 'attach') {
      form.set(
        'audio_configuration',
        JSON.stringify({ audio_id: String(job.audioId), audio_volume: clampVolume(job.audioVolume, 100), video_volume: clampVolume(job.videoVolume, 100) }),
      );
    }
    const container = await call(host, `${account.id}/media`, { token, form });

    const bytes = fs.readFileSync(file);
    let res;
    try {
      res = await fetch(container.uri, {
        method: 'POST',
        headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(bytes.length) },
        body: bytes,
      });
    } catch (err) {
      throw new Error(`The video could not be sent to Instagram (${err.message}).`);
    }
    const uploaded = await res.json().catch(() => ({}));
    if (!res.ok) throw new UserError(describe(uploaded));

    await settled(host, token, container.id);
    const published = await call(host, `${account.id}/media_publish`, { token, form: new URLSearchParams({ creation_id: container.id }) });
    const { permalink } = await call(host, published.id, { token, params: { fields: 'permalink' } });
    db.prepare('UPDATE posts SET ig_media_id=?, permalink=?, error=NULL WHERE id=?').run(String(published.id), permalink || null, postId);
    return { permalink, igMediaId: String(published.id) };
  } catch (err) {
    db.prepare('UPDATE posts SET error=? WHERE id=?').run(err.message, postId);
    throw err;
  }
}

function clampVolume(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.min(100, Math.round(n)) : fallback;
}

/** What the page shows: the accounts, the finished videos, and what was posted where. */
function publishState(studio) {
  const { db } = studio;
  const accounts = listAccounts(db);
  const videos = db
    .prepare(
      `SELECT r.id, r.output, r.out_duration, re.id AS reel_id, s.name AS song_name
       FROM renders r JOIN reels re ON re.id=r.reel_id JOIN songs s ON s.id=r.song_id
       WHERE r.status='done' AND r.output IS NOT NULL ORDER BY r.finished_at DESC`,
    )
    .all();
  const posts = db
    .prepare(
      `SELECT p.id, p.render_id, p.account_id, a.username, p.ig_media_id, p.permalink, p.error, p.created_at
       FROM posts p JOIN accounts a ON a.id=p.account_id ORDER BY p.id DESC LIMIT 50`,
    )
    .all();
  return { accounts, videos, posts };
}

module.exports = { addAccount, removeAccount, listAccounts, searchAudio, postReel, publishState };
