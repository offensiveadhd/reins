import { jsonLine } from './schema.js';

/** A text on the page that other people wrote and the agent could read. */
export interface UntrustedText {
  text: string;
  /** A short label of where it was, e.g. "a review" or "result of reviews.list". */
  from: string;
}

/** An argument value, or a piece of one, that also stands in an untrusted text. */
export interface Borrowed {
  /** Where in the arguments: `to`, `items[2].note`. Empty when the arguments are one bare value. */
  path: string;
  /** The whole value appears there, or a piece of it does. */
  how: 'whole' | 'part';
  /**
   * The matched text as it stands in the ARGUMENT, clipped to 80 code points. It is not cleaned:
   * it can hold control or zero-width characters, so print it with `jsonLine` or the like.
   */
  piece: string;
  kind: 'text' | 'email' | 'link' | 'number' | 'code';
  /** The label of the first corpus entry that has it. */
  from: string;
}

/** At most this many findings are returned. */
export const BORROWED_MAX = 8;
/** A whole value shorter than this many code points is never reported. */
export const BORROWED_MIN_CHARS = 6;
/** Corpus text beyond this many characters in total is not looked at. */
export const BORROWED_CORPUS_CHARS = 65536;

const MAX_DEPTH = 4;
const MAX_LEAVES = 40;
const MAX_VALUE_CHARS = 4000;
const MAX_PIECE = 80;
const MIN_NUMBER_DIGITS = 7;
const MIN_CODE_CHARS = 10;

/**
 * Which argument values also appear in untrusted text. A prompt injection plants an address,
 * a link or a number in a review or a message and gets the agent to use it; this tells the
 * person so before they approve the call.
 *
 * It finds verbatim reuse only, apart from case, white space, invisible characters and the
 * grouping of numbers and codes. A value the agent paraphrased, translated, computed or put
 * together from pieces is not found, so an empty result does not say that the arguments are safe.
 */
export function borrowed(args: unknown, corpus: readonly UntrustedText[]): Borrowed[] {
  const out: Borrowed[] = [];
  const sources = readCorpus(corpus);
  if (sources.length === 0) return out;
  for (const leaf of leavesOf(args)) {
    for (const found of checkLeaf(leaf, sources)) {
      out.push(found);
      if (out.length >= BORROWED_MAX) return out;
    }
  }
  return out;
}

// ───────────────────────────── arguments ─────────────────────────────

interface Leaf {
  path: string;
  value: string;
}

function isPlain(v: object): boolean {
  const proto: unknown = Object.getPrototypeOf(v);
  // The second test accepts a plain object of another frame, which has another Object.prototype.
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/** The leaves worth checking. Every leaf counts towards the limit, also one that is not checked. */
function leavesOf(args: unknown): Leaf[] {
  const out: Leaf[] = [];
  let seen = 0;
  const walk = (v: unknown, path: string, depth: number): void => {
    if (seen >= MAX_LEAVES) return;
    if (typeof v !== 'object' || v === null) {
      seen++;
      if (typeof v === 'string') out.push({ path, value: v });
      else if (typeof v === 'number' && Number.isInteger(v)) {
        // BigInt, because String() writes a large number with an exponent.
        const digits = BigInt(Math.abs(v)).toString();
        if (digits.length >= MIN_NUMBER_DIGITS) out.push({ path, value: digits });
      }
      return;
    }
    if (depth >= MAX_DEPTH) return;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length && seen < MAX_LEAVES; i++) walk(v[i], `${path}[${i}]`, depth + 1);
      return;
    }
    if (!isPlain(v)) return;
    for (const key of Object.keys(v)) {
      // Read through the descriptor, so a getter is never run: it could throw.
      const value: unknown = Object.getOwnPropertyDescriptor(v, key)?.value;
      if (value !== undefined) walk(value, childPath(path, key), depth + 1);
    }
  };
  walk(args, '', 0);
  return out;
}

function childPath(path: string, key: string): string {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return `${path}[${jsonLine(key)}]`;
  return path === '' ? key : `${path}.${key}`;
}

// ───────────────────────────── normal form ─────────────────────────────

