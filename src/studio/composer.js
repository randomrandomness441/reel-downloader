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
  while (Date.now() < until) {
    if (!browser.ctx) return null; // the user closed the window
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

/** Posts one video from one account's profile. Returns the reel's code, when it was seen. */
async function postVideo({ browser, page, videoPath, caption }) {
  if (!fs.existsSync(videoPath)) throw new Error(`The video is not on disk: ${videoPath}`);

  await step('opening Instagram', () =>
    page.goto(`${browser.baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 }));

  // 1. The + in the sidebar, and the Post option in its flyout.
  await step('the New post button', async () => {
    await page.getByRole('link', { name: 'New post' }).click({ timeout: STEP_MS });
    await page.getByRole('link', { name: 'Post Post' }).click({ timeout: STEP_MS });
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

  // 7. Done lands on the profile; the newest reel in the grid is ours.
  let code = null;
  await step('finding the reel on the profile', async () => {
    const first = page.locator('a[href^="/reel/"]').first();
    await first.waitFor({ timeout: STEP_MS });
    code = (/reel\/([^/?]+)\/?/.exec(await first.getAttribute('href')) || [])[1] || null;
  });
  return { code, permalink: code ? `https://www.instagram.com/reel/${code}/` : null };
}

/* ---------- the fake, for tests: REEL_POSTER=fake ---------- */

const fake = (() => {
  let n = 0;
  return {
    // A fresh profile is never signed in, but a fake one signs itself in as fake_user.
    async awaitLogin() {
      await sleep(50);
      return 'fake_user';
    },
    async postVideo({ videoPath }) {
      await sleep(50);
      if (!fs.existsSync(videoPath)) throw new Error(`The video is not on disk: ${videoPath}`);
      const code = `FAKE${String((n += 1)).padStart(3, '0')}`;
      return { code, permalink: `https://www.instagram.com/reel/${code}/` };
    },
  };
})();

const pick = () => (process.env.REEL_POSTER === 'fake' ? fake : { awaitLogin, postVideo });

module.exports = { whoIsIn, awaitLogin, postVideo, fake, pick };
