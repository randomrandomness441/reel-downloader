# Reel Studio

A studio for short videos, where each creator builds their own **flow**: the steps they want,
in the order they want. Find reels on Instagram or drop in your own clips, check them, trim
them, approve them, put a song under them, schedule them, post them to your accounts. Every
creator's work lives in a **project** with its own flow, reels, songs and folder. The
dashboard and the account activity are inside the studio, on its home page.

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

Open **Accounts** in the sidebar and click **Sign in to Instagram**. A Chrome window
opens; log in there as usual (two-factor codes work). The session is kept in
`data/chrome-profile/`, so the next time it is already signed in.

This is a separate Chrome profile. Your everyday Chrome is not touched.

## Use it

A sidebar on the left: **Home**, your **Projects**, then the shared **Accounts** and the
**Steps** catalog. (Addresses are `#/`, `#/p/3`, `#/p/3/flow`, `#/p/3/assets`, `#/accounts`,
`#/steps`.)

**Home** is the dashboard: a card per project (its flow as a row of steps, and how many are
found, saved, made, posted, turned away), and under them what each account did today and in
the last 7 days. Instagram publishes no limits, so there is no risk score; the bars are for
comparing load.

**New project** (the **+** in the sidebar) starts from a template, and every step can be
changed afterwards:

| Template | Flow |
|---|---|
| Remix reels with a song | find, download, make, post |
| Edit, review, post | find, download, make, quote, approve, post |
| Research only | find, download, approve |
| Repost clips | find, download, check, trim, approve, schedule, post |
| My own clips | your folder, check, approve, post |

A project page has three tabs.

- **Board.** Drawn from the project's flow: one tab for each step that takes reels ("To
  download", "To check", "To approve", "To post"), then **Done** and **Turned away** (with the
  reason on each card). The main button names what one press does ("Download & make 3"; hover
  for the chain), and where the steps after it are automatic it also offers "Download only".
  After a press the board follows the reels to where they went. The first step has its own
  panel: hashtags for **Find reels**, the project's folder for **Your own clips** (a video you
  put in the folder shows up by itself).