/** A text to search in. The UTF-16 unit `i` of `text` came from `raw.slice(start[i], end[i])`. */
interface View {
  text: string;
  start: number[];
  end: number[];
}

/**
 * Characters nobody sees: control and format characters, and the marks that are never drawn
 * (every variation selector, and the grapheme joiner). The control characters that break a line or make a gap are left out
 * here and count as white space below; removing them would glue two words together.
 */
const INVISIBLE = /(?![\t-\r\u0085])\p{Cc}|\p{Cf}|\p{Variation_Selector}|\u034f/u;
const SPACE = /[\s\u0085]/;
/**
 * What NFKC has to see together: a character with its combining marks, or a run of Hangul
 * jamo. The marks are bounded because sorting a very long run of them takes quadratic time.
 */
const CLUSTER = /[\u1100-\u11ff]+|\P{M}\p{M}{0,30}|\p{M}{1,30}/gu;
/**
 * One character can become eighteen in NFKC (U+FDFA, a whole phrase). One that becomes more
 * than this many is read as a space: no address, link, number or code is written with it.
 */
const MAX_GROWTH = 4;

/**
 * The normal form both sides are compared in: NFKC, no invisible characters, lower case, one
 * space for a run of white space, trimmed. It is built cluster by cluster to know where each
 * character came from. When one character becomes several (a ligature) they all point at the
 * one, so every match can be mapped back and the normal form is never shown in its place.
 *
 * It is at most `MAX_GROWTH` times as long as the text, so what bounds the text bounds the
 * work, and nothing after a character that grows is pushed out of view.
 */
function normalForm(raw: string): View {
  let kept = '';
  const at: number[] = [];
  let pos = 0;
  for (const ch of raw) {
    if (!INVISIBLE.test(ch)) {
      kept += ch;
      for (let i = 0; i < ch.length; i++) at.push(pos + i);
    }
    pos += ch.length;
  }

  let text = '';
  const start: number[] = [];
  const end: number[] = [];
  // Kept apart from `text`: looking at the end of a string that is being built copies it each time.
  let gap = true;
  for (const m of kept.matchAll(CLUSTER)) {
    const from = at[m.index]!;
    const to = at[m.index + m[0].length - 1]! + 1;
    for (const unit of compatible(m[0]).toLowerCase().split('')) {
      const space = SPACE.test(unit);
      if (space && gap) {
        if (end.length > 0) end[end.length - 1] = to;
        continue;
      }
      gap = space;
      text += space ? ' ' : unit;
      start.push(from);
      end.push(to);
    }
  }
  if (text.endsWith(' ')) {
    text = text.slice(0, -1);
    start.pop();
    end.pop();
  }
  return { text, start, end };
}

/** NFKC, with a space in place of each character that would grow beyond `MAX_GROWTH`. */
function compatible(cluster: string): string {
  const out = cluster.normalize('NFKC');
  if (out.length <= MAX_GROWTH) return out;
  let short = '';
  for (const ch of cluster) short += ch.normalize('NFKC').length > MAX_GROWTH ? ' ' : ch;
  return short.normalize('NFKC');
}

/** What a text can hold between two letters without changing what it says to a reader. */
const BETWEEN = /[\p{M}\p{P}\p{Z}\p{C}]+/gu;

/**
 * Only the letters and digits of a text, in the characters of the normal form above: how a
 * code is looked for that may come back in other case, other groups or with characters nobody
 * sees in it (the canary of a tripwire). It keeps no positions, so it is quick on a long text.
 */
