#!/usr/bin/env node
// Renders src/social-card.html to src/assets/social-card.png, 1200 x 630: the picture a
// link to the site unfolds into (og:image). The PNG is kept in the repository, so the
// site's build needs no browser; run this again after changing the HTML.
//
//   node site/tools/social-card.mjs
//
// Needs Chrome and puppeteer-core (see chrome.mjs). The text is set in the system's own
// font, so the result differs a little from one system to another.
import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch } from './chrome.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, '..', 'src', 'social-card.html');
const out = resolve(here, '..', 'src', 'assets', 'social-card.png');

const browser = await launch();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 630, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(source).href, { waitUntil: 'load' });
  await page.screenshot({ path: out, type: 'png', clip: { x: 0, y: 0, width: 1200, height: 630 } });
} finally {
  await browser.close();
}
console.log(`${join('site', 'src', 'assets', 'social-card.png')}: ${Math.round(statSync(out).size / 1000)} kB`);
