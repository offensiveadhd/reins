// The HTML around the content: one layout, the wiki page frame, the wiki index and the
// 404 page. Plain template strings; every value that came from a file is escaped here.
import { esc, relUrl } from './util.mjs';

/** The policy every page carries. No inline script or style, nothing from another host. */
export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; font-src 'self'; " +
  "connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'";

// ── icons: inline SVG, drawn with currentColor ──
const icon = (body, size = 20) =>
  `<svg class="icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
export const ICONS = {
  search: icon('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>', 18),
  menu: icon('<path d="M4 7h16M4 12h16M4 17h16"/>'),
  theme: icon('<circle cx="12" cy="12" r="8.5"/><path class="icon-fill" d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none"/>', 18),
  github: icon(
    '<path fill="currentColor" stroke="none" d="M12 2.2a9.8 9.8 0 0 0-3.1 19.1c.5.1.7-.2.7-.5v-1.7c-2.7.6-3.3-1.3-3.3-1.3-.5-1.1-1.1-1.4-1.1-1.4-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.5 2.3 1.1 2.9.8.1-.6.3-1.1.6-1.3-2.2-.3-4.5-1.1-4.5-4.9 0-1.1.4-2 1-2.7-.1-.2-.4-1.2.1-2.6 0 0 .8-.3 2.7 1a9.3 9.3 0 0 1 4.9 0c1.9-1.3 2.7-1 2.7-1 .5 1.4.2 2.4.1 2.6.6.7 1 1.6 1 2.7 0 3.8-2.3 4.6-4.5 4.9.4.3.7.9.7 1.8v2.7c0 .3.2.6.7.5A9.8 9.8 0 0 0 12 2.2z"/>',
    18,
  ),
  arrowRight: icon('<path d="M5 12h14M13 6l6 6-6 6"/>', 16),
  arrowLeft: icon('<path d="M19 12H5M11 6l-6 6 6 6"/>', 16),
  edit: icon('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>', 16),
  list: icon('<path d="M8 7h12M8 12h12M8 17h12M4 7h.01M4 12h.01M4 17h.01"/>', 18),
};

/** The mark: the person's ring, a rein, and the agent's cursor at the end of it. */
export const LOGO = `<svg class="logo" viewBox="0 0 32 32" width="28" height="28" aria-hidden="true" focusable="false"><path class="logo-rein" d="M10.6 21.4C15.6 20.6 18 17.6 18.6 13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="7" cy="23.5" r="4.3" fill="none" stroke="currentColor" stroke-width="2.4"/><path class="logo-cursor" d="M17 2.5v16.2l4.4-4 3.1 7 2.8-1.3-3-6.8h5.9z"/></svg>`;

function header(site, page, root) {
  const item = (href, label, key) =>
    `<li><a href="${esc(href)}"${page.navKey === key ? ' aria-current="page"' : ''}>${esc(label)}</a></li>`;
  return `<header class="site-header">
  <div class="wrap header-row">
    <a class="brand" href="${root}index.html" aria-label="Reins, home">${LOGO}<span>Reins</span></a>
    <nav class="site-nav" id="site-nav" aria-label="Main">
      <ul>
        ${item(`${root}wiki/index.html`, 'Wiki', 'wiki')}
        ${item(`${root}playground.html`, 'Playground', 'playground')}
        ${item(`${root}wiki/reference/specification.html`, 'Specification', 'spec')}
        ${item(`${root}wiki/reference/security-model.html`, 'Security', 'security')}
        <li><a class="nav-gh" href="${esc(site.repo)}">${ICONS.github}<span>GitHub</span></a></li>
      </ul>
    </nav>
    <div class="header-tools">
      <button type="button" class="tool-btn search-open needs-js" data-search-open aria-haspopup="dialog" aria-keyshortcuts="/">${ICONS.search}<span class="tool-label">Search</span><kbd aria-hidden="true">/</kbd></button>
      <button type="button" class="tool-btn theme-toggle needs-js" data-theme-toggle aria-label="Theme: follows your system. Change theme">${ICONS.theme}</button>
      <button type="button" class="tool-btn nav-toggle needs-js" data-nav-toggle aria-expanded="false" aria-controls="site-nav" aria-label="Menu">${ICONS.menu}</button>
    </div>
  </div>
</header>`;
}

