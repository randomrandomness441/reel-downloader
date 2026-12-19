'use strict';

/*
 * Posting a finished video through Instagram's web composer, driven with Playwright.
 *
 * The narrow layout (560x950) is the one whose + button opens the composer. The flow, as
 * it worked on 2026-12-16 with a real post: the "New post" button, the "Post" option in its
 * flyout (a video there is shared as a reel), the hidden file input in the dialog, OK on the
 * "shared as reels" notice the first time only, Next through Crop and Edit, the caption,
 * Share, and the "Your reel has been shared" confirmation. Done lands on the profile, whose
 * grid then holds the reel at /reel/<code>/.
 *
 * Everything takes an `InstagramBrowser` (which profile, when it closes), so tests can hand
 * in a fake and no Chrome opens: REEL_POSTER=fake swaps both entry points for stand-ins.
 */

const fs = require('node:fs');

const STEP_MS = 20000; // one dialog to the next
const UPLOAD_MS = 5 * 60 * 1000; // Instagram taking the video

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const short = (err) => String(err && err.message ? err.message.split('\n')[0] : err);

/** Step wrapper: a failure must say which part of the flow broke. */
async function step(name, fn) {
  try {
    return await fn();
  } catch (err) {
    throw new Error(`${name}: ${short(err)}`);
  }
}

/** Presses "Not Now" on pop-ups that cover the page (up to three, one after another); nothing happens when there are none. */
async function closePopups(page) {
  for (let i = 0; i < 3; i += 1) {
    const notNow = page.getByRole('dialog').getByText('Not Now', { exact: true }).first();
    if (!(await notNow.isVisible({ timeout: i === 0 ? 4000 : 1500 }).catch(() => false))) return;
    await notNow.click({ timeout: STEP_MS });
    await page.waitForTimeout(800);
  }
}

