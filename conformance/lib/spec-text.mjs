// Reads docs/SPEC.md and extracts what the requirements meta-test checks:
// the normative sentences (MUST, MUST NOT, SHALL) and the numbered rules of section 14.
// Plain JavaScript with no dependencies, so `node conformance/lib/spec-text.mjs` prints the list.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SPEC_PATH = fileURLToPath(new URL('../../docs/SPEC.md', import.meta.url));

/** Sentences about the conformance language itself, not requirements on an implementation. */
export const META_SENTENCES = ['The words MUST, SHOULD and MAY are normative.', 'The numbered rules an implementation MUST meet.'];

const NORMATIVE = /\b(MUST|SHALL)\b/;

function normalise(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * The spec as blocks: `{ section, text }` per paragraph, list item or table row, with code
 * fences dropped and line breaks inside a block joined. `section` is the number of the
 * enclosing `## N.` heading.
 */
export function specBlocks(source = readFileSync(SPEC_PATH, 'utf8')) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let section = '0';
  let fence = false;
  let cur = null;
  const flush = () => {
    if (cur && normalise(cur.text)) blocks.push({ section: cur.section, text: normalise(cur.text), kind: cur.kind });
    cur = null;
  };
  for (const line of lines) {
    if (line.startsWith('```')) {
      flush();
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const h = /^##\s+(\d+)\./.exec(line);
    if (h) {
      flush();
      section = h[1];
      continue;
    }
    if (/^#/.test(line)) {
      flush();
      continue;
    }
    if (line.trim() === '') {
      flush();
      continue;
    }
    const item = /^(\s*)(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    if (item && item[1].length <= 2) {
      flush();
      cur = { section, text: item[2], kind: /^\s*\d+\./.test(line) ? 'numbered' : 'bullet' };
      continue;
    }
    if (line.startsWith('|')) {
      flush();
      blocks.push({ section, text: normalise(line), kind: 'row' });
      continue;
    }
    if (!cur) cur = { section, text: '', kind: 'para' };
    cur.text += ` ${line.trim()}`;
  }
  flush();
  return blocks;
}

/** Split a block into sentences. Abbreviations in this spec ("e.g.") do not occur before a capital. */
export function sentences(text) {
  return text
    .split(/(?<=[.:;!?])\s+(?=[A-Z`*"(])/)
    .map(normalise)
    .filter(Boolean);
}

/**
 * Every normative sentence: `{ section, sentence }`. A sentence that ends in "MUST:" makes
 * each bullet right after it a normative sentence too (section 3's list).
 */
export function normativeSentences(source) {
  const out = [];
  const blocks = specBlocks(source);
  let listOwner = false;
  for (const b of blocks) {
    if (b.kind === 'bullet' && listOwner) {
      out.push({ section: b.section, sentence: b.text });
      continue;
    }
    listOwner = false;
    for (const s of sentences(b.text)) {
      if (!NORMATIVE.test(s)) continue;
      if (META_SENTENCES.includes(s)) continue;
      out.push({ section: b.section, sentence: s });
      if (/\bMUST:$/.test(s)) listOwner = true;
    }
  }
  return out;
}

/** The numbered rules of section 14, in order: `[{ n, text }]`. */
export function section14Rules(source) {
  return specBlocks(source)
    .filter((b) => b.section === '14' && b.kind === 'numbered')
    .map((b, i) => ({ n: i + 1, text: b.text }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const s of normativeSentences()) console.log(`[${s.section}] ${s.sentence}`);
  console.log('---');
  for (const r of section14Rules()) console.log(`S14.${r.n} ${r.text}`);
}
