'use strict';

/**
 * A stand-in for Instagram, shaped after the real site as observed on
 * 2026-12-13, so the search and download loops can be exercised end to end
 * without an account.
 *
 *   /explore/tags/<tag>/            -> redirects to a keyword results page
 *   /explore/search/keyword/?q=#tag -> a grid of /p/<code>/ tiles that loads
 *                                      more while scrolling. Video tiles carry
 *                                      the video link; no tile shows a number.
 *   /api/v1/media/<id>/info/        -> a post's details, including its view count
 *   /p/<code>/                      -> the post page, with its data in the HTML
 *
 * Every tenth post is a photo. Shortcodes ending in 3 carry an expired video
 * link (the yt-dlp fallback has to step in); ending in 7, the details request
 * is refused (the post page has to be opened instead); ending in 5, the reel
 * was uploaded in 1080p and only its DASH manifest knows the better copy.
 */

const http = require('node:http');
const fs = require('node:fs');
const { codeToPk } = require('../src/harvest');

const PAGE = 12;
const TOTAL = 60;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const isPhoto = (reel) => reel.i % 10 === 0;

/** Deterministic stand-in data: view counts spread from 1,000 to 100,000,000. */
function reelsFor(tag) {
  const out = [];
  for (let i = 1; i <= TOTAL; i++) {
    // Every seventh post is the same reel under every hashtag.
    const code = i % 7 === 0 ? `shared${i}` : `${tag}${i}`;
    out.push({
      i,
      code,
      pk: codeToPk(code),
      views: Math.round(10 ** (3 + ((i * 7919) % 1000) / 200)),
      username: `fan_${i}`,
      caption: `edit ${i} #${tag}`,
    });
  }
  return out;
}