/** The signed-in account's username, read from the profile picture in the sidebar. */
async function whoIsIn(page) {
  const img = page.locator('img[alt$="\'s profile picture"]').first();
  if (!(await img.isVisible().catch(() => false))) return null;
  const alt = await img.getAttribute('alt');
  return alt ? alt.replace(/'s profile picture$/, '') || null : null;
}

/** Waits for the user to sign into the open window; null when they gave up or closed it. */
async function awaitLogin({ browser, page, timeoutMs }) {
  const until = Date.now() + timeoutMs;
  let home = false; // after the session cookie appears, one reload lands on the feed
  let noTabs = 0;
  while (Date.now() < until) {
    if (!browser.ctx) return null; // the user closed the window
    // Closing the last tab leaves the browser itself running, so look for an open tab too: two looks in a row with none means it was closed.
    noTabs = browser.ctx.pages().some((p) => !p.isClosed()) ? 0 : noTabs + 1;
    if (noTabs >= 2) return null;
    if (await browser.isLoggedIn().catch(() => false)) {
      if (!home) {
        await page.goto(`${browser.baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        home = true;
      }
      const username = await whoIsIn(page).catch(() => null);
      if (username) return username;
    }
    await sleep(2000);
  }
  return null;
}

const REEL_LINKS = 'a[href^="/reel/"]';
const reelCodes = async (page) =>
  (await page.$$eval(REEL_LINKS, (links) => links.map((a) => a.getAttribute('href')))).map((href) => (/reel\/([^/?]+)/.exec(href) || [])[1]).filter(Boolean);

/** The new reel among the ones the profile shows now: the first code that was not there before. A pinned reel is first in the grid, but it was there before. */
const newReelCode = (codesNow, codesBefore) => (codesBefore ? codesNow.find((c) => !codesBefore.has(c)) : codesNow[0]) || null;

/** Which reels the profile shows now, so the new one can be told from a pinned or older one. */
async function reelsOnProfile(page, baseUrl, username) {
  await page.goto(`${baseUrl}/${username}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector(REEL_LINKS, { timeout: 6000 }).catch(() => {}); // an empty profile has none
  return new Set(await reelCodes(page).catch(() => []));
}

/** Posts one video from one account's profile. Returns the new reel's code, when it was seen. */
async function postVideo({ browser, page, videoPath, caption, username }) {
  if (!fs.existsSync(videoPath)) throw new Error(`The video is not on disk: ${videoPath}`);

  let before = null;
  if (username) await step('reading the profile', async () => (before = await reelsOnProfile(page, browser.baseUrl, username)));

  await step('opening Instagram', () =>
    page.goto(`${browser.baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 }));

  // Instagram greets a newer login with pop-ups ("Turn on Notifications", "Save your login info?") that cover the page: close them first.
  await step('closing pop-ups', () => closePopups(page));

  // 1. The + in the sidebar, and the Post option in its flyout.
  await step('the New post button', async () => {
    await page.getByRole('link', { name: 'New post' }).click({ timeout: STEP_MS });
    // Some accounts get a menu with a "Post" entry, others go straight to the "Create new post" window: take whichever shows up.
    const menu = page.getByRole('link', { name: 'Post Post' });
    const dialog = page.getByText('Create new post', { exact: true });
    await Promise.race([menu.waitFor({ state: 'visible', timeout: STEP_MS }), dialog.waitFor({ state: 'visible', timeout: STEP_MS })]);
    if (await menu.isVisible().catch(() => false)) await menu.click({ timeout: STEP_MS });
  });

  // 2. Hand the video over: the dialog's file input, or the chooser behind its button.
  await step('choosing the video', async () => {
    const input = page.locator('input[type=file]').first();
    try {
      await input.waitFor({ state: 'attached', timeout: STEP_MS });
      await input.setInputFiles(videoPath);
    } catch {
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: STEP_MS }),
        page.getByRole('button', { name: 'Select From Computer' }).click({ timeout: STEP_MS }),
      ]);
      await chooser.setFiles(videoPath);
    }
  });

  // 3. The "Video posts are now shared as reels" notice, the first time only.
  await step('the shared-as-reels notice', async () => {
    const ok = page.getByRole('button', { name: 'OK' });
    if (await ok.isVisible().catch(() => false)) await ok.click({ timeout: STEP_MS });
  });

  // 4. Crop, then Edit. Both are one Next, keeping everything as the video was made.
  await step('the Crop step', async () => {
    await page.getByRole('heading', { name: 'Crop' }).waitFor({ timeout: STEP_MS });
    await page.getByRole('button', { name: 'Next' }).click({ timeout: STEP_MS });
  });
  await step('the Edit step', async () => {
    await page.getByRole('heading', { name: 'Edit' }).waitFor({ timeout: STEP_MS });
    await page.getByRole('button', { name: 'Next' }).click({ timeout: STEP_MS });
  });

  // 5. The caption, then Share.
  await step('the New reel screen', () => page.getByRole('heading', { name: 'New reel' }).waitFor({ timeout: STEP_MS }));
  if (caption) {
    await step('the caption', () => page.getByRole('textbox', { name: 'Add a caption...' }).fill(String(caption).slice(0, 2200), { timeout: STEP_MS }));
  }
  await step('Share', () => page.getByRole('button', { name: 'Share', exact: true }).click({ timeout: STEP_MS }));

  // 6. The upload runs here; the confirmation says it is through.
  await step('the confirmation', () => page.getByText('Your reel has been shared.').waitFor({ timeout: UPLOAD_MS }));
  await step('Done', () => page.getByRole('button', { name: 'Done' }).click({ timeout: STEP_MS }));

  // 7. Done lands on the profile. The new reel is the first link that was not there before: a
  // pinned reel comes first in the grid, so "the first link" would be the wrong one.
  let code = null;
  await step('finding the reel on the profile', async () => {
    await page.locator(REEL_LINKS).first().waitFor({ timeout: STEP_MS });
    const until = Date.now() + STEP_MS;
    while (Date.now() < until) {
      const codes = await reelCodes(page);
      code = newReelCode(codes, before);
      if (code) return;
      await sleep(1500);
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    }
  }).catch(() => {}); // the reel is shared by now; a link that cannot be read must not undo that
  return { code, permalink: code ? `https://www.instagram.com/reel/${code}/` : null };
}

/* ---------- the fake, for tests: REEL_POSTER=fake ---------- */

const fake = (() => {
  let n = 0;
  const sent = []; // what each post was handed, for tests to look at
  return {
    sent,
    // A fresh profile is never signed in, but a fake one signs itself in as fake_user.
    async awaitLogin() {
      await sleep(50);
      return 'fake_user';
    },
    async postVideo({ videoPath, caption, username }) {
      await sleep(50);
      sent.push({ username, caption, videoPath });
      if (!fs.existsSync(videoPath)) throw new Error(`The video is not on disk: ${videoPath}`);
      const code = `FAKE${String((n += 1)).padStart(3, '0')}`;
      return { code, permalink: `https://www.instagram.com/reel/${code}/` };
    },
  };
})();

const pick = () => (process.env.REEL_POSTER === 'fake' ? fake : { awaitLogin, postVideo });

module.exports = { whoIsIn, awaitLogin, postVideo, newReelCode, fake, pick };
