// Build-time syntax colouring. Deliberately small: comments, strings, keywords, numbers and
// a few shapes per language. Anything it does not recognise is left as plain text, so a
// mistake here can only cost colour, never content.
import { esc } from './util.mjs';

const span = (cls, text) => `<span class="t-${cls}">${esc(text)}</span>`;

/** Run `re` over `code`; `classify(match)` names the class of each match, or returns undefined to leave it plain. */
function paint(code, re, classify) {
  let out = '';
  let last = 0;
  for (const m of code.matchAll(re)) {
    const cls = classify(m);
    if (cls === undefined) continue;
    out += esc(code.slice(last, m.index)) + span(cls, m[0]);
    last = m.index + m[0].length;
  }
  return out + esc(code.slice(last));
}

const JS_WORDS =
  'import|from|export|const|let|var|function|return|await|async|new|if|else|for|of|in|while|try|catch|finally|throw|class|extends|implements|interface|type|readonly|typeof|instanceof|true|false|null|undefined|this|default|switch|case|break|continue|void';
const JS = new RegExp(
  '(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)' + // 1 comment
    '|(\'(?:\\\\.|[^\'\\\\\\n])*\'|"(?:\\\\.|[^"\\\\\\n])*"|`(?:\\\\.|[^`\\\\])*`)' + // 2 string
    `|\\b(${JS_WORDS})\\b` + // 3 keyword
    '|\\b(\\d[\\d_]*(?:\\.\\d+)?)\\b', // 4 number
  'g',
);
const js = (code) => paint(code, JS, (m) => (m[1] ? 'c' : m[2] ? 's' : m[3] ? 'k' : 'n'));

const JSON_RE = /("(?:\\.|[^"\\\n])*")(\s*:)?|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
function json(code) {
  let out = '';
  let last = 0;
  for (const m of code.matchAll(JSON_RE)) {
    out += esc(code.slice(last, m.index));
    if (m[1]) out += span(m[2] ? 'p' : 's', m[1]) + esc(m[2] ?? '');
    else out += span(m[3] ? 'k' : 'n', m[0]);
    last = m.index + m[0].length;
  }
  return out + esc(code.slice(last));
}

// A `#` starts a comment only at the start of a line or after white space.
const SH = /((?:^|(?<=\s))#[^\n]*)|('(?:[^'\n])*'|"(?:\\.|[^"\\\n])*")|((?<=\s)--?[A-Za-z][\w-]*)|(\$[A-Za-z_]\w*|\$\{[^}]*\})/gm;
const sh = (code) => paint(code, SH, (m) => (m[1] ? 'c' : m[2] ? 's' : m[3] ? 'f' : 'v'));

const HTML = /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][\w-]*|\/?>)|("(?:[^"\n])*"|'(?:[^'\n])*')|(\b[a-z][\w-]*(?==))/g;
const html = (code) => paint(code, HTML, (m) => (m[1] ? 'c' : m[2] ? 'k' : m[3] ? 's' : 'p'));

const LANGS = {
  js,
  javascript: js,
  mjs: js,
  ts: js,
  typescript: js,
  json,
  bash: sh,
  sh,
  shell: sh,
  powershell: sh,
  html,
};

/** Display name for the corner label of a code block. */
export const LANG_LABEL = {
  js: 'JavaScript',
  javascript: 'JavaScript',
  mjs: 'JavaScript',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  json: 'JSON',
  bash: 'Shell',
  sh: 'Shell',
  shell: 'Shell',
  powershell: 'PowerShell',
  html: 'HTML',
  text: 'Text',
  wire: 'reins.v1',
};

/** Highlighted HTML for `code`, or its escaped text when the language is unknown. */
export function highlight(code, lang) {
  const fn = LANGS[(lang ?? '').toLowerCase()];
  return fn ? fn(code) : esc(code);
}
