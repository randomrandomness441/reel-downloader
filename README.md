# Reel Studio

One page that takes reels from Instagram and puts your song under them: type a hashtag,
tick the reels you like, download them, then make them with a song.

## Run it

```bash
npm install
npm start
```

Then open <http://localhost:4310> (it opens by itself). You need Google Chrome on
this machine, and `yt-dlp` for the fallback path (`brew install yt-dlp`). Making videos
needs `ffmpeg` and Demucs, which keeps the voice of a reel and drops its old music
(`brew install ffmpeg`, `pipx install demucs`). Node 22.13 or newer.

## Sign in once

Open **Settings** (top right) and click **Sign in to Instagram**. A Chrome window
opens; log in there as usual (two-factor codes work). The session is kept in
`data/chrome-profile/`, so the next time it is already signed in.

This is a separate Chrome profile. Your everyday Chrome is not touched.

## Use it

The page has three tabs in a row, **To download**, **Downloaded** and **Finished**, each
with its count. The tab in front shows its reels and its one button.

1. **Find.** Type hashtags in the search bar, separated by commas or spaces
   (`aura, kobe`). `#` is optional. Press **Find reels**. It scrolls Instagram's
   results in the Chrome window you are signed into, checks the view count of each
   reel, and keeps the ones with enough views (100,000 by default; change it under
   **Settings**).
2. **To download.** Reels that pass appear here as they are checked, already ticked,
   each with its views and its sharpness (`720p`, `1080p`). Click a reel to watch
   it. Untick what you do not want and press **Download**. The best copy Instagram
   has is taken: a reel uploaded in 1080p comes in 1080p.
3. **Downloaded.** What you saved arrives here, already ticked, and this tab comes to
   the front. Tick the reels to give the song to and press **Make reels**. A card
   marked *too long* does not fit the song. **Open folder** shows where the reels are
   kept on this computer: `downloads/`, one file per reel.
4. **Finished.** Each made video appears here as it is done. Click a reel to play
   it; **Save** takes the video to your Mac, and **Open folder** shows `output/`, where
   every finished video is kept, one folder per reel.

Nothing is made from a reel until you tick it under **Downloaded**. Press **Stop**
next to **Find reels** or **Download** at any time; nothing is lost, and whatever was
not finished is picked up next time. The line at the bottom says what is happening,
and **Details** shows the pipeline: what is waiting, what failed, and a **Keep /
Mute** switch for each reel.

## The song, and how it fits a reel

Click the song's name at the top right (or **Add a song**). Upload the part of a song
you want, as an audio file, say at which second it should start and how loud it should
be, and paste its lyrics if you like. A line may begin with its time in the song, like
`[00:31.20] this line`.

The length of the song part decides how it fits a reel:

- a second or more longer than the reel: the whole song, with photos and lyrics after the reel;
- within a second of the reel: the shorter of the two;
- the reel up to 3 seconds longer: the reel is cut to the song;
- the reel longer than that: *too long*, and nothing is made.

A reel starts muted: you hear only the song. To keep a reel's own voice as well (a
voice-over, for example), switch it to **Keep** under **Details**. A picked reel gets a
video with every song; select a song in the Songs list to see its finished videos.

**Photos** (under **Settings**) fill the time after a reel ends, one every few seconds
with the lyrics on top, and sit blurred behind reels that are not upright. With no
photos, stills from the reel itself are used.

Change a song's start, volume or lyrics, or switch a reel between Mute and Keep, and
only the videos that depend on it are made again. **Make all again** redoes every video
of a song with other random photos. On a Mac the app keeps the computer awake while it
has work, so a batch is finished even if you step away.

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
- **The best copy of a reel is not always the one listed.** A reel uploaded in 1080p is
  listed at 720p. The same request also carries a second list in which the 1080p copy sits,
  as a picture file and a sound file. The app takes that copy when it exists, joins the two
  on this machine, and shows the sharpness on each card (`720p`, `1080p`). A reel uploaded
  in 720p has nothing better anywhere.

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

Under **Settings** at the top right:

| Setting | Meaning |
|---|---|
| Min views | Only reels at or above this count are kept (100,000) |
| Reels to aim for | Per hashtag: stop once this many have passed (50). A reel found under several hashtags is one card |
| Max scrolls per hashtag | Hard stop for scrolling one page (80) |
| Max reels per hashtag | Stop scrolling once this many videos are seen (400) |
| Max reels to check per hashtag | How many view counts may be looked up (300). Reels beyond it are left unchecked |

**Clear the To download list** forgets the reels that were found but not downloaded.
Downloaded reels and finished videos are not touched.

To change the pacing, edit the numbers at the top of `src/search.js` and `src/download.js`.

## Where things go

- `downloads/` — the reels, named `<account>_<reel id>.mp4`
- `data/state.json` — the list of found reels, so it survives a restart
- `data/studio.db` — the Studio's own tables: which reels are picked, the songs, the videos
- `data/archive.txt` — every reel already saved, so nothing is downloaded twice
- `data/chrome-profile/` — the signed-in Chrome profile
- `output/` — the finished videos, one folder per reel

`data/`, `downloads/` and `output/` are in `.gitignore`.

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

`test/unit.js` checks the data reading and saving. `test/studio.js` checks the timing
rule, lyric timing and tables, and `test/studio-e2e.js` runs the pipeline on short seed
clips, with Demucs replaced by a plain audio extraction, and checks the page around it.
`test/e2e.js` runs the whole app, in headless Chrome, against `test/mock-instagram.js`, a
stand-in shaped after the real site: a keyword results page with video tiles and no
counts, a per-post details request, photos mixed in that must be skipped, expired links
that force the yt-dlp fallback, refused requests that force opening the post, and 1080p
uploads whose best copy sits in the DASH manifest. Then reels are downloaded from the
page itself, the rest through the same route the page uses, and the page is checked
again. Pass `--keep` to watch the browser: `node test/e2e.js --keep`.
