// Lists the test titles declared in conformance/*.test.ts, read from the source text.
// Titles must be plain string literals so requirements.json can refer to them.
// `node conformance/lib/test-names.mjs` prints them.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DIR = new URL('../', import.meta.url);
const TITLE = /\bit(?:\.fails|\.runIf\([^)]*\)|\.skipIf\([^)]*\))?\(\s*(['"])((?:\\.|(?!\1).)*)\1/g;

export function testFiles() {
  return readdirSync(DIR)
    .filter((f) => f.endsWith('.test.ts'))
    .sort();
}

/** `[{ file, title }]` for every `it(...)`, `it.fails(...)` and `it.runIf(...)(...)`. */
export function testTitles() {
  const out = [];
  for (const file of testFiles()) {
    const src = readFileSync(new URL(file, DIR), 'utf8');
    for (const m of src.matchAll(TITLE)) out.push({ file, title: m[2].replace(/\\(.)/g, '$1') });
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const t of testTitles()) console.log(`${t.file}\t${t.title}`);
}
