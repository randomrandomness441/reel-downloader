/* Accounts: the Instagram logins the studio uses, and what each has been asked to do. */

import { $, esc, api, act, toast } from './util.js';
import { S } from './state.js';
import { activityHtml } from './home.js';

let timer = null;
let host = null;

export async function mountAccounts(root) {
  host = root;
  root.innerHTML = `
    <div class="homehead"><h2>Accounts</h2></div>
    <section class="box finder">
      <div class="row"><b class="grow">Finding reels and downloading</b><span id="login-pill" class="pill text"></span><button id="login-btn" class="quiet">Sign in to Instagram</button></div>
      <p class="hint">One login does the searching and the downloads for every project. It stays on this Mac.</p>
      <div id="finder-activity" class="agrid one"></div>
    </section>
    <section class="box">
      <div class="row"><b class="grow">Accounts to post to</b><span id="adding-note" class="hint"></span><button id="cancel-add" class="quiet" hidden>Cancel sign-in</button><button id="add-account" class="quiet">Add an account</button></div>
      <p class="hint">Each signs in once, in its own Chrome window; the login stays on this Mac. Videos go out one account after another, round and round. A project's Post step says which accounts it uses.</p>
      <div id="account-cards" class="agrid"></div>
    </section>`;
  root.addEventListener('click', act(async (e) => {
    if (e.target.closest('#add-account')) {
      await api('POST', '/api/publish/accounts');
      toast('Opened a Chrome window. Sign in to Instagram in it.');
      return paint();
    }
    if (e.target.closest('#cancel-add')) {
      await api('POST', '/api/publish/accounts/cancel');
      toast('Sign-in cancelled.');
      return paint();
    }
    const remove = e.target.closest('[data-remove-account]');
    if (remove) {
      await api('DELETE', `/api/publish/accounts/${encodeURIComponent(remove.dataset.removeAccount)}`);
      return paint();
    }
    if (e.target.closest('#login-btn')) {
      $('login-pill').textContent = 'Opening Instagram in Chrome. Sign in there.';
      await api('POST', '/api/login');
      const until = Date.now() + 10 * 60 * 1000;
      const poll = async () => {
        S.loggedIn = (await api('GET', '/api/login').catch(() => ({}))).loggedIn;
        paintLogin();
        if (S.loggedIn || Date.now() > until || !host.isConnected) return;
        setTimeout(poll, 3000);
      };
      poll();
    }
  }));
  await paint();
}

export function paintLogin() {
  const pill = $('login-pill');
  if (!pill) return;
  pill.textContent = S.loggedIn == null ? 'Not signed in' : S.loggedIn ? 'Signed in' : 'Not signed in';
  pill.className = `pill text ${S.loggedIn == null ? 'dim' : S.loggedIn ? 'ok' : 'off'}`;
}

export async function paint() {
  if (!$('account-cards')) return;
  clearTimeout(timer);
  const [pub, metrics, login] = await Promise.all([
    api('GET', '/api/publish/state').catch(() => ({})),
    api('GET', '/api/metrics').catch(() => ({ rows: [], today: '', since: '' })),
    api('GET', '/api/login').catch(() => ({})),
  ]);
  S.accounts = pub.accounts || [];
  S.loggedIn = login.loggedIn;
  if (!$('account-cards')) return;
  paintLogin();
  $('finder-activity').innerHTML = activityHtml(metrics, { only: 'finder' });
  const byName = new Map(S.accounts.map((a) => [`@${a.username}`, a]));
  const remove = (actor) => (byName.has(actor) ? `<button class="quiet" data-remove-account="${esc(byName.get(actor).id)}">Remove</button>` : '');
  const cards = S.accounts.map((a) => activityHtml(metrics, { only: `@${a.username}`, extra: remove })).join('');
  $('account-cards').innerHTML = cards || '<p class="hint" style="padding:12px 0">No account yet. Add one and sign in inside the window that opens.</p>';
  $('adding-note').textContent = pub.adding ? 'A Chrome window is open. Sign in to Instagram in it; the account appears here when you are in.' : pub.note || '';
  $('add-account').disabled = Boolean(pub.adding);
  $('cancel-add').hidden = !pub.adding;
  if (pub.adding) timer = setTimeout(paint, 3000); // while a sign-in window waits, watch for it
}