function footer(site, root) {
  return `<footer class="site-footer">
  <div class="wrap footer-grid">
    <div class="footer-brand">
      <a class="brand" href="${root}index.html" aria-label="Reins, home">${LOGO}<span>Reins</span></a>
      <p>An open protocol and a reference implementation. Protocol ${esc(site.protocol)}, package ${esc(site.package)}; this version still speaks ${esc(site.versions.slice(1).join(' and '))} with a peer that knows no other. The wire format may change before 1.0.</p>
      <p class="footer-small">${esc(site.license)} licensed. This site makes no requests to any other host: no analytics, no web fonts, no embeds.</p>
    </div>
    <nav aria-label="Documentation">
      <h2>Read</h2>
      <ul>
        <li><a href="${root}wiki/start/what-is-reins.html">What is Reins</a></li>
        <li><a href="${root}wiki/start/quickstart.html">Quickstart</a></li>
        <li><a href="${root}wiki/reference/specification.html">Specification</a></li>
        <li><a href="${root}wiki/reference/security-model.html">Security model</a></li>
      </ul>
    </nav>
    <nav aria-label="Build">
      <h2>Build</h2>
      <ul>
        <li><a href="${root}playground.html">Playground</a></li>
        <li><a href="${root}wiki/start/make-an-app-drivable.html">Make an app drivable</a></li>
        <li><a href="${root}wiki/implementers/writing-an-implementation.html">Write an implementation</a></li>
        <li><a href="${root}wiki/implementers/test-vectors.html">Test vectors</a></li>
      </ul>
    </nav>
    <nav aria-label="Project">
      <h2>Project</h2>
      <ul>
        <li><a href="${esc(site.repo)}">GitHub</a></li>
        <li><a href="${root}wiki/community/contributing.html">Contributing</a></li>
        <li><a href="${root}wiki/community/vulnerability-disclosure.html">Report a vulnerability</a></li>
        <li><a href="${root}llms.txt">llms.txt</a></li>
      </ul>
    </nav>
  </div>
</footer>`;
}

const searchDialog = `<dialog class="search" id="search" aria-label="Search the site">
  <div class="search-box">
    <label class="sr-only" for="search-input">Search the wiki and the specification</label>
    <div class="search-field">${ICONS.search}<input id="search-input" type="search" autocomplete="off" spellcheck="false" placeholder="Search the wiki and the specification" aria-controls="search-results" aria-describedby="search-status"><button type="button" class="search-close" data-search-close>Close<kbd aria-hidden="true">Esc</kbd></button></div>
    <p class="search-status" id="search-status" role="status"></p>
    <ol class="search-results" id="search-results"></ol>
  </div>
</dialog>`;

/**
 * The page shell.
 * @param o.page     { path, title, description, navKey, bodyClass, noindex }
 * @param o.root     prefix from the page to the site root (`./`, `../../`)
 * @param o.content  the HTML between header and footer
 * @param o.scripts  module scripts for this page, as site paths
 */
