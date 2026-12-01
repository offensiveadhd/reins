// What the build refuses to publish: a dead link or anchor, a resource from another host,
// anything the Content Security Policy would block, and pages missing what every page needs.
// Runs over the files in dist/, so it checks what will be served, not what was meant.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { walk } from './util.mjs';

const unescape = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/**
 * @returns { errors: string[], internal: number, anchors: number, external: string[] }
 */
export function checkSite(dist, { site, repoRoot }) {
  const errors = [];
  const files = walk(dist);
  const fileSet = new Set(files);
  const html = files.filter((f) => f.endsWith('.html'));
  const text = new Map();
  const load = (f) => {
    if (!text.has(f)) text.set(f, readFileSync(join(dist, f), 'utf8'));
    return text.get(f);
  };
  const idCache = new Map();
  const ids = (f) => {
    if (!idCache.has(f)) idCache.set(f, new Set([...load(f).matchAll(/\sid="([^"]+)"/g)].map((m) => unescape(m[1]))));
    return idCache.get(f);
  };
  const external = new Set();
  let internal = 0;
  let anchors = 0;
  const repoPrefix = new RegExp(`^${site.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(?:blob|tree|edit)/${site.branch}/([^#?]+)`);

  /** Resolve a URL found in `from` to a path inside dist, or undefined when it leaves the site. */
  const resolve = (from, url) => {
    let path = url.split('#')[0].split('?')[0];
    try {
      path = decodeURIComponent(path);
    } catch {
      /* keep as written */
    }
    let target;
    if (path.startsWith('/')) {
      if (!path.startsWith(site.base)) return undefined;
      target = path.slice(site.base.length);
    } else target = posix.normalize(posix.join(posix.dirname(from), path));
    if (target === '' || target === '.') target = 'index.html';
    if (target.startsWith('..')) return undefined;
    if (target.endsWith('/')) target += 'index.html';
    return target;
  };

  const checkUrl = (from, url, what, isResource) => {
    if (url === '') return errors.push(`${from}: empty ${what}`);
    if (/^(mailto|tel):/.test(url)) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) {
      if (!/^https?:\/\//.test(url)) return errors.push(`${from}: ${what} uses a scheme the site does not allow: ${url}`);
      if (isResource) return errors.push(`${from}: loads a resource from another host: ${url}`);
      if (url.startsWith(`${site.url}${site.base}`)) {
        const t = resolve(from, `/${url.slice(site.url.length + 1)}`);
        if (t === undefined || !fileSet.has(t)) errors.push(`${from}: ${what} names a page that is not in the build: ${url}`);
        return;
      }
      const m = repoPrefix.exec(url);
      if (m && !existsSync(join(repoRoot, decodeURIComponent(m[1])))) errors.push(`${from}: links to a file that is not in the repository: ${url}`);
      external.add(url);
      return;
    }
    const frag = url.includes('#') ? unescape(url.slice(url.indexOf('#') + 1)) : '';
    if (url.startsWith('#')) {
      if (frag === '' || !ids(from).has(frag)) errors.push(`${from}: no element with id "${frag}" on the page (${what} ${url})`);
      else anchors++;
      return;
    }
    const target = resolve(from, url);
    if (target === undefined) return errors.push(`${from}: ${what} leaves the site: ${url}`);
    if (!fileSet.has(target)) return errors.push(`${from}: dead ${what}: ${url} (no ${target} in the build)`);
    internal++;
    if (frag !== '' && target.endsWith('.html')) {
      if (!ids(target).has(frag)) errors.push(`${from}: dead anchor: ${url} (no id "${frag}" in ${target})`);
      else anchors++;
    }
  };

  for (const f of html) {
    const src = load(f);
    // every URL-bearing attribute; a resource is anything the browser fetches by itself
    for (const m of src.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)) {
      const tag = m[1].toLowerCase();
      for (const a of m[2].matchAll(/\s(href|src|poster|srcset|action|data)="([^"]*)"/gi)) {
        const name = a[1].toLowerCase();
        const value = unescape(a[2]);
        const isResource = name !== 'href' || tag === 'link';
        if (tag === 'link' && /rel="canonical"/.test(m[2])) {
          checkUrl(f, value, 'canonical URL', false);
          continue;
        }
        if (name === 'srcset') for (const part of value.split(',')) checkUrl(f, part.trim().split(/\s+/)[0], 'srcset', true);
        else checkUrl(f, value, name, isResource);
      }
      if (tag === 'meta' && /property="og:(?:image|url)"/.test(m[2])) {
        const c = /\scontent="([^"]*)"/.exec(m[2]);
        if (c) checkUrl(f, unescape(c[1]), 'Open Graph URL', false);
      }
    }
    // what the Content Security Policy would block
    if (/<[^>]+\sstyle="/i.test(src)) errors.push(`${f}: an inline style attribute (blocked by style-src 'self')`);
    if (/<style[\s>]/i.test(src)) errors.push(`${f}: an inline <style> element (blocked by style-src 'self')`);
    if (/<script(?![^>]*\ssrc=)[^>]*>/i.test(src)) errors.push(`${f}: an inline <script> (blocked by script-src 'self')`);
    if (/<[^>]+\son[a-z]+="/i.test(src)) errors.push(`${f}: an inline event handler (blocked by script-src 'self')`);
    // in an attribute the browser follows; the same words in running text (a test vector) are text
    if (/<[^>]+\s(?:href|src|action|formaction|data|poster)="\s*javascript:/i.test(src)) errors.push(`${f}: a javascript: URL`);
    if (!/<meta http-equiv="Content-Security-Policy"/.test(src)) errors.push(`${f}: no Content-Security-Policy`);
    // what every page needs
    if ((src.match(/<h1[\s>]/g) ?? []).length !== 1) errors.push(`${f}: a page has exactly one <h1>`);
    if (!/<title>[^<]+<\/title>/.test(src)) errors.push(`${f}: no <title>`);
    if (!/<meta name="description" content="[^"]+">/.test(src)) errors.push(`${f}: no meta description`);
    if (!/\sid="main"/.test(src)) errors.push(`${f}: no element with id "main" for the skip link`);
    for (const img of src.matchAll(/<img\b[^>]*>/gi)) {
      if (!/\salt="/.test(img[0])) errors.push(`${f}: an image without alt text: ${img[0].slice(0, 80)}`);
      if (!/\swidth="\d+"/.test(img[0]) || !/\sheight="\d+"/.test(img[0])) errors.push(`${f}: an image without width and height (it would shift the layout): ${img[0].slice(0, 80)}`);
    }
  }

  // no source maps, the Reins bundle included: a map's sourcesContent is the source itself
  for (const f of files) {
    if (f.endsWith('.map')) errors.push(`${f}: a source map (its sourcesContent would publish the source)`);
    else if (/\.(?:js|mjs|css)$/.test(f) && /[#@]\s*sourceMappingURL=/.test(load(f))) errors.push(`${f}: a sourceMappingURL comment`);
  }

  // style sheets and scripts written for the site: nothing from another host, every import present
  for (const f of files) {
    if (f.startsWith('assets/reins/')) continue; // the Reins bundle is published as built
    if (f.startsWith('tab/')) continue; // so is the page code for any tab: no page of this site loads it, a loader elsewhere does
    if (f.endsWith('.css')) {
      const css = load(f);
      if (/@import/.test(css)) errors.push(`${f}: @import`);
      for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
        if (/^(https?:)?\/\//.test(m[1])) errors.push(`${f}: loads a resource from another host: ${m[1]}`);
        else if (!m[1].startsWith('data:') && !fileSet.has(posix.normalize(posix.join(posix.dirname(f), m[1].split('#')[0])))) errors.push(`${f}: dead url(${m[1]})`);
        else if (m[1].startsWith('data:')) errors.push(`${f}: a data: URL (blocked by img-src 'self')`);
      }
    } else if (f.endsWith('.js')) {
      const js = load(f);
      for (const m of js.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g)) {
        if (!m[1].startsWith('.')) errors.push(`${f}: imports "${m[1]}", which is not a relative path`);
        else if (!fileSet.has(posix.normalize(posix.join(posix.dirname(f), m[1])))) errors.push(`${f}: imports a file that is not in the build: ${m[1]}`);
      }
      if (/\beval\s*\(|new Function\s*\(/.test(js)) errors.push(`${f}: eval or new Function (blocked by script-src 'self')`);
      if (/['"`]https?:\/\/(?!github\.com\/|reins\.offensiveadhd\.com|127\.0\.0\.1|localhost)/.test(js)) errors.push(`${f}: names another host in a string`);
    }
  }

  const bytes = (f) => statSync(join(dist, f)).size;
  return { errors, internal, anchors, external: [...external].sort(), files: files.length, pages: html.length, size: files.reduce((n, f) => n + bytes(f), 0) };
}
