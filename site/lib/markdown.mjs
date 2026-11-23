// Markdown to HTML. One configured markdown-it instance, plus the few rules the site needs:
// heading ids that match GitHub's, a table of contents, link and image rewriting through the
// build's resolver, code blocks with a copy button, scrollable tables and callouts.
//
// Raw HTML in Markdown is not rendered (`html: false`): a wiki page cannot bring in a script,
// an inline style or a third-party embed, which is what the site's Content Security Policy
// forbids anyway.
import MarkdownIt from 'markdown-it';
import { highlight, LANG_LABEL } from './highlight.mjs';
import { esc, slugger } from './util.mjs';

const CALLOUTS = { NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution' };

const md = new MarkdownIt({ html: false, linkify: false, typographer: false });

/** The text of an inline token as a reader sees it: no markup, code kept. */
function plain(inline) {
  let s = '';
  for (const c of inline.children ?? []) {
    if (c.type === 'text' || c.type === 'code_inline') s += c.content;
    else if (c.type === 'softbreak' || c.type === 'hardbreak') s += ' ';
    else if (c.type === 'image') s += c.content;
  }
  return s;
}

// ── headings: ids, the table of contents, and the text of each section for the search index ──
md.core.ruler.push('reins_structure', (state) => {
  const env = state.env;
  const slug = slugger();
  env.toc = [];
  env.sections = [{ id: '', title: '', text: [] }];
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'heading_open') {
      const text = plain(tokens[i + 1]);
      const id = slug(text);
      const level = Number(t.tag.slice(1));
      t.attrSet('id', id);
      tokens[i + 2].meta = { id, text };
      if (level === 2 || level === 3) env.toc.push({ level, id, text });
      if (level <= 3) env.sections.push({ id, title: text, text: [] });
      else env.sections.at(-1).text.push(text);
      i += 2;
    } else if (t.type === 'inline') {
      env.sections.at(-1).text.push(plain(t));
    } else if (t.type === 'fence' || t.type === 'code_block') {
      env.sections.at(-1).text.push(t.content);
    }
  }
});

md.renderer.rules.heading_close = (tokens, idx) => {
  const { id, text } = tokens[idx].meta ?? {};
  const anchor = id ? ` <a class="anchor" href="#${esc(id)}" aria-label="Link to the section ${esc(text)}">#</a>` : '';
  return `${anchor}</${tokens[idx].tag}>\n`;
};

// ── callouts: GitHub's `> [!NOTE]` blockquotes ──
md.core.ruler.push('reins_callouts', (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'blockquote_open') continue;
    const inline = tokens[i + 2];
    if (tokens[i + 1]?.type !== 'paragraph_open' || inline?.type !== 'inline') continue;
    const m = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/.exec(inline.content);
    if (!m) continue;
    const kind = m[1];
    // Drop the marker from the first text child, and the line break after it.
    const first = inline.children[0];
    if (first?.type === 'text') {
      first.content = first.content.replace(/^\[![A-Z]+\]\s*/, '');
      if (first.content === '' && inline.children[1]?.type === 'softbreak') inline.children.splice(0, 2);
    }
    inline.content = inline.content.slice(m[0].length);
    tokens[i].meta = { callout: kind };
    let depth = 0;
    for (let j = i; j < tokens.length; j++) {
      if (tokens[j].type === 'blockquote_open') depth++;
      else if (tokens[j].type === 'blockquote_close' && --depth === 0) {
        tokens[j].meta = { callout: kind };
        break;
      }
    }
  }
});
md.renderer.rules.blockquote_open = (tokens, idx) => {
  const kind = tokens[idx].meta?.callout;
  if (!kind) return '<blockquote>\n';
  return `<div class="callout callout-${kind.toLowerCase()}" role="note"><p class="callout-title">${CALLOUTS[kind]}</p>\n`;
};
md.renderer.rules.blockquote_close = (tokens, idx) => (tokens[idx].meta?.callout ? '</div>\n' : '</blockquote>\n');

// ── tables scroll inside their own box, so a wide table never widens the page ──
md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
md.renderer.rules.table_close = () => '</table></div>\n';

// ── code blocks ──
function codeBlock(content, lang) {
  const label = LANG_LABEL[lang] ?? lang;
  return (
    `<div class="code"${lang ? ` data-lang="${esc(lang)}"` : ''}>` +
    `<div class="code-bar"><span class="code-lang">${esc(label)}</span><button type="button" class="copy" data-copy>Copy</button></div>` +
    `<pre><code>${highlight(content.replace(/\n$/, ''), lang)}</code></pre></div>\n`
  );
}
// A block of ASCII art the site draws properly (lib/diagrams.mjs) is replaced by its drawing.
md.renderer.rules.fence = (tokens, idx, _opts, env) => env.diagram?.(tokens[idx].content) ?? codeBlock(tokens[idx].content, tokens[idx].info.trim().split(/\s+/)[0] ?? '');
md.renderer.rules.code_block = (tokens, idx, _opts, env) => env.diagram?.(tokens[idx].content) ?? codeBlock(tokens[idx].content, '');

// ── links and images go through the build's resolver ──
md.core.ruler.push('reins_links', (state) => {
  const env = state.env;
  for (const block of state.tokens) {
    if (block.type !== 'inline') continue;
    for (const t of block.children ?? []) {
      if (t.type === 'link_open' && env.resolveLink) {
        const r = env.resolveLink(t.attrGet('href') ?? '');
        t.attrSet('href', r.href);
        if (r.external) t.attrJoin('class', 'ext');
      }
    }
  }
});
md.renderer.rules.image = (tokens, idx, _opts, env) => {
  const t = tokens[idx];
  const r = env.resolveImage ? env.resolveImage(t.attrGet('src') ?? '') : { src: t.attrGet('src') };
  const size = r.width && r.height ? ` width="${r.width}" height="${r.height}"` : '';
  return `<img src="${esc(r.src)}" alt="${esc(t.content)}"${size} loading="lazy" decoding="async">`;
};

/**
 * Render Markdown.
 * @param source  Markdown text
 * @param hooks   { resolveLink(href) -> { href, external? }, resolveImage(src) -> { src, width?, height? },
 *                  diagram(code) -> HTML to show in place of that code block, or undefined }
 * @returns { html, toc: [{ level, id, text }], sections: [{ id, title, text }] }
 */
export function render(source, hooks = {}) {
  const env = { ...hooks };
  const html = md.render(source, env);
  return {
    html,
    toc: env.toc,
    sections: env.sections.map((s) => ({ id: s.id, title: s.title, text: s.text.join(' ').replace(/\s+/g, ' ').trim() })),
  };
}
