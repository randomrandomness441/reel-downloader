# Reel Studio

One page that takes reels from Instagram and puts your song under them: type a hashtag,
tick the reels you like, download them, make them with a song, then post the finished
videos to your Instagram accounts, one after another, round and round.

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

The page has four tabs in a row, **To download**, **Downloaded**, **Finished** and
**Post**, each with its count. The tab in front shows its reels and its one button.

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
5. **Post.** Publish finished videos to your Instagram accounts. See the next section.

Nothing is made from a reel until you tick it under **Downloaded**. Press **Stop**
next to **Find reels** or **Download** at any time; nothing is lost, and whatever was
not finished is picked up next time. The line at the bottom says what is happening,
and **Details** shows the pipeline: what is waiting, what failed, and a **Keep /
Mute** switch for each reel.

## Posting to your accounts

The **Post** tab publishes finished videos through Instagram's own web composer —
the same "New post → Post" dialog you would drive by hand, opened and driven by the
app in its own Chrome window. Nothing is posted without your double-click on the
button.

**Add an account.** Click **Add an account**. A fresh Chrome window opens; sign in to
that account inside it. When Instagram shows you the feed, the app sees the login,
reads the account's name from the page, and saves it with the profile folder it
signed in from (`data/accounts/<login-…>/`). From then on that account can post
without signing in again. Every account has its own folder, so any number of them can
be signed in on one machine. Removing an account from the list forgets it; the folder
stays on disk, so nothing else is touched.

**Pick videos and post.** The list shows every finished video. Tick some, write one
caption for the whole batch, and press **Post N videos to M accounts** — twice, the
second click is the real one. The mapping is round and round and even:

- the first video goes to the account with the fewest posts, the second to the next,
  and so on — a batch of four videos over two accounts is two videos each;
- each video goes out in its own composer window, one at a time, with a short pause
  between posts (5 seconds; change with the `POST_COOLDOWN_MS` environment variable);
- one broken post (a signed-out account, a refused upload) does not stop the batch —
  its failure is written down in the list and the rest go out;
- a video stays tickable until **every** account has had it, so one reel can be sent
  to all accounts by posting again after each pass. Each pass moves every video one
  account further.

While a batch is going out the button shows `Posting 2/5…`, the line under it says
which account is in the window, and the result of each post — a link to the reel, or
the reason it failed — appears under **Posted**.

**What it needs to work:**

- Google Chrome on the machine, and each account signed in once through its window.
- The account's Chrome window must be closed when a batch reaches it; the poster
  opens and closes its own window for every post.
- The account must still be signed in. If a session expired, the post fails with a
  note to remove the account and add it again.
- The reel is published as the account made it: the sound is the one inside the
  video (Instagram calls it *original audio*), the trim is untouched, and a public
  account's reels can be remixed and downloaded by others (Instagram turns that on
  by default; it can be switched off per reel on the site).

**The sound, and the music note.** The web composer has no way to pick a track from
Instagram's music library — its Edit step only switches the video's own sound on or
off. So a video made here goes out with the studio's song baked in, and Instagram
shows *original audio* instead of the music note with the track's name. A reel
posted without the track cannot be given it afterwards: the note only appears when
the reel is created with a library sound, which on Instagram is done in the phone
app. If the note matters for a reel, make that video silent in the studio (volume
near 0), post it from the phone app by hand, and pick the track there — otherwise
the baked song plays under the chosen one.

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

The composer flow (find the post button, hand over the file, step through Crop and
Edit, share, read the new reel's link) was driven against the real site with one
real post on 2026-12-16. Instagram can rearrange its dialogs at any time; when that
happens, a post fails with the name of the step that broke, and the steps live in
`src/studio/composer.js`.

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
- **Posts go out one at a time** through the normal composer, with a pause between
  them. There is no burst posting and no parallel accounts by design.

No tool can promise an account will never be flagged: automating Instagram is against
its terms. A spare account is the safer choice, and after a rate-limit warning, leave
it for a few hours. Remember that many accounts posting from one machine share one
address on Instagram's side — spread the posts out (a few per account per day), and
know that accounts that mostly repost other people's work can be dropped from
recommendations by Instagram.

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

To change the pacing, edit the numbers at the top of `src/search.js` and
`src/download.js`; the pause between posts is `POST_COOLDOWN_MS` in
`src/studio/publish.js`.

## Where things go

- `downloads/` — the reels, named `<account>_<reel id>.mp4`
- `data/state.json` — the list of found reels, so it survives a restart
- `data/studio.db` — the Studio's own tables: which reels are picked, the songs, the videos, the accounts, what was posted where
- `data/archive.txt` — every reel already saved, so nothing is downloaded twice
- `data/chrome-profile/` — the signed-in Chrome profile the finder and downloader use
- `data/accounts/` — one Chrome profile folder per posting account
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
- **Checked only briefly on the real site.** Search, view counts, a download, and one
  composer post were verified with the real site (2026-12-14 and 2026-12-16). A long
  run, a rate-limit response, and the yt-dlp fallback on real reels have not been
  exercised yet.
- **Instagram changes its pages.** The reader accepts several shapes and falls back
  when one is missing, but a redesign can still break it. The diagnostics above say
  what happened, and a broken posting step names itself in the post's error.

## Tests

```bash
npm test
```

Nothing in the suite touches Instagram. `test/unit.js` checks the data reading and
saving. `test/studio.js` checks the timing rule, lyric timing and tables.
`test/studio-e2e.js` runs the pipeline on short seed clips, with Demucs replaced by a
plain audio extraction, and checks the page around it. `test/e2e.js` runs the whole
app, in headless Chrome, against `test/mock-instagram.js`, a stand-in shaped after the
real site: a keyword results page with video tiles and no counts, a per-post details
request, photos mixed in that must be skipped, expired links that force the yt-dlp
fallback, refused requests that force opening the post, and 1080p uploads whose best
copy sits in the DASH manifest. Then reels are downloaded from the page itself, the
rest through the same route the page uses, and the page is checked again. Pass
`--keep` to watch the browser: `node test/e2e.js --keep`.

The posting side is tested with the composer replaced by a fake (`REEL_POSTER=fake`),
so no Chrome window opens and nothing is published: `test/publish.js` checks the
accounts, the round-robin mapping, the fill-in passes and the failure recording;
`test/publish-e2e.js` drives the real page in headless Chrome through adding an
account, ticking a video, posting it, and the guard against posting it twice.

**One real post, by hand.** When you want to check the composer against the live
site: start the app, on the Post tab click **Add an account** and sign in with a
spare account, tick one finished video, write a caption, and click **Post** twice.
The link appears under **Posted**; the reel can be deleted from the account
afterwards. To watch it happen, leave the Chrome window visible — each post opens
its own window for a minute or two.
