#!/usr/bin/env node
// Publishes site/dist to the repository GitHub Pages serves the site from: the built files
// at the root of a public repository's branch. This is the way to publish while the Reins
// repository is private (GitHub Pages serves a private repository only on a paid plan).
//
//   node site/tools/publish.mjs [--repo offensiveadhd/reins-site] [--branch main] [--dry-run]
//
// Build first (npm run build). The script fetches the target into a temporary folder,
// replaces what is there with dist/, commits and pushes. Nothing in this repository
// changes. --dry-run stops before the push and says what would change.
// Node built-ins and git only.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const site = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(site, 'dist');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const fail = (message) => {
  console.error(`publish: ${message}`);
  process.exit(1);
};

const repo = arg('repo', 'offensiveadhd/reins-site');
const branch = arg('branch', 'main');
const dry = process.argv.includes('--dry-run');
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) fail(`--repo takes owner/name, not "${repo}"`);
if (!/^[A-Za-z0-9_.][A-Za-z0-9_./-]*$/.test(branch)) fail(`--branch takes a branch name, not "${branch}"`);

// Pages serves a branch through Jekyll unless .nojekyll is there, and takes the custom
// domain from CNAME: a build without them would publish a broken site.
for (const need of ['index.html', 'CNAME', '.nojekyll']) {
  if (!existsSync(join(dist, need))) fail(`site/dist/${need} is missing: run "npm run build" in site/ first`);
}

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const commit = git(site, 'rev-parse', '--short', 'HEAD');
const uncommitted = git(site, 'status', '--porcelain') !== '';
const from = uncommitted ? `${commit} with uncommitted changes` : commit;

const work = mkdtempSync(join(tmpdir(), 'reins-site-'));
try {
  const url = `https://github.com/${repo}.git`;
  git(work, 'init', '--quiet', `--initial-branch=${branch}`);
  git(work, 'remote', 'add', 'origin', url);
  // An empty repository has no branch to fetch: the first publish starts its history.
  let had = true;
  try {
    git(work, 'fetch', '--quiet', '--depth', '1', 'origin', branch);
    git(work, 'reset', '--quiet', '--soft', 'FETCH_HEAD');
  } catch {
    had = false;
    git(work, 'ls-remote', url); // fails, with git's own message, when the repository cannot be reached
  }

  cpSync(dist, work, { recursive: true });
  writeFileSync(
    join(work, 'README.md'),
    [
      '# reins-site',
      '',
      'The built website of Reins, served by GitHub Pages at <https://reins.offensiveadhd.com/>.',
      '',
      'Do not edit these files. They are written by `site/tools/publish.mjs` in the Reins',
      'repository and replaced as a whole on every publish.',
      '',
    ].join('\n'),
  );

  // HEAD is the old site (the soft reset checks nothing out) and the folder holds only the
  // new one, so adding everything records new, changed and removed files alike.
  git(work, 'add', '--all');
  const changes = git(work, 'status', '--porcelain');
  const files = readdirSync(work, { recursive: true }).filter((f) => !String(f).startsWith('.git')).length;
  if (changes === '') {
    console.log(`publish: ${repo} already holds this build (${files} entries). Nothing to push.`);
  } else {
    const count = changes.split('\n').length;
    if (dry) {
      console.log(`publish: dry run. ${count} path(s) would change in ${repo}@${branch}:`);
      console.log(changes.split('\n').slice(0, 40).join('\n'));
      if (count > 40) console.log(`... and ${count - 40} more`);
    } else {
      git(work, 'commit', '--quiet', '-m', `site: built from ${from}`);
      git(work, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
      console.log(`publish: pushed ${count} changed path(s) to ${repo}@${branch}${had ? '' : ' (first publish)'}, built from ${from}.`);
      console.log('publish: GitHub Pages takes a minute or two to serve the new build.');
    }
  }
} catch (error) {
  const detail = error && error.stderr ? String(error.stderr).trim() : String(error && error.message ? error.message : error);
  fail(detail);
} finally {
  rmSync(work, { recursive: true, force: true });
}
