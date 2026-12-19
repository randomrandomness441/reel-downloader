'use strict';

const fs = require('node:fs/promises');
const { chromium } = require('playwright');

const FALLBACK_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

class NotInstalledError extends Error {}

/**
 * Owns one Chrome window with a saved profile, so the Instagram login is done
 * once by hand and reused. Uses the Chrome installed on this machine.
 */
class InstagramBrowser {
  constructor({ profileDir, headless = false, viewport = null, baseUrl = 'https://www.instagram.com', loginCheck = null }) {
    this.profileDir = profileDir;
    this.headless = headless;
    // A fixed viewport instead of a maximised window: Instagram's narrow layout is the one
    // whose + button opens the composer.
    this.viewport = viewport;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.loginCheck = loginCheck;
    this.ctx = null;
    this.launching = null;
    this.ua = null;
  }

  async context() {
    if (this.ctx) return this.ctx;
    if (!this.launching) {
      this.launching = this.launch().finally(() => {
        this.launching = null;
      });
    }
    return this.launching;
  }

  async launch() {
    let ctx;
    try {
      ctx = await chromium.launchPersistentContext(this.profileDir, {
        channel: 'chrome',
        chromiumSandbox: true, // Playwright turns Chrome's sandbox off unless asked; keep it on
        headless: this.headless,
        viewport: this.headless ? { width: 1280, height: 800 } : this.viewport,
        locale: 'en-US',
        ignoreDefaultArgs: ['--enable-automation'],
        args: ['--disable-blink-features=AutomationControlled', ...(this.headless || this.viewport ? [] : ['--start-maximized'])],
      });
    } catch (err) {
      throw new NotInstalledError(`Could not start Google Chrome (${err.message.split('\n')[0]}).`);
    }
    // Look less like a script-driven browser to the pages it visits.
    await ctx.addInitScript(() => {
      try {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      } catch {
        /* ignore */
      }
    }).catch(() => {});
    ctx.on('close', () => {
      if (this.ctx === ctx) this.ctx = null;
    });
    this.ctx = ctx;
    return ctx;
  }

  async page() {
    const ctx = await this.context();
    const page = ctx.pages().find((p) => !p.isClosed());
    return page || ctx.newPage();
  }

  /** True once Instagram has handed out a session cookie. */
  async isLoggedIn() {
    if (this.loginCheck) return this.loginCheck();
    const ctx = await this.context();
    const cookies = await ctx.cookies([`${this.baseUrl}/`]);
    return cookies.some((c) => c.name === 'sessionid' && c.value);
  }

  /** Opens Instagram (its login page if signed out) and leaves the window for the user. */
  async open() {
    const page = await this.page();
    await page.goto(`${this.baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    return page;
  }

  /** With `launch: false` it never opens Chrome, and falls back to a standard Chrome UA. */
  async userAgent({ launch = true } = {}) {
    if (this.ua) return this.ua;
    if (!launch && !this.ctx) return FALLBACK_UA;
    try {
      const page = await this.page();
      this.ua = await page.evaluate(() => navigator.userAgent);
    } catch {
      /* fall through */
    }
    return (this.ua = this.ua || FALLBACK_UA);
  }

  /** Writes the session as a Netscape cookies file for yt-dlp. Delete it when done. */
  async writeCookiesFile(file) {
    const ctx = await this.context();
    const cookies = await ctx.cookies([`${this.baseUrl}/`, 'https://www.instagram.com/', 'https://i.instagram.com/']);
    const lines = ['# Netscape HTTP Cookie File'];
    const fallbackExpiry = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
    for (const c of cookies) {
      const expires = c.expires > 0 ? Math.floor(c.expires) : fallbackExpiry;
      lines.push([c.domain, 'TRUE', c.path || '/', c.secure ? 'TRUE' : 'FALSE', expires, c.name, c.value].join('\t'));
    }
    await fs.mkdir(file.split('/').slice(0, -1).join('/'), { recursive: true });
    await fs.writeFile(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    return cookies.length;
  }

  async close() {
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) await ctx.close().catch(() => {});
  }
}

module.exports = { InstagramBrowser, NotInstalledError };
