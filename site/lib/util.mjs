// Small helpers shared by the build. Node built-ins only.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';

/** A build failure with a message meant for a person. No stack is printed for these. */
export class BuildError extends Error {}

export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Path with forward slashes, whatever the platform. */
export const toPosix = (p) => p.split(sep).join('/');

export function read(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

export function write(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

export function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

/** Every file under `dir`, as paths relative to it with forward slashes, sorted. */
export function walk(dir) {
  const out = [];
  const visit = (d) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) visit(full);
      else out.push(toPosix(relative(dir, full)));
    }
  };
  if (existsSync(dir)) visit(dir);
  return out;
}

/**
 * The id GitHub gives a heading, so that anchors written for GitHub's rendering of a
 * document (`SPEC.md#14-security-requirements`) are the anchors of the page built from it.
 */
export function slugify(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

/** Hands out unique ids for one page: a repeated slug gets -1, -2, as on GitHub. */
export function slugger() {
  const seen = new Map();
  return (text) => {
    const base = slugify(text) || 'section';
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}-${n}`;
  };
}

/** Relative URL from one site path to another (both relative to the site root, forward slashes). */
export function relUrl(fromPath, toPath) {
  const r = posix.relative(posix.dirname(fromPath), toPath);
  return r === '' ? posix.basename(toPath) : r.startsWith('.') ? r : `./${r}`;
}

/** The prefix that leads from a page back to the site root: `./`, `../`, `../../`. */
export function rootPrefix(pagePath) {
  const depth = pagePath.split('/').length - 1;
  return depth === 0 ? './' : '../'.repeat(depth);
}

/** Width and height of a JPEG, PNG or SVG file, or undefined when it cannot be told. */
export function imageSize(file) {
  const b = readFileSync(file);
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + b.readUInt16BE(i + 2);
    }
    return undefined;
  }
  if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  const head = b.toString('utf8', 0, 2000);
  const vb = /<svg[^>]*\bviewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/.exec(head);
  if (vb) return { width: Math.round(Number(vb[1])), height: Math.round(Number(vb[2])) };
  return undefined;
}

/**
 * A file size as `415 KiB`: bytes / 1024, rounded. The README's table of bundles gives the
 * same numbers (it writes the unit as kB), so the two agree file by file.
 */
export function kB(bytes) {
  return `${Math.round(bytes / 1024)} KiB`;
}

export function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}
