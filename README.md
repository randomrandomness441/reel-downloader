# Reel Downloader

Type one or more hashtags. It scrolls Instagram's results for them in a Chrome
window you are signed into, finds the view count of each reel, keeps the ones with
enough views, shows them in a grid with a play button and a checkbox, and downloads
the ones you tick, ten at a time.

## Run it

```bash
npm install
npm start
```

Then open <http://localhost:4310> (it opens by itself). You need Google Chrome on
this machine, and `yt-dlp` for the fallback path (`brew install yt-dlp`).

## Sign in once

Click **Sign in to Instagram**. A Chrome window opens; log in there as usual (two-factor
codes work). The session is kept in `data/chrome-profile/`, so the next time it is
already signed in.

This is a separate Chrome profile. Your everyday Chrome is not touched.

## Use it

1. Type hashtags, separated by commas or spaces (`aura, auraedits`). `#` is optional.
2. Set **Min views** (100,000 by default) and press **Search**.
3. It scrolls a little, checks the view counts of what it found, and repeats.
   Reels that pass appear in the grid as they are checked, already ticked. It
   stops a hashtag once **Reels to aim for** reels have passed.
4. Untick what you do not want, press **Download selected**. Each reel shows
   *Queued*, then *Downloading*, then *Downloaded*.

Click a reel's play button to watch it inside the grid. Click **Stop search** or
**Stop download** at any time; nothing is lost, and whatever was not finished is
picked up next time.

## What Instagram's page gives, and what it does not

Checked against the real site on 2026-12-14:

- A hashtag address opens Instagram's **keyword results page**. Its tiles link
  posts with `/p/…` addresses, not `/reel/…`.
- Every video tile **already contains the video's link**, so downloading needs no
  extra request to Instagram.
- The tiles show **no numbers at all**: no views, no likes. The Reels viewer page
  returns an empty view count too.
- So the view count of each reel comes from **one small request per reel**, the same
  request the site uses for a post's details.

## How it avoids getting the account flagged

- **One real Chrome, one session.** No other program talks to Instagram with your login,
  apart from the yt-dlp fallback below.
- **It scrolls like a person.** Short random steps, 1.5–3 s between them, a longer pause
  every 6–10 scrolls, 8–15 s between hashtags.
- **View counts go ten at a time.** 1.5–3 s between requests, then a 15–25 s rest
  before the next ten.
- **If that request fails**, the post is opened in a second tab, the way you would
  open it: 10 per batch, 4–8 s apart, 60–90 s rest between batches.
- **Downloads skip Instagram's servers.** Videos come straight from Instagram's CDN,
  one at a time, 1.5–3 s apart, with a 60–90 s rest every 10.
- **yt-dlp is the fallback only**, for reels whose link has expired. It runs with the
  same session, one at a time, with the same batching. The session file it needs is
  deleted when the batch ends.
- **It stops itself** when Instagram shows a security check or a rate-limit page.

No tool can promise an account will never be flagged: automating Instagram is against
its terms. A spare account is the safer choice, and after a rate-limit warning, leave
it for a few hours.

## Settings

| Setting | Meaning |
|---|---|
| Min views | Only reels at or above this count are shown |
| Reels to aim for | Per hashtag: stop once this many have passed (50). A reel found under several hashtags is one card |
| Max scrolls per hashtag | Hard stop for scrolling one page (80) |
| Max reels per hashtag | Stop scrolling once this many videos are seen (400) |
| Max reels to check per hashtag | How many view counts may be looked up (300). Reels beyond it are left unchecked |

To change the pacing, edit the numbers at the top of `src/search.js` and `src/download.js`.

## Where things go

- `downloads/` — the videos, named `<account>_<reel id>.mp4`
- `data/state.json` — the list, so the grid and *Downloaded* marks survive a restart
- `data/archive.txt` — every reel already saved, so nothing is downloaded twice
- `data/chrome-profile/` — the signed-in Chrome profile

`data/` and `downloads/` are in `.gitignore`.

## When a search finds nothing

Open <http://localhost:4310/api/debug>. It shows what the last search saw: which
requests the page made, where the view counts were in the answers, how each check
went, and a description of the page. `/api/debug.png` is a screenshot of the app's
Chrome window. Both only read; neither contacts Instagram.

## Limits

- **Every reel costs one check.** Because the page shows no counts, each candidate
  needs one small request. A check takes about 2 seconds plus the rests, so aiming
  for 20 reels usually takes one to three minutes.
- **Checked only briefly on the real site.** Search, view counts and a download were
  verified with a handful of reels on 2026-12-14. A long run, a rate-limit response,
  and the yt-dlp fallback on real reels have not been exercised yet.
- **Instagram changes its pages.** The reader accepts several shapes and falls back
  when one is missing, but a redesign can still break it. The diagnostics above say
  what happened.

## Tests

```bash
npm test
```

`test/unit.js` checks the data reading and saving. `test/e2e.js` runs the whole app,
in headless Chrome, against `test/mock-instagram.js`, a stand-in shaped after the real
site: a keyword results page with video tiles and no counts, a per-post details
request, photos mixed in that must be skipped, expired links that force the yt-dlp
fallback, and refused requests that force opening the post. Then a download of every
reel, a stop, and the grid page. Pass `--keep` to watch the browser:
`node test/e2e.js --keep`.