export function layout({ site, page, root, content, scripts = [], abs = false }) {
  const fullTitle = page.path === 'index.html' ? `${site.name}: ${site.tagline}` : `${page.title} · ${site.name}`;
  const canonical = `${site.url}${site.base}${page.path === 'index.html' ? '' : page.path}`;
  const card = `${site.url}${site.base}assets/social-card.png`;
  // 404.html is served at any depth, so its own assets and links are written from the site base.
  const r = abs ? site.base : root;
  const moduleTags = ['assets/site.js', ...scripts].map((s) => `<script type="module" src="${r}${s}"></script>`).join('\n');
  return `<!doctype html>
<html lang="en" class="no-js">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(page.description)}">
${page.noindex ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${esc(canonical)}">`}
<meta property="og:type" content="${page.path === 'index.html' ? 'website' : 'article'}">
<meta property="og:site_name" content="${esc(site.name)}">
<meta property="og:title" content="${esc(page.path === 'index.html' ? site.tagline : page.title)}">
<meta property="og:description" content="${esc(page.description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:image" content="${esc(card)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Reins. Let an AI agent drive your web app. You hold the reins.">
<meta name="twitter:card" content="summary_large_image">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fafafc">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f0f14">
<link rel="icon" href="${r}assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${r}assets/site.css">
<script src="${r}assets/theme.js"></script>
${moduleTags}
</head>
<body class="${esc(page.bodyClass ?? '')}">
<a class="skip-link" href="#main">Skip to content</a>
${header(site, page, r)}
${content}
${footer(site, r)}
${searchDialog}
</body>
</html>
`;
}

function sidebar(nav, page) {
  const groups = nav
    .map((sec) => {
      const items = sec.pages
        .map((p) => {
          const current = p.path === page.path || p.path === page.parentPath;
          return `<li><a href="${esc(relUrl(page.path, p.path))}"${current ? ' aria-current="page"' : ''}>${esc(p.navTitle)}${p.draft ? ' <span class="tag tag-draft">draft</span>' : ''}</a></li>`;
        })
        .join('');
      return `<section class="side-group"><h2>${esc(sec.title)}</h2><ul>${items}</ul></section>`;
    })
    .join('\n');
  return `<nav class="sidebar" id="sidebar" aria-label="Wiki">
  <a class="side-home" href="${esc(relUrl(page.path, 'wiki/index.html'))}"${page.path === 'wiki/index.html' ? ' aria-current="page"' : ''}>Wiki home</a>
  ${groups}
</nav>`;
}

function tocHtml(toc) {
  if (toc.length < 2) return '';
  const items = toc.map((t) => `<li class="toc-${t.level}"><a href="#${esc(t.id)}">${esc(t.text)}</a></li>`).join('');
  return `<aside class="toc" aria-label="On this page"><h2>On this page</h2><ol>${items}</ol></aside>`;
}

/** A wiki page: sidebar, breadcrumbs, the article, edit link, previous and next, table of contents. */
export function docPage({ site, page, nav, root, prev, next }) {
  const crumbs = [
    { title: 'Wiki', path: 'wiki/index.html' },
    ...(page.sectionTitle ? [{ title: page.sectionTitle, path: `wiki/index.html`, hash: `#${page.section}` }] : []),
    ...(page.parent ? [{ title: page.parent.navTitle, path: page.parent.path }] : []),
  ];
  const crumbHtml = crumbs
    .map((c) => `<li><a href="${esc(relUrl(page.path, c.path))}${c.hash ?? ''}">${esc(c.title)}</a></li>`)
    .concat(`<li aria-current="page">${esc(page.navTitle)}</li>`)
    .join('');
  const sourceUrl = `${site.repo}/${page.editable ? 'edit' : 'blob'}/${site.branch}/${page.source}`;
  const sourceNote = page.notice ? `<p class="source-note">${page.notice}</p>` : '';
  const pager = `<nav class="pager" aria-label="Previous and next page">
    ${prev ? `<a class="pager-prev" href="${esc(relUrl(page.path, prev.path))}"><span class="pager-dir">${ICONS.arrowLeft} Previous</span><span class="pager-title">${esc(prev.navTitle)}</span></a>` : '<span></span>'}
    ${next ? `<a class="pager-next" href="${esc(relUrl(page.path, next.path))}"><span class="pager-dir">Next ${ICONS.arrowRight}</span><span class="pager-title">${esc(next.navTitle)}</span></a>` : '<span></span>'}
  </nav>`;
  const content = `<div class="doc wrap">
  <button type="button" class="side-toggle needs-js" data-side-toggle aria-expanded="false" aria-controls="sidebar">${ICONS.list}<span>Wiki pages</span></button>
  ${sidebar(nav, page)}
  <main id="main" class="doc-main">
    <nav class="crumbs" aria-label="Breadcrumb"><ol>${crumbHtml}</ol></nav>
    <article class="prose">
      <header class="doc-head">
        <h1>${esc(page.title)}</h1>
        ${page.description ? `<p class="lede">${esc(page.description)}</p>` : ''}
        ${sourceNote}
      </header>
      ${page.html}
    </article>
    <footer class="doc-foot">
      <p class="edit"><a href="${esc(sourceUrl)}">${ICONS.edit}<span>${page.editable ? 'Edit this page on GitHub' : 'View the source of this page on GitHub'}</span></a><span class="edit-path"><code>${esc(page.source)}</code></span><a class="md-link" href="${esc(relUrl(page.path, page.mdPath))}">Markdown</a></p>
      ${pager}
    </footer>
  </main>
  ${tocHtml(page.toc)}
</div>`;
  return layout({ site, page: { ...page, navKey: page.navKey ?? 'wiki', bodyClass: 'page-doc' }, root, content });
}

