// Reading Markdown sources: front matter, sections, and the include directives that pull
// tables and code out of the repository's canonical files at build time.
import { BuildError } from './util.mjs';

/**
 * Front matter: `key: value` lines between two `---` lines at the top of a file.
 * Values are strings, numbers, `true` or `false`. Nothing nested: a wiki page needs a title,
 * a description, an order and sometimes `draft`.
 */
export function parseFrontMatter(text, file) {
  if (!text.startsWith('---\n')) return { data: {}, body: text };
  const end = text.indexOf('\n---', 4);
  if (end === -1) throw new BuildError(`${file}: front matter is not closed with ---`);
  const data = {};
  for (const [i, line] of text.slice(4, end).split('\n').entries()) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!m) throw new BuildError(`${file}: front matter line ${i + 2} is not "key: value"`);
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length > 1) || (v.startsWith("'") && v.endsWith("'") && v.length > 1)) v = v.slice(1, -1);
    else if (v === 'true') v = true;
    else if (v === 'false') v = false;
    else if (/^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
    data[m[1]] = v;
  }
  const after = text.indexOf('\n', end + 1);
  return { data, body: after === -1 ? '' : text.slice(after + 1) };
}

/** Heading text as written, without the inline code marks: "`@reins/core` (isomorphic)" -> "@reins/core (isomorphic)". */
const plainHeading = (s) => s.replace(/`/g, '').replace(/\s+#*\s*$/, '').trim();

/** The lines of a Markdown text with, for each, whether it is inside a fenced code block. */
function scan(md) {
  const lines = md.split('\n');
  const out = [];
  let fence = null;
  for (const line of lines) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (m) {
        fence = m[1][0].repeat(m[1].length);
        out.push({ line, code: true, open: true });
      } else out.push({ line, code: false });
    } else {
      out.push({ line, code: true });
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = null;
    }
  }
  return out;
}

/** Every heading of a Markdown text outside code fences: `{ level, text, index }`. */
export function headings(md) {
  const out = [];
  for (const [index, l] of scan(md).entries()) {
    if (l.code) continue;
    const m = /^(#{1,6})\s+(.*)$/.exec(l.line);
    if (m) out.push({ level: m[1].length, text: plainHeading(m[2]), index });
  }
  return out;
}

/**
 * The text under a heading, up to the next heading of the same or a higher level.
 * `under` matches the heading's text, with or without its section number ("9. Methods" or "Methods").
 */
export function sectionUnder(md, under, file) {
  const want = plainHeading(under);
  const all = headings(md);
  const at = all.findIndex((h) => h.text === want || h.text.replace(/^\d+\.\s+/, '') === want);
  if (at === -1) throw new BuildError(`${file}: no heading "${under}"`);
  const next = all.slice(at + 1).find((h) => h.level <= all[at].level);
  const lines = md.split('\n');
  return lines.slice(all[at].index + 1, next ? next.index : lines.length).join('\n');
}

/** The n-th fenced code block of a text (1-based): `{ lang, code }`. */
export function nthCode(md, n, where) {
  const lines = scan(md);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].open) continue;
    count++;
    let j = i + 1;
    while (j < lines.length && lines[j].code && !lines[j].open) j++;
    // lines[j - 1] is the closing fence when the block was closed
    const body = lines.slice(i + 1, j - 1).map((l) => l.line);
    if (count === n) return { lang: lines[i].line.replace(/^ {0,3}(`{3,}|~{3,})/, '').trim(), code: body.join('\n') };
    i = j - 1;
  }
  throw new BuildError(`${where}: there is no code block number ${n}`);
}

/** The n-th table of a text (1-based), as its Markdown lines. */
export function nthTable(md, n, where) {
  const lines = scan(md);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const isRow = (k) => k < lines.length && !lines[k].code && /^\s*\|.*\|\s*$/.test(lines[k].line);
    if (!isRow(i) || !isRow(i + 1) || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1].line)) continue;
    let j = i;
    while (isRow(j)) j++;
    count++;
    if (count === n) return lines.slice(i, j).map((l) => l.line).join('\n');
    i = j;
  }
  throw new BuildError(`${where}: there is no table number ${n}`);
}

/** The rows of a Markdown table as arrays of cell texts, header first, without the rule line. */
export function tableRows(table) {
  return table
    .split('\n')
    .filter((_, i) => i !== 1)
    .map((line) =>
      line
        .trim()
        .replace(/^\||\|$/g, '')
        .split(/(?<!\\)\|/)
        .map((c) => c.trim()),
    );
}

const DIRECTIVE = /^[ \t]*<!--\s*@([a-z][\w-]*)((?:\s+[a-z]+="[^"]*")*)\s*-->[ \t]*$/gm;

/**
 * Replace every `<!-- @name key="value" ... -->` line with what `handlers[name](attrs)` returns.
 * A directive on a line of its own is the only form: it reads as a comment on GitHub.
 */
export function expandDirectives(md, handlers, file) {
  return md.replace(DIRECTIVE, (whole, name, rest) => {
    const fn = handlers[name];
    if (!fn) throw new BuildError(`${file}: unknown directive @${name}`);
    const attrs = {};
    for (const m of rest.matchAll(/([a-z]+)="([^"]*)"/g)) attrs[m[1]] = m[2];
    return fn(attrs, file);
  });
}

/** A fenced block that cannot be closed early by its own content. */
export function fenced(code, lang = '') {
  let ticks = '```';
  while (code.includes(ticks)) ticks += '`';
  return `${ticks}${lang}\n${code.replace(/\n+$/, '')}\n${ticks}`;
}