- **Flow.** The editor. **Add a step** from the catalog, move steps up and down, remove them,
  choose for each whether it runs **Automatic** (right after the step before) or **I start
  it**, and fill in its settings. It is checked as you edit ("Make with the song needs a saved
  file: put Download before it") and a flow that does not hold together cannot be saved.
- **Assets.** The project's songs and photos, shown when the flow has a step that makes videos.

Adding a song: with a Make step and no song, the main button says **Add a song**; pick an
audio file and it becomes the song. Start time, volume and lyrics are under **Edit**. A card
marked *too long* does not fit the song.

Press **Stop** next to **Find reels** at any time; nothing is lost. The line at the bottom says
what is happening.

## Posting to your accounts

Posting is done from the **Finished** tab, through Instagram's own web composer, the same
"New post → Post" dialog you would drive by hand, opened and driven by the app in its own
Chrome window. Nothing is posted until you press the second button.

**Add an account.** Under **Accounts → Accounts to post to**, click **Add an account**. A fresh
Chrome window opens; sign in to that account inside it. When Instagram shows you the feed, the
app reads the account's name from the page and saves it with the profile folder it signed in
from (`data/accounts/<login-…>/`). Every account has its own folder, so any number of them can
be signed in on one machine. Removing an account forgets it; the folder stays on disk.

**Post.** The videos you have just made are ticked. Press **Post N**: a panel opens with a
caption box and a button that says **Post N videos to M accounts**. That button sends. (With
no account yet it says **Add an account first** and takes you to Accounts.) The mapping is
round and round and even:

- the first video goes to the account with the fewest posts, the second to the next, and so
  on: four videos over two accounts is two each;
- each video goes out in its own composer window, one at a time, with a short pause between
  posts (5 seconds; change with the `POST_COOLDOWN_MS` environment variable);
- one broken post (a signed-out account, a refused upload) does not stop the batch; its reason
  is written down and shown, and the rest go out;
- a video stays ticked until **every** account has had it: press **Post** again for the next
  pass. A card shows `posted 1/2`, then `posted`.

Every post is written down before it is sent. If the app is stopped in the middle, the posts
that never finished are shown as failed with that reason, and nothing is sent again by itself:
tick the video and post it again. A post whose link could not be read still counts as posted
(it links to the profile), so it is never sent twice.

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

## Steps and the flow

A flow is an ordered list of step **instances**, `{ key, step, gate, config }`, saved with the
project. A step says what a reel must have to enter (`needs`) and what it has afterwards
(`gives`): a `link` (found on Instagram), a `file` (saved here), a `video` (finished), or
`posted`. A step with no `gives` passes the reel through as it is (a check, an approval).
`gate` is `auto` (runs right after the step before it) or `manual` (waits for you).

| Step | Needs, gives | What it does | Settings |
|---|---|---|---|
| Find reels | nothing, link | Searches hashtags, one after another | hashtags, min views, how many to keep, scroll and lookup limits |
| Download | link, file | Saves the reels here | |
| Your own clips | nothing, file | Takes videos dropped into the project folder | |
| Check clips | file, file | Turns away clips that are too short, too long, not vertical, too small, each with its reason | min and max seconds, vertical only, min height |
| Trim | file, file | Cuts seconds off the start or end, crops to 9:16. The original is kept in `originals/` | cut start, cut end, crop |
| Approve | file or video, same | Waits until you tick what goes on | |
| Add a quote | video or file, same | Dims the first seconds and puts a quote over them, typed or word by word. The original is kept in `data/edits/`, and every edit starts from it | typed, words, the list of quotes |
| Make with the song | file, video | Song under each reel (Demucs and ffmpeg), one video per song | |
| Schedule posts | video or file, same | Gives each a time on each account | minutes apart, most per account per day |
| Post to accounts | video or file, posted | Posts round and round; with a time set, waits for it | which accounts, each video to one account taking turns (or to every account), caption |

**Edit, review, post.** The *Edit, review, post* template is the loop: reels are found, downloaded,
made with your song, and a quote is put on each. They then wait in **To approve**, where every
card has **Send**, **Re-edit** and **Ignore**, and an **edited · typed** (or **words**) tag with the
quote in its tooltip.

- **Send** puts the reel in the poster's line. The poster takes the next account in turn, opens that
  account's own Chrome window and posts that one reel, with the song already in it. Send as many as
  you like while it works: they join the end of the line, one after another. With no account added
  it says so and the reel stays where it is.
- **Re-edit** tries the next style and the next quote, from the saved original, so quotes never stack.
- **Ignore** turns the reel away ("Ignored by you"); it stays saved under *Turned away*.

**The board.** A flow that finds, downloads, edits and posts is shown as four places: **Found**,
**Downloaded**, **Edited**, **Posted** (and a quiet *Turned away*). Each has one button: *Download*,
*Edit*, *Post*. Making and quoting run by themselves, so a reel being made is still *Downloaded*;
everything edited and not yet posted stays in *Edited*. Tick reels there and press **Edit** to type a
quote, a closing quote and a caption for them (empty means "the next quote"), then **Post**. The size
buttons (S M L XL) make the cards as tall as a reel. Other flows keep one tab per step.

**Edited videos.** Editing a reel gives one video per style (typed, words), each its own file in a
`variants/` folder beside the made video, which is never changed. In *Edited* each is a card of its
own, with its style tag, and a row of tags (All / typed / words) filters them. Tick the ones you want,
**Edit** them (their words, closing quote, caption), or **Post** them: each goes to the next account in
turn. A reel stays in *Edited* until every one of its edited videos has gone out; the ✕ on a card
throws that video away (when it was the reel's last, the reel is turned away). Cards are stacked: the
video, then its words, then its buttons. While a quote is on screen the picture under it is softened.

**Long reels.** A reel more than 3 seconds longer than the song is "too long" and cannot be ticked,
unless the Make step's *A reel longer than the song is cut to the song* is on (the *Edit, review,
post* template turns it on). Then the reel is cut to the song's length and made like any other.

**Closing quote.** When the song is longer than the reel, the video goes on after the reel ends. In that
part the picture dims and a short, strong line comes in word by word while the song plays. It is picked
from the step's *Closing quotes* list so that it has time to be read, can be typed in the Edit panel,
and can be switched off in the step's settings. Captions are kept per reel and posted with it.

Quotes come from a list you can change in the step's settings; the shipped ones are generic lines
with no attributions. Each quote is drawn once in a headless Chrome and kept in `data/quotes/`.

Scheduled posts are sent by a timer while the app runs, and they survive a restart (the times
were your choice). Posts that were already on their way when the app stopped are marked failed,
not resumed, so nothing is sent twice. Posting a clip (not a made video) needs no song.

Add a step of your own in `src/flow/builtin.js`:

```js
define({
  id: 'screen', label: 'Screen', verb: 'screen', group: 'prepare', blurb: 'Keep only the good ones.',
  needs: 'file', gives: null, gate: 'auto',
  config: [{ key: 'minViews', label: 'At least this many views', type: 'number', default: 1000 }],
  check(ctx) {},                                     // may refuse before any work
  async run(ctx, codes) {                            // ctx.config is defaults plus the project's settings
    return { pass: codes.filter(ok), reject: codes.filter(bad).map((code) => ({ code, reason: 'Why not' })) };
  },
});
```

It shows up in the **Steps** page and the Flow editor's catalog with its settings form, with no
page code. Where every reel is in the flow is kept in the `runs` table; a rejected reel stays
saved but goes no further.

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

**Photos** (a project's **Assets** tab) fill the time after a reel ends, one every few seconds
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

## Settings that moved

There is no global Settings sheet any more. Search settings (min views, how many to keep, scroll
limits) are in **Find reels** on the Board ("More") and in the Flow editor. Posting accounts and
the finder's activity are under **Accounts**. **Clear the To download list** is on the Board.

To change the pacing, edit the numbers at the top of `src/search.js` and `src/download.js`; the
pause between posts is `POST_COOLDOWN_MS` in `src/studio/publish.js`.

## Where things go

- `downloads/` — the first project's reels, named `<account>_<reel id>.mp4`; every other project has `downloads/<project name>/`
- `data/studio.db` — everything the app keeps: found reels, which are picked, the songs, the videos, the accounts, what was posted where, the projects and their flows, where every reel is in its flow, the account activity (an older `state.json` is imported once)
- `data/archive.txt` (and `archive-<project>.txt`) — every reel already saved, so nothing is downloaded twice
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

Nothing touches Instagram. The tests are organised by feature, not by file, and each fails by
name when its feature breaks:

- `test/journey.test.js`: the real page in headless Chrome, against `test/mock-instagram.js`, a
  stand-in shaped after the real site. Find by two hashtags, add a song, one press takes three
  reels to finished videos (and the board follows), post them to two accounts, and Home and
  Accounts show the numbers.
- `test/studio.test.js`: a second creator in the page: new project from a template, the flow
  editor (checked as you go, saved, kept after a reload), a setting steering a step, songs
  belonging to one project.
- `test/projects.test.js`: an old database becomes the first project with everything in it;
  two projects are separate worlds.
- `test/fit.test.js`: a reel longer than the song, with the cut-to-song setting off and on.
- `test/closing.test.js`: the closing quote after the reel ends (a 10 s reel, a 24 s song).
- `test/review.test.js`: make, quote, stop at Approve; Re-edit from the original; Send, Ignore and
  Re-edit from the page; the poster's line and its round robin; Send with no account.
- `test/steps.test.js`: check, trim, approve, schedule, post; the timer sends only what is due;
  scheduled posts survive a restart.
- `test/flow.test.js`: the step factory through the real server: settings, a step inserted in
  the flow turns reels away with its reason, a manual step stops the chain, a step can refuse
  before any work, the flow survives a restart.
- `test/render.test.js`: how a song fits a reel, what is remade when something changes.
- `test/posting.test.js`: round and round, a broken post, a crash, a link that cannot be read,
  a window left open.
- `test/resilience.test.js`: a restart, Open folder, leaked file handles, writes per change,
  one serialisation per event.

Posting is tested with the composer replaced by a fake (`REEL_POSTER=fake`), so no Chrome window
opens and nothing is published. `test/helpers.js` holds the shared setup. Run one file with
`node --test test/journey.test.js`.

**One real post, by hand.** To check the composer against the live site: start the app, under
**Accounts** add a spare account, make or pick one finished video, open the **To post** tab, press **Post**, then **Post 1
video to 1 account**. The link appears under the grid; the reel can be deleted from the account
afterwards. Each post opens its own Chrome window for a minute or two.