/** The wiki's front page: every section with its pages. */
export function wikiIndex({ site, page, nav, root, stats }) {
  const sections = nav
    .map(
      (sec) => `<section class="wiki-section" id="${esc(sec.id)}" aria-labelledby="h-${esc(sec.id)}">
    <div class="wiki-section-head"><h2 id="h-${esc(sec.id)}">${esc(sec.title)}</h2><p>${esc(sec.blurb)}</p></div>
    <ul class="wiki-list">
      ${sec.pages
        .map(
          (p) =>
            `<li><a href="${esc(relUrl(page.path, p.path))}"><span class="wiki-title">${esc(p.navTitle)}${p.draft ? ' <span class="tag tag-draft">draft</span>' : ''}</span><span class="wiki-desc">${esc(p.description ?? '')}</span></a></li>`,
        )
        .join('\n      ')}
    </ul>
  </section>`,
    )
    .join('\n');
  const content = `<div class="doc doc-wide wrap">
  <button type="button" class="side-toggle needs-js" data-side-toggle aria-expanded="false" aria-controls="sidebar">${ICONS.list}<span>Wiki pages</span></button>
  ${sidebar(nav, page)}
  <main id="main" class="doc-main">
    <header class="doc-head wiki-head">
      <p class="eyebrow">The Reins wiki</p>
      <h1>Everything about the protocol, in one place</h1>
      <p class="lede">${esc(page.description)}</p>
      <p class="wiki-meta">${stats.pages} pages. The specification, the security model and the conformance notes are rendered from the repository's own files, so they cannot drift. Every other page is plain Markdown under <code>site/wiki/</code>: <a href="${esc(relUrl(page.path, 'wiki/community/contributing.html'))}">a pull request changes it</a>.</p>
      <p><button type="button" class="btn btn-quiet needs-js" data-search-open>${ICONS.search}<span>Search the wiki</span><kbd aria-hidden="true">/</kbd></button></p>
    </header>
    ${sections}
  </main>
</div>`;
  return layout({ site, page: { ...page, navKey: 'wiki', bodyClass: 'page-doc page-wiki-index' }, root, content });
}

/** 404: served by the host for any missing path, so it links from the site base, not relatively. */
export function notFound({ site, page }) {
  const b = site.base;
  const content = `<main id="main" class="wrap notfound">
  <p class="eyebrow">404</p>
  <h1>Nothing is attached here</h1>
  <p class="lede">This address has no page. The link may be old, or the page may have moved inside the wiki.</p>
  <p class="btn-row"><a class="btn btn-primary" href="${b}index.html">Go to the start</a><a class="btn" href="${b}wiki/index.html">Open the wiki</a><button type="button" class="btn btn-quiet needs-js" data-search-open>${ICONS.search}<span>Search</span></button></p>
</main>`;
  return layout({ site, page: { ...page, noindex: true, bodyClass: 'page-plain' }, root: b, content, abs: true });
}