function startMock({ sample, best, sound }) {
  const registry = new Map();
  const tags = new Map();
  const reels = (tag) => {
    if (!tags.has(tag)) {
      tags.set(tag, reelsFor(tag));
      for (const reel of tags.get(tag)) registry.set(reel.code, reel);
    }
    return tags.get(tag);
  };

  const videoLink = (reel, base) => `${base}/${reel.code.endsWith('3') ? 'expired' : 'cdn'}/${reel.code}.mp4`;

  // Shortcodes ending in 5 were uploaded in 1080p: their best copy is in the DASH manifest,
  // with the sound as a file of its own. Ending in 9, the manifest holds nothing better.
  const dashManifest = (reel, base) => {
    const copy = (id, w, h, kbps, label) =>
      `<Representation id="${reel.pk}${id}" bandwidth="${kbps * 1000}" codecs="vp09.00.40.08.00.01.01.01.00" mimeType="video/mp4" width="${w}" height="${h}" FBQualityLabel="${label}"><BaseURL>${base}/dash/${reel.code}/${w}.mp4?_nc_cat=1&amp;oe=1</BaseURL><SegmentBase indexRange="0-900"/></Representation>`;
    const sound = `<Representation id="${reel.pk}a" bandwidth="64000" codecs="mp4a.40.5" mimeType="audio/mp4" audioSamplingRate="44100"><BaseURL>${base}/dash/${reel.code}/audio.mp4</BaseURL></Representation>`;
    const copies = reel.code.endsWith('5') ? `${copy('v', 720, 1280, 1400, '720p')}${copy('h', 1080, 1920, 2800, '1080p')}` : copy('v', 720, 1280, 1400, '720p');
    return reel.code.endsWith('5') || reel.code.endsWith('9')
      ? `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-ondemand:2011" type="static"><Period><AdaptationSet contentType="video">${copies}</AdaptationSet><AdaptationSet contentType="audio">${sound}</AdaptationSet></Period></MPD>`
      : null;
  };

  /** Shaped like the real details response. */
  const infoItem = (reel, base) => ({
    pk: reel.pk,
    code: reel.code,
    media_type: 2,
    product_type: 'clips',
    play_count: reel.views,
    like_count: Math.round(reel.views / 20),
    comment_count: 11,
    video_duration: 12.5,
    taken_at: 1700000000,
    video_versions: [{ url: videoLink(reel, base), width: 720, height: 1280 }, { url: videoLink(reel, base), width: 720, height: 1280 }, { url: videoLink(reel, base), width: 720, height: 1280 }],
    video_dash_manifest: dashManifest(reel, base),
    image_versions2: { candidates: [{ url: `${base}/thumb/${reel.code}.jpg`, width: 320, height: 400 }] },
    caption: { text: reel.caption },
    user: { username: reel.username, pk: String(reel.i + 1000) },
  });

  const html = (res, body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  };
  const json = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  const notFound = (res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  };

  const tile = (reel, base) =>
    isPhoto(reel)
      ? `<a href="/p/${reel.code}/" role="link"><div><img src="/thumb/${reel.code}.jpg" alt=""></div></a>`
      : `<a href="/p/${reel.code}/" role="link"><div><div><video loop playsinline preload="none" src="${videoLink(reel, base)}" poster="${base}/thumb/${reel.code}.jpg"></video></div></div></a>`;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const base = `http://${req.headers.host}`;
    let m;

    // A hashtag is a keyword search on the real site.
    if ((m = url.pathname.match(/^\/explore\/tags\/([^/]+)\/$/))) {
      res.writeHead(302, { Location: `/explore/search/keyword/?q=${encodeURIComponent(`#${m[1]}`)}` });
      return res.end();
    }

    if ((m = url.pathname.match(/^\/explore\/search\/keyword\/$/)) && url.searchParams.get('q')) {
      const tag = url.searchParams.get('q').replace(/^#/, '');
      const list = reels(tag);
      return html(
        res,
        `<!doctype html><html><head><meta charset="utf-8"><title>#${tag} • Instagram</title><style>
          body{margin:0;font-family:sans-serif;background:#111}#grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;padding:8px}
          #grid a{display:block;aspect-ratio:4/5;background:#234;overflow:hidden}#grid video,#grid img{width:100%;height:100%;display:block}
        </style></head><body><div id="grid">${list.slice(0, PAGE).map((reel) => tile(reel, base)).join('')}</div>
        <script>
          const DATA=${JSON.stringify(list.slice(PAGE).map((reel) => ({ photo: isPhoto(reel), code: reel.code, src: videoLink(reel, base), expired: reel.code.endsWith('3') })))};
          let shown=0;
          addEventListener('scroll', () => {
            if (shown >= DATA.length) return;
            const grid=document.getElementById('grid');
            for (const d of DATA.slice(shown, shown + ${PAGE})) {
              const a=document.createElement('a');
              a.href='/p/'+d.code+'/';
              a.innerHTML=d.photo
                ? '<div><img src="/thumb/'+d.code+'.jpg" alt=""></div>'
                : '<div><div><video loop playsinline preload="none" src="'+d.src+'" poster="/thumb/'+d.code+'.jpg"></video></div></div>';
              grid.append(a);
            }
            shown=Math.min(shown + ${PAGE}, DATA.length);
          });
        </script></body></html>`,
      );
    }

    // The details request the app makes from inside the page.
    if ((m = url.pathname.match(/^\/api\/v1\/media\/([^/]+)\/info\/$/))) {
      const reel = [...registry.values()].find((r) => r.pk === m[1]);
      if (!reel || isPhoto(reel) || reel.code.endsWith('7')) return json(res, 404, { status: 'fail', message: 'media not found' });
      return json(res, 200, { items: [infoItem(reel, base)], num_results: 1 });
    }

    if ((m = url.pathname.match(/^\/p\/([^/]+)\/$/))) {
      const reelsSoFar = [...registry.values()];
      const reel = reelsSoFar.find((r) => r.code === m[1]);
      if (!reel) return notFound(res);
      // Like the real post page, the post's data is in the HTML. Only needed here when the request was refused.
      const embedded = reel.code.endsWith('7')
        ? `<script type="application/json" data-sjs>${JSON.stringify({
            require: [
              [
                'RelayPrefetchedStreamCache',
                'next',
                [],
                [
                  'PolarisPostRootQuery',
                  {
                    __bbox: {
                      result: {
                        data: {
                          xdt_shortcode_media: {
                            __typename: 'XDTGraphVideo',
                            shortcode: reel.code,
                            is_video: true,
                            view_count: reel.views,
                            video_versions: infoItem(reel, base).video_versions,
                            display_url: `${base}/thumb/${reel.code}.jpg`,
                            edge_media_to_caption: { edges: [{ node: { text: reel.caption } }] },
                            owner: { username: reel.username },
                          },
                        },
                      },
                    },
                  },
                ],
              ],
            ],
          })}</script>`
        : '';
      return html(
        res,
        `<!doctype html><html><head><meta charset="utf-8"><meta property="og:image" content="${base}/thumb/${reel.code}.jpg"></head><body>
          <h1>${reel.username} on Instagram: ${reel.caption}</h1>
          <a class="author" href="/${reel.username}/"><img alt="${reel.username}'s profile picture" src="/thumb/${reel.code}.jpg"></a>
          <video src="${base}/cdn/${reel.code}.mp4" controls preload="metadata" width="270"></video>
          ${embedded}
        </body></html>`,
      );
    }

    if (url.pathname.startsWith('/thumb/')) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': PNG.length });
      return res.end(PNG);
    }

    // The two files of a reel's best copy: the picture (VP9, as on the real site) and the sound.
    if ((m = url.pathname.match(/^\/dash\/([^/]+)\/(1080|720)\.mp4$/)) && [...registry.values()].some((r) => r.code === m[1])) {
      const { size } = fs.statSync(best);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': size });
      return fs.createReadStream(best).pipe(res);
    }
    if ((m = url.pathname.match(/^\/dash\/([^/]+)\/audio\.mp4$/)) && [...registry.values()].some((r) => r.code === m[1])) {
      const { size } = fs.statSync(sound);
      res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': size });
      return fs.createReadStream(sound).pipe(res);
    }

    if (url.pathname.startsWith('/expired/')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('link expired');
    }

    if ((m = url.pathname.match(/^\/cdn\/([^/]+)\.mp4$/))) {
      if (![...registry.values()].some((r) => r.code === m[1])) return notFound(res);
      const { size } = fs.statSync(sample);
      const headers = { 'Content-Type': 'video/mp4', 'Content-Length': size, 'Accept-Ranges': 'bytes' };
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (range) {
        const start = range[1] ? Number(range[1]) : 0;
        const end = range[2] ? Number(range[2]) : size - 1;
        res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
        return fs.createReadStream(sample, { start, end }).pipe(res);
      }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(sample).pipe(res);
    }

    notFound(res);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        reelsFor,
        isPhoto,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

module.exports = { startMock, reelsFor, isPhoto, PAGE, TOTAL };
