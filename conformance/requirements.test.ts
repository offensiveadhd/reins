// Meta-test: conformance/requirements.json covers the spec and points at real tests.
//
// - every sentence of docs/SPEC.md with MUST, MUST NOT or SHALL is quoted by a requirement
//   (`quotes` holds exact substrings of the sentence);
// - every numbered rule of section 14 has a requirement S14-N with a test named "S14.N ...";
// - every test a requirement names exists, and requirement ids and test titles are unique.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normativeSentences, section14Rules } from './lib/spec-text.mjs';
import { testTitles } from './lib/test-names.mjs';

interface Requirement {
  id: string;
  section: string;
  text: string;
  quotes?: string[];
  tests: string[];
}

const requirements: Requirement[] = JSON.parse(readFileSync(new URL('./requirements.json', import.meta.url), 'utf8'));
const titles = testTitles() as Array<{ file: string; title: string }>;
const titleSet = new Set(titles.map((t) => t.title));

describe('requirements traceability', () => {
  it('META-1 every MUST, MUST NOT and SHALL sentence of SPEC.md has a requirement entry', () => {
    const missing = normativeSentences().filter(({ sentence }) => !requirements.some((r) => (r.quotes ?? []).some((q) => sentence.includes(q))));
    expect(missing.map((m) => `[${m.section}] ${m.sentence}`)).toEqual([]);
  });

  it('META-2 every quote in requirements.json still occurs in a normative sentence of SPEC.md', () => {
    const sentences = normativeSentences().map((s) => s.sentence);
    const stale = requirements.flatMap((r) => (r.quotes ?? []).filter((q) => !sentences.some((s) => s.includes(q))).map((q) => `${r.id}: ${q}`));
    expect(stale).toEqual([]);
  });

  it('META-3 every section 14 rule has an entry S14-N and a test whose name starts with S14.N', () => {
    const rules = section14Rules();
    expect(rules.length).toBeGreaterThan(0);
    for (const { n } of rules) {
      const r = requirements.find((x) => x.id === `S14-${n}`);
      expect(r, `S14-${n}`).toBeDefined();
      expect(r!.tests.some((t) => t.startsWith(`S14.${n} `)), `S14-${n}`).toBe(true);
      expect(titles.some((t) => t.title.startsWith(`S14.${n} `)), `test S14.${n}`).toBe(true);
    }
  });

  it('META-4 every test named in requirements.json exists', () => {
    const unknown = requirements.flatMap((r) => r.tests.filter((t) => !titleSet.has(t)).map((t) => `${r.id}: ${t}`));
    expect(unknown).toEqual([]);
    for (const r of requirements) expect(r.tests.length, r.id).toBeGreaterThan(0);
  });

  it('META-5 requirement ids and test titles are unique, and entries have the documented shape', () => {
    const ids = requirements.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(titleSet.size).toBe(titles.length);
    for (const r of requirements) {
      expect(r.id, r.id).toMatch(/^[A-Z][A-Z0-9]*-\d+$/);
      expect(typeof r.section).toBe('string');
      expect(r.text.length, r.id).toBeGreaterThan(0);
    }
  });
});
