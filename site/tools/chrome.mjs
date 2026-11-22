// Finds puppeteer-core and Chrome for the two tools that need a browser (verify.mjs and
// social-card.mjs). Neither is a dependency of the site: the build itself needs no browser.
//
// puppeteer-core is looked for where docs/media/film/record.mjs finds it: in the global
// install of the HyperFrames CLI (npm i -g hyperframes), or in the folder PUPPETEER_CORE_DIR
// names. Chrome comes from CHROME_PATH, or from its usual place on this system.
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const CHROME = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export function loadPuppeteer() {
  const dirs = [];
  if (process.env.PUPPETEER_CORE_DIR) dirs.push(process.env.PUPPETEER_CORE_DIR);
  try {
    dirs.push(join(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'hyperframes'));
  } catch {
    /* no global npm root */
  }
  for (const dir of dirs) {
    try {
      return createRequire(join(dir, 'package.json'))('puppeteer-core');
    } catch {
      /* try the next place */
    }
  }
  throw new Error('puppeteer-core was not found. Install the HyperFrames CLI (npm i -g hyperframes), or set PUPPETEER_CORE_DIR to a folder whose node_modules has puppeteer-core.');
}

export function chromePath() {
  const found = CHROME.find((p) => p && existsSync(p));
  if (!found) throw new Error('Chrome was not found. Set CHROME_PATH to its executable.');
  return found;
}

export async function launch(options = {}) {
  const puppeteer = loadPuppeteer();
  return puppeteer.launch({ executablePath: chromePath(), headless: true, args: ['--hide-scrollbars', '--force-color-profile=srgb'], ...options });
}
