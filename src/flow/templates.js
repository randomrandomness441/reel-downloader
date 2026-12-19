'use strict';

/* Starting points for a new project: a name, a one-line promise, and the steps in order. */

const TEMPLATES = [
  {
    id: 'review',
    name: 'Edit, review, post',
    blurb: 'Find reels, put your song and a quote on them, look at each one and send it on: it posts to your accounts, round and round.',
    flow: ['find', 'download', 'make', 'quote', 'approve', 'post'],
    gates: { post: 'auto' }, // Send is the click; posting follows by itself
    settings: { post: { oneAccount: true }, make: { cutLong: true } }, // each reel to the next account in turn; long reels cut to the song
  },
  {
    id: 'remix',
    name: 'Quick remix',
    blurb: 'Find reels by hashtag, put your song under them, post the results, with no editing or review.',
    flow: ['find', 'download', 'make', 'post'],
  },
  {
    id: 'research',
    name: 'Research only',
    blurb: 'Find reels worth studying, then pick the ones to keep.',
    flow: ['find', 'download', 'approve'],
  },
  {
    id: 'repost',
    name: 'Repost clips',
    blurb: 'Find, keep only clips that fit, trim, approve, then post on a schedule.',
    flow: ['find', 'download', 'validate', 'trim', 'approve', 'schedule', 'post'],
  },
  {
    id: 'own',
    name: 'My own clips',
    blurb: 'Start from videos you drop in a folder. Check, approve and post them.',
    flow: ['folder', 'validate', 'approve', 'post'],
  },
];

const get = (id) => TEMPLATES.find((t) => t.id === id) || null;

module.exports = { TEMPLATES, get };