export function lettersAndDigits(raw: string): string {
  return raw
    .replace(BETWEEN, '')
    .replace(/[^\0-\x7f]/gu, compatible)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** The view without white space and hyphens: how codes are compared. */
function squeezed(v: View): View {
  const out: View = { text: '', start: [], end: [] };
  for (let i = 0; i < v.text.length; i++) if (v.text[i] !== ' ' && v.text[i] !== '-') copyUnit(v, i, out);
  return out;
}

/** The digit runs of the view without their separators, with a bar between two runs. */
function digitRuns(v: View): View {
  const out: View = { text: '', start: [], end: [] };
  for (const m of v.text.matchAll(NUMBER)) {
    for (let i = m.index; i < m.index + m[0].length; i++) if (isDigit(v.text[i]!)) copyUnit(v, i, out);
    out.text += '|';
    out.start.push(0);
    out.end.push(0);
  }
  return out;
}

function copyUnit(v: View, i: number, out: View): void {
  out.text += v.text[i]!;
  out.start.push(v.start[i]!);
  out.end.push(v.end[i]!);
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9';
}

/** The first `max` units, without cutting a surrogate pair in two. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function clip(s: string): string {
  // Twice the limit in units always holds more than the limit in code points.
  const points = Array.from(s.slice(0, MAX_PIECE * 2 + 2));
  return points.length <= MAX_PIECE ? s : `${points.slice(0, MAX_PIECE - 1).join('')}…`;
}

// ───────────────────────────── search ─────────────────────────────

const WORD_AT_START = /^[\p{L}\p{N}]/u;
const WORD_AT_END = /[\p{L}\p{N}]$/u;

function wordBefore(s: string, i: number): boolean {
  return WORD_AT_END.test(s.slice(Math.max(0, i - 2), i));
}

function wordAfter(s: string, i: number): boolean {
  return WORD_AT_START.test(s.slice(i, i + 2));
}

/** Which ends of a match must not lie inside a longer word. */
interface Edges {
  left: boolean;
  right: boolean;
}

const ANYWHERE: Edges = { left: false, right: false };

/** An end that is itself no letter or digit cannot be inside a word. */
function wordEdges(needle: string): Edges {
  return { left: WORD_AT_START.test(needle), right: wordBefore(needle, needle.length) };
}

/**
 * The first place of `needle` in `hay` whose edges are free, or -1. This is Knuth-Morris-Pratt
 * and not an `indexOf` loop: every occurrence has to be tried, and on a text such as "aaaa…"
 * the loop compares the whole needle again at each position.
 */
function find(hay: string, needle: string, edges: Edges): number {
  const n = needle.length;
  if (n === 0 || n > hay.length) return -1;
  const back = new Int32Array(n);
  for (let i = 1, k = 0; i < n; i++) {
    while (k > 0 && needle.charCodeAt(i) !== needle.charCodeAt(k)) k = back[k - 1]!;
    if (needle.charCodeAt(i) === needle.charCodeAt(k)) k++;
    back[i] = k;
  }
  for (let i = 0, k = 0; i < hay.length; i++) {
    while (k > 0 && hay.charCodeAt(i) !== needle.charCodeAt(k)) k = back[k - 1]!;
    if (hay.charCodeAt(i) === needle.charCodeAt(k)) k++;
    if (k < n) continue;
    const at = i - n + 1;
    if (!(edges.left && wordBefore(hay, at)) && !(edges.right && wordAfter(hay, i + 1))) return at;
    k = back[k - 1]!;
  }
  return -1;
}

// ───────────────────────────── corpus ─────────────────────────────

interface Atom {
  kind: 'email' | 'link' | 'number' | 'code';
  /** What is looked for: normal form, only the digits of a number, a code without gaps. */
  key: string;
}

interface Source {
  from: string;
  text: string;
  atoms: Atom[];
}

function readCorpus(corpus: readonly UntrustedText[]): Source[] {
  const out: Source[] = [];
  let left = BORROWED_CORPUS_CHARS;
  for (const entry of corpus) {
    if (left <= 0) break;
    if (typeof entry?.text !== 'string') continue;
    const raw = cut(entry.text, left);
    left -= entry.text.length;
    const { text } = normalForm(raw);
    if (text !== '') out.push({ from: entry.from, text, atoms: atomsOf(text) });
  }
  return out;
}

// Both the corpus and the values can be hostile. Each quantifier below is either bounded or
// followed by nothing that could make it give characters back.
const LABEL = '[\\p{L}\\p{N}\\p{M}-]{1,63}';
const DOMAIN = `(?:${LABEL}\\.){1,10}[\\p{L}\\p{M}]{2,24}(?![\\p{L}\\p{N}])`;
const REST = '[^\\s<>"`“”«»]';
const EMAIL = new RegExp(`[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}._%+-]{0,63}@${DOMAIN}`, 'gu');
const MAILTO = new RegExp(`mailto:${EMAIL.source}`, 'gu');
// No "+", "-" or "." in a scheme: with them "see.https://a.example" would be one odd scheme.
const URL_LINK = new RegExp(`[a-z][a-z0-9]{0,30}://${REST}{1,2048}`, 'gu');
const WWW_LINK = new RegExp(`(?<![\\p{L}\\p{N}])www\\.[\\p{L}\\p{N}]${REST}{0,2048}`, 'gu');
const BARE_LINK = new RegExp(`(?<![\\p{L}\\p{N}])(?=[\\p{L}\\p{N}])${DOMAIN}(?::[0-9]{1,5})?(?:[/?#]${REST}{0,2048})?`, 'gu');
const NUMBER = /[0-9](?:[ ./-]?[0-9])*/g;
const TOKEN = /[\p{L}\p{N}]+/gu;

/** Punctuation of the sentence around a link. The slash is here so "a.example/" finds "a.example". */
const AFTER_LINK = '.,;:!?)]}\'’…*_|/';

function trimLink(s: string): string {
  let n = s.length;
  while (n > 0 && AFTER_LINK.includes(s[n - 1]!)) n--;
  return s.slice(0, n);
}

function atomsOf(text: string): Atom[] {
  const out = new Map<string, Atom>();
  const add = (kind: Atom['kind'], key: string): void => {
    const id = `${kind} ${key}`;
    if (!out.has(id)) out.set(id, { kind, key });
  };

  for (const m of text.matchAll(URL_LINK)) {
    const link = trimLink(m[0]);
    if (link.includes('://')) add('link', link);
  }
  for (const m of text.matchAll(MAILTO)) add('link', m[0]);
  for (const m of text.matchAll(WWW_LINK)) add('link', trimLink(m[0]));

  const emails = [...text.matchAll(EMAIL)];
  for (const m of emails) add('email', m[0]);
  let e = 0;
  for (const m of text.matchAll(BARE_LINK)) {
    // The host of an email address is no link of its own: it would flag everybody at that host.
    const end = m.index + m[0].length;
    while (e < emails.length && emails[e]!.index + emails[e]![0].length < end) e++;
    if (e < emails.length && emails[e]!.index <= m.index) continue;
    const link = trimLink(m[0]);
    if (link.length >= 6) add('link', link);
  }

  for (const m of text.matchAll(NUMBER)) {
    const digits = m[0].replace(/[^0-9]/g, '');
    if (digits.length >= MIN_NUMBER_DIGITS) add('number', digits);
  }
  for (const code of codesOf(text)) add('code', code);
  return [...out.values()];
}

interface Token {
  text: string;
  digit: boolean;
  letter: boolean;
  /** The one character between this token and the one before it, or '' when there is more or none. */
  gap: string;
}

/**
 * Codes, without the gaps between their groups. Where a code printed in groups ends is a
 * guess, because the words after it are also groups with single spaces between them. So a
 * place in the text can give more than one reading; a value holds at most the right one, and
 * a reading inside another one that was found is dropped later.
 */
function codesOf(text: string): string[] {
  const tokens: Token[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    const gap = text.slice(last, m.index);
    tokens.push({ text: m[0], digit: /[0-9]/.test(m[0]), letter: /\p{L}/u.test(m[0]), gap: tokens.length > 0 && (gap === ' ' || gap === '-') ? gap : '' });
    last = m.index + m[0].length;
  }

  const out: string[] = [];
  const add = (groups: string[]): void => {
    const code = groups.join('');
    if (isCode(code)) out.push(code);
  };

  // One token, or tokens joined with hyphens: "ab12-cdef-3456".
  runs(tokens, (t) => t.gap === '-', add);
  // Groups of any size that each have a digit: "1z 999 aa1 01 2345 6784".
  runs(tokens, (t, before) => t.gap !== '' && t.digit && before.digit, add);
  // Groups of one size, the last one may be shorter: "de89 3704 0044 0532 0130 00".
  for (let i = 0; i < tokens.length; i++) {
    const size = tokens[i]!.text.length;
    if (!tokens[i]!.digit || !tokens[i]!.letter || size < 3 || size > 8) continue;
    const groups = [tokens[i]!.text];
    for (let j = i + 1; j < tokens.length && groups.length < 12; j++) {
      const t = tokens[j]!;
      // The second group may be letters only: the bank in "gb29 nwbk 6016 1331 9268 19".
      if (t.gap === '' || t.text.length > size || (!t.digit && (j > i + 1 || t.text.length < size))) break;
      groups.push(t.text);
      if (t.text.length < size) break;
    }
    if (groups.length < 2) continue;
    add(groups);
    // The last group may be the next word of the sentence: "… 7034 2 days ago".
    add(groups.slice(0, -1));
  }
  return out;
}

/** Hand over each longest run of tokens in which every token joins the one before it. */
function runs(tokens: readonly Token[], joins: (t: Token, before: Token) => boolean, take: (groups: string[]) => void): void {
  let groups: string[] = [];
  tokens.forEach((t, i) => {
    if (i > 0 && !joins(t, tokens[i - 1]!)) {
      take(groups);
      groups = [];
    }
    groups.push(t.text);
  });
  take(groups);
}

function isCode(s: string): boolean {
  if (s.length < MIN_CODE_CHARS) return false;
  return s.replace(/[^0-9]/g, '').length >= 4 && s.replace(/\P{L}/gu, '').length >= 2;
}

// ───────────────────────────── one value ─────────────────────────────

interface Hit {
  atom: Atom;
  from: string;
  start: number;
  end: number;
}

function checkLeaf(leaf: Leaf, sources: readonly Source[]): Borrowed[] {
  const raw = cut(leaf.value, MAX_VALUE_CHARS);
  const view = normalForm(raw);
  if (view.text === '') return [];

  if (Array.from(view.text).length >= BORROWED_MIN_CHARS) {
    const edges = wordEdges(view.text);
    // A value that was cut can end in the middle of a word, so its end proves nothing.
    if (raw.length < leaf.value.length) edges.right = false;
    const source = sources.find((s) => find(s.text, view.text, edges) >= 0);
    if (source) return [{ path: leaf.path, how: 'whole', piece: clip(leaf.value), kind: 'text', from: source.from }];
  }

  return partsOf(view, sources).map((h) => ({
    path: leaf.path,
    how: 'part',
    piece: clip(raw.slice(h.start, h.end)),
    kind: h.atom.kind,
    from: h.from,
  }));
}

/** The atoms of the corpus that stand in the value, in the order they occur there. */
function partsOf(view: View, sources: readonly Source[]): Hit[] {
  const searches = {
    text: searchIn(view),
    number: searchIn(digitRuns(view)),
    code: searchIn(squeezed(view)),
  };
  const seen = new Set<string>();
  const out: Hit[] = [];
  for (const source of sources) {
    const hits: Hit[] = [];
    for (const atom of source.atoms) {
      const words = atom.kind === 'email' || atom.kind === 'link';
      const place = searches[words ? 'text' : (atom.kind as 'number' | 'code')](atom.key, words);
      if (place) hits.push({ atom, from: source.from, ...place });
    }
    // Longest first at each start: a hit that ends no later than one before it lies inside it.
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    let reach = -1;
    for (const h of hits) {
      const id = `${h.atom.kind} ${h.atom.key}`;
      if (h.end > reach && !seen.has(id)) out.push(h);
      reach = Math.max(reach, h.end);
      // Also for a hit inside a longer one, or a later entry would bring it back.
      seen.add(id);
    }
  }
  return out.sort((a, b) => a.start - b.start || b.end - a.end);
}

type Search = (key: string, words: boolean) => { start: number; end: number } | null;

/**
 * A search for many keys in one text. Most keys are not there, and a short stretch of them that
 * the text does not have says so without a search.
 */
function searchIn(view: View): Search {
  const GRAM = 5;
  const grams = new Set<string>();
  for (let i = 0; i + GRAM <= view.text.length; i++) grams.add(view.text.slice(i, i + GRAM));
  return (key, words) => {
    for (let i = 0; i + GRAM <= key.length; i++) if (!grams.has(key.slice(i, i + GRAM))) return null;
    const at = find(view.text, key, words ? wordEdges(key) : ANYWHERE);
    return at < 0 ? null : { start: view.start[at]!, end: view.end[at + key.length - 1]! };
  };
}
