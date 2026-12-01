#!/usr/bin/env node
// Builds the Reins website into site/dist.
//
//   node site/build.mjs            the site as it is published
//   node site/build.mjs --drafts   also pages whose front matter says draft: true
//
// Inputs: site/wiki (Markdown with front matter), site/src (page bodies, styles, scripts),
// and the repository's own files: docs/SPEC.md, docs/SECURITY.md, conformance/, README.md,
// dist/bundle (the built package) and examples/kiosk. Nothing is fetched. The build ends by
// checking every link and anchor in what it wrote, and fails if one is dead.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import site from './site.config.mjs';
import { checkSite } from './lib/check.mjs';
import { DIAGRAMS, diagramFor } from './lib/diagrams.mjs';
import { directiveHandlers, requirementsMarkdown, vectorPages } from './lib/generated.mjs';
import { render } from './lib/markdown.mjs';
import { expandDirectives, headings, nthCode, nthTable, parseFrontMatter, sectionUnder, tableRows } from './lib/source.mjs';
import { presetTable, rateTable } from './lib/presets.mjs';
import { freeze, isAnimated } from './lib/svg.mjs';
import { CSP, ICONS, LOGO, docPage, layout, notFound, wikiIndex } from './lib/templates.mjs';
import { BuildError, copy, esc, imageSize, kB, plural, read, relUrl, rootPrefix, walk, write } from './lib/util.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const dist = join(here, 'dist');
const withDrafts = process.argv.includes('--drafts');
const repo = (rel) => join(repoRoot, rel);

async function build() {
  const started = Date.now();

  // ── 0. what the build needs from the rest of the repository ──
  const bundlePath = repo(site.playground.bundle);
  if (!existsSync(bundlePath)) throw new BuildError(`${site.playground.bundle} is missing. Run "npm ci" in the repository root first: it builds the package the playground runs.`);
  const bundle = read(bundlePath);
  const exported = new Set((/export\s*\{([^}]*)\}\s*;?\s*(?:\/\/[^\n]*\s*)?$/.exec(bundle)?.[1] ?? '').split(',').map((s) => s.trim().split(/\s+as\s+/).pop()));
  for (const name of site.playground.bundleExports) {
    if (!exported.has(name)) throw new BuildError(`${site.playground.bundle} does not export ${name}, which the playground imports.`);
  }
  const corePath = repo('dist/core/index.js');
  if (!existsSync(corePath)) throw new BuildError('dist/core/index.js is missing. Run "npm ci" in the repository root first.');
  const core = await import(pathToFileURL(corePath).href);
  // The page code for any tab, and the package's own way of writing a loader for it.
  const tabBundle = repo(site.tab.bundle);
  const tabPath = repo('dist/tab/index.js');
  if (!existsSync(tabBundle) || !existsSync(tabPath)) throw new BuildError(`${site.tab.bundle} or dist/tab/index.js is missing. Run "npm ci" in the repository root first.`);
  const tab = await import(pathToFileURL(tabPath).href);
  // The protocol and package versions come from the built package, so no page types them by hand.
  const pkg = JSON.parse(read(repo('package.json')));
  site.protocol = core.PROTOCOL_VERSION;
  site.versions = [...core.SUPPORTED_VERSIONS];
  site.package = pkg.version;
  const kioskApp = read(repo(site.playground.kiosk[0]));
  for (const name of site.playground.kioskExports) {
    if (!new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|class)\\s+${name}\\b`).test(kioskApp)) {
      throw new BuildError(`${site.playground.kiosk[0]} does not export ${name}, which the playground's view uses.`);
    }
  }

  const chatScript = read(repo(site.playground.chatScript));
  for (const name of site.playground.chatScriptExports) {
    if (!new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|class)\\s+${name}\\b`).test(chatScript)) {
      throw new BuildError(`${site.playground.chatScript} does not export ${name}, which the playground's assistant uses.`);
    }
  }
  if (/^\s*import\s/m.test(chatScript)) throw new BuildError(`${site.playground.chatScript} imports something: the playground copies that one file and nothing it depends on.`);

  // ── 1. facts counted from the repository, so no page states a number by hand ──
  const vectors = vectorPages(repoRoot, site);
  const requirements = requirementsMarkdown(repoRoot);
  const errorCodes = JSON.parse(read(repo('conformance/vectors/errors.json'))).codes.map((c) => c.code);
  const methods = JSON.parse(read(repo('conformance/vectors/methods.json'))).methods;
  const spec = read(repo('docs/SPEC.md'));
  const facts = {
    requirements: requirements.count,
    requirementTests: requirements.tests,
    vectorFiles: vectors.count,
    errorCodes: errorCodes.length,
    methods: methods.length,
    scopes: core.SCOPES.length,
    levels: core.LEVELS.length,
    // the protocol version this build of the package speaks, the versions it lists in challenge.v, and its package version
    protocol: core.PROTOCOL_VERSION,
    versions: core.SUPPORTED_VERSIONS.join(' and '),
    package: pkg.version,
    // the tools of the MCP adapter, counted in the table of the specification that lists them
    mcpTools: tableRows(nthTable(sectionUnder(spec, '@reins/mcp', 'docs/SPEC.md'), 1, 'docs/SPEC.md, under "@reins/mcp"')).length - 1,
    // the commands the package installs: the keys of "bin" in its package.json
    commands: Object.keys(JSON.parse(read(repo('package.json'))).bin).length,
    // the rows of the threat table in the security model
    threats: tableRows(nthTable(sectionUnder(read(repo('docs/SECURITY.md')), 'Threats and what stops them', 'docs/SECURITY.md'), 1, 'docs/SECURITY.md')).length - 1,
    // the numbered rules of section 14
    securityRules: (sectionUnder(spec, '14. Security requirements', 'docs/SPEC.md').match(/^\d+\. /gm) ?? []).length,
    bundleKit: kB(statSync(bundlePath).size),
    vectorIndexTable: vectors.indexTable,
  };
  const handlers = {
    ...directiveHandlers(repoRoot, facts),
    requirements: () => requirements.markdown,
    /** `<!-- @presets -->`: every field of the three policy profiles, read from the built package. */
    presets: () => presetTable(core.POLICY_PRESETS),
    /** `<!-- @rates -->`: requests per second by scope, per profile, from the same place. */
    rates: () => rateTable(core.POLICY_PRESETS, core.SCOPES),
    /**
     * `<!-- @tabloader -->`: the loader for the page code this site publishes (site.tab),
     * pinned to the hash of the very file the build copies. `form="bookmarklet"` and
     * `form="tag"` give the other two forms. Written by the package's own `loaderCode`.
     */
    tabloader: (a) => {
      const o = { src: `${site.url}${site.base}${site.tab.path}`, integrity: `sha384-${createHash('sha384').update(readFileSync(tabBundle)).digest('base64')}` };
      if (a.form === 'tag') return `\`\`\`html\n${tab.loaderTag(o)}\n\`\`\``;
      if (a.form === 'bookmarklet') return `\`\`\`text\n${tab.bookmarklet(tab.loaderCode(o))}\n\`\`\``;
      if (a.form !== undefined) throw new BuildError(`@tabloader: unknown form "${a.form}" (tag or bookmarklet)`);
      return `\`\`\`js\n${tab.loaderCode(o)}\n\`\`\``;
    },
    /** `<!-- @csp -->`: the Content Security Policy every page of this site carries. */
    csp: () => `\`\`\`text\n${CSP.replace(/; /g, ';\n')}\n\`\`\``,
  };
  const fillFacts = (text, where) =>
    text.replace(/\{\{fact name="([a-zA-Z]+)"\}\}/g, (_, name) => {
      if (!(name in facts)) throw new BuildError(`${where}: unknown fact "${name}"`);
      return String(facts[name]);
    });

  // ── 2. the pages ──
  const sectionById = new Map(site.sections.map((s) => [s.id, s]));
  const pages = [];
  const add = (p) => {
    const path = `wiki/${p.section}/${p.slug}.html`;
    pages.push({ ...p, path, mdPath: path.replace(/\.html$/, '.md'), sectionTitle: sectionById.get(p.section).title, navTitle: p.navTitle ?? p.title });
  };

  for (const rel of walk(join(here, 'wiki')).filter((f) => f.endsWith('.md'))) {
    const source = `site/wiki/${rel}`;
    const parts = rel.split('/');
    if (parts.length !== 2) throw new BuildError(`${source}: a wiki page lives in site/wiki/<section>/<page>.md`);
    const [section, name] = parts;
    if (!sectionById.has(section)) throw new BuildError(`${source}: "${section}" is not a section (${[...sectionById.keys()].join(', ')})`);
    const { data, body } = parseFrontMatter(read(join(here, 'wiki', rel)), source);
    for (const key of ['title', 'description']) if (typeof data[key] !== 'string' || data[key] === '') throw new BuildError(`${source}: front matter needs ${key}`);
    if (typeof data.order !== 'number') throw new BuildError(`${source}: front matter needs order, a number that places the page in its section`);
    if (data.draft === true && !withDrafts) continue;
    if (headings(body).some((h) => h.level === 1)) throw new BuildError(`${source}: the title comes from the front matter, so the text starts at ## headings`);
    add({ kind: 'wiki', section, slug: name.replace(/\.md$/, ''), source, editable: true, title: data.title, navTitle: data.nav, description: data.description, order: data.order, draft: data.draft === true, body });
  }

  for (const c of site.canonical) {
    const text = read(repo(c.source));
    const h1 = headings(text).find((h) => h.level === 1);
    if (!h1) throw new BuildError(`${c.source}: no # title`);
    const lines = text.split('\n');
    lines.splice(h1.index, 1);
    add({
      kind: 'canonical',
      section: c.section,
      slug: c.slug,
      source: c.source,
      editable: true,
      title: h1.text,
      navTitle: c.navTitle,
      description: c.description,
      order: c.order,
      body: lines.join('\n'),
      notice: `This page is <code>${esc(c.source)}</code>, rendered from the repository at build time. It is the text the project maintains, not a copy.`,
    });
  }

  for (const v of vectors.pages) add({ ...v, order: 1000, body: v.markdown, notice: `Generated at build time from <code>${esc(v.source)}</code>.` });

  const bySource = new Map(pages.map((p) => [p.source, p]));
  const bySlug = new Map(pages.map((p) => [`${p.section}/${p.slug}`, p]));
  for (const p of pages) {
    if (p.parentSlug) {
      p.parent = bySlug.get(`${p.section}/${p.parentSlug}`);
      if (!p.parent) throw new BuildError(`${p.source}: its parent page ${p.parentSlug} does not exist`);
      p.parentPath = p.parent.path;
    }
  }

  // ── 3. links and images in Markdown ──
  const assets = new Map(); // site path -> { from } | { text }
  const media = (repoPath, where) => {
    if (!existsSync(repo(repoPath))) throw new BuildError(`${where}: no file ${repoPath} in the repository`);
    const to = `assets/media/${posix.basename(repoPath)}`;
    const had = assets.get(to);
    if (had && had.from !== repo(repoPath)) throw new BuildError(`${where}: two different files would both be published as ${to}`);
    assets.set(to, { from: repo(repoPath) });
    return to;
  };
  /** A link target written in a Markdown file, as a repository path plus fragment. */
  const repoTarget = (href, source) => {
    const hash = href.indexOf('#');
    const frag = hash === -1 ? '' : href.slice(hash);
    const path = hash === -1 ? href : href.slice(0, hash);
    const full = path.startsWith('/') ? posix.normalize(path.slice(1)) : posix.normalize(posix.join(posix.dirname(source), path));
    return { path: full.replace(/\/$/, ''), frag };
  };
  /** Where a link written in `source` leads on the site. `asMd` picks the Markdown copies. */
  const resolveLink = (href, page, asMd = false) => {
    // A full address of this site (the playground, say) is written out in the sources so that it
    // also works when the Markdown is read on GitHub. On the site it becomes a relative link.
    if (href.startsWith(site.home)) return { href: relUrl(asMd ? page.mdPath : page.path, href.slice(site.home.length) || 'index.html') };
    if (href.startsWith('#') || /^(https?:|mailto:)/.test(href)) return { href, external: /^https?:/.test(href) };
    if (href.startsWith('site:')) return { href: relUrl(asMd ? page.mdPath : page.path, href.slice(5)) };
    const { path, frag } = repoTarget(href, page.source);
    if (path.startsWith('..')) throw new BuildError(`${page.source}: the link ${href} leaves the repository`);
    const target = bySource.get(path);
    if (target) return { href: relUrl(asMd ? page.mdPath : page.path, asMd ? target.mdPath : target.path) + frag };
    // A wiki file that is not a page of this build is a draft, or does not exist: either way the link is dead.
    const wikiFile = /^site\/wiki\/[^/]+\/[^/]+\.md$/.test(path);
    if (wikiFile || !existsSync(repo(path))) {
      throw new BuildError(`${page.source}: dead link ${href}${wikiFile ? ' (a page that does not exist, or a draft, which is not published)' : ` (no ${path} in the repository)`}`);
    }
    const kind = statSync(repo(path)).isDirectory() ? 'tree' : 'blob';
    return { href: `${site.repo}/${kind}/${site.branch}/${path}${frag}`, external: true };
  };
  const resolveImage = (src, page) => {
    if (/^https?:/.test(src)) throw new BuildError(`${page.source}: an image from another host (${src}). Put the file in the repository.`);
    const { path } = repoTarget(src, page.source);
    const to = media(path, page.source);
    return { src: relUrl(page.path, to), ...imageSize(repo(path)) };
  };
  const rewriteMdLinks = (markdown, page) => {
    let fence = false;
    return markdown
      .split('\n')
      .map((line) => {
        if (/^ {0,3}(```|~~~)/.test(line)) fence = !fence;
        if (fence) return line;
        return line.replace(/(\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g, (whole, a, href, b) => {
          try {
            return a + resolveLink(href, page, true).href + b;
          } catch {
            return whole;
          }
        });
      })
      .join('\n');
  };

  // ── 4. render ──
  // ASCII art the site draws properly: each drawing must still find the art it was drawn from
  const drawn = new Set();
  const diagram = (code) => {
    const d = diagramFor(code);
    if (!d) return undefined;
    drawn.add(d);
    return d.html;
  };
  for (const p of pages) {
    p.markdown = expandDirectives(fillFacts(p.body, p.source), handlers, p.source);
    const out = render(p.markdown, { resolveLink: (href) => resolveLink(href, p), resolveImage: (src) => resolveImage(src, p), diagram });
    Object.assign(p, out);
  }
  for (const d of DIAGRAMS) {
    if (!drawn.has(d)) throw new BuildError(`site/lib/diagrams.mjs: the diagram "${d.name}" draws ASCII art from ${d.source}, and no page has that art any more. Redraw it from the new art and copy the art into its entry.`);
  }

  // every error code has its entry on the troubleshooting page
  const trouble = bySlug.get('guides/troubleshooting');
  if (trouble) {
    const have = new Set(trouble.sections.map((s) => s.title));
    const missing = errorCodes.filter((c) => !have.has(c));
    if (missing.length > 0) throw new BuildError(`${trouble.source}: no entry for ${missing.join(', ')}. The page lists every code of the specification.`);
  }

  // ── 5. navigation ──
  const nav = site.sections.map((s) => ({ ...s, pages: pages.filter((p) => p.section === s.id && !p.hidden).sort((a, b) => a.order - b.order || a.navTitle.localeCompare(b.navTitle)) }));
  const ordered = nav.flatMap((s) => s.pages);
  const neighbours = (p) => {
    const i = ordered.indexOf(p);
    if (i !== -1) return { prev: ordered[i - 1], next: ordered[i + 1] };
    const siblings = pages.filter((x) => x.parent === p.parent && x.hidden).sort((a, b) => a.navTitle.localeCompare(b.navTitle));
    const k = siblings.indexOf(p);
    return { prev: siblings[k - 1] ?? p.parent, next: siblings[k + 1] };
  };

  // ── 6. write ──
  rmSync(dist, { recursive: true, force: true });
  const out = (path, data) => write(join(dist, path), data);

  for (const p of pages) {
    const navKey = p.slug === 'specification' ? 'spec' : p.slug === 'security-model' ? 'security' : 'wiki';
    out(p.path, docPage({ site, page: { ...p, navKey }, nav, root: rootPrefix(p.path), ...neighbours(p) }));
    out(p.mdPath, `# ${p.title}\n\n${p.description ? `> ${p.description}\n\n` : ''}${rewriteMdLinks(p.markdown, p).trim()}\n`);
    if (p.rawCopy) copy(repo(p.rawCopy.from), join(dist, p.rawCopy.to));
  }

  const published = pages.filter((p) => !p.draft);
  const wikiHome = {
    path: 'wiki/index.html',
    title: 'Wiki',
    description: 'The Reins wiki: getting started, the concepts behind the protocol, guides, reference, notes for implementers and the community pages.',
  };
  out(wikiHome.path, wikiIndex({ site, page: wikiHome, nav, root: '../', stats: { pages: published.length } }));

  // page bodies written as HTML, with {{tokens}} the build fills in
  const partial = (name, page) => {
    const source = `site/src/pages/${name}`;
    const root = rootPrefix(page.path);
    const fake = { source, path: page.path, mdPath: page.path };
    const md = (text) => render(text, { resolveLink: (href) => resolveLink(href, fake), resolveImage: (src) => resolveImage(src, fake) }).html;
    const attrsOf = (rest) => Object.fromEntries([...rest.matchAll(/([a-z]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    return read(join(here, 'src/pages', name)).replace(/\{\{([a-z]+)((?:\s+[a-z]+="[^"]*")*)\s*\}\}/g, (whole, token, rest) => {
      const a = attrsOf(rest);
      switch (token) {
        case 'root':
          return root;
        case 'repo':
          return esc(site.repo);
        case 'logo':
          return LOGO;
        case 'icon':
          if (!ICONS[a.name]) throw new BuildError(`${source}: unknown icon ${a.name}`);
          return ICONS[a.name];
        case 'fact':
          if (!(a.name in facts)) throw new BuildError(`${source}: unknown fact ${a.name}`);
          return esc(facts[a.name]);
        case 'media':
          return root + media(a.src, source);
        case 'img': {
          const to = media(a.src, source);
          const size = imageSize(repo(a.src));
          if (!size) throw new BuildError(`${source}: cannot read the size of ${a.src}`);
          const attrs = `alt="${a.alt ?? ''}" width="${size.width}" height="${size.height}"${a.class ? ` class="${a.class}"` : ''}${a.loading === 'eager' ? '' : ' loading="lazy"'} decoding="async"`;
          const text = a.src.endsWith('.svg') ? read(repo(a.src)) : '';
          if (!isAnimated(text)) return `<img src="${root}${to}" ${attrs}>`;
          // an animated picture comes with a still for people who asked for less motion
          const still = to.replace(/\.svg$/, '-still.svg');
          assets.set(still, { text: freeze(text, Number(a.still ?? 0.3)) });
          return `<picture><source media="(prefers-reduced-motion: reduce)" srcset="${root}${still}"><img src="${root}${to}" ${attrs}></picture>`;
        }
        case 'code': {
          const text = read(repo(a.file));
          const c = nthCode(a.under ? sectionUnder(text, a.under, a.file) : text, Number(a.n ?? 1), a.file);
          if (a.has !== undefined && !c.code.includes(a.has)) throw new BuildError(`${source}: code block ${a.n ?? 1} under "${a.under}" of ${a.file} does not hold "${a.has}" any more`);
          return md(`\`\`\`\`${a.lang ?? c.lang}\n${c.code}\n\`\`\`\``);
        }
        case 'table': {
          const text = read(repo(a.file));
          const table = nthTable(a.under ? sectionUnder(text, a.under, a.file) : text, Number(a.n ?? 1), a.file);
          // has="...": the table picked by its number must still be the one that was meant
          if (a.has !== undefined && !table.includes(a.has)) throw new BuildError(`${source}: table ${a.n ?? 1} under "${a.under}" of ${a.file} does not hold "${a.has}" any more`);
          return md(table);
        }
        default:
          throw new BuildError(`${source}: unknown token ${whole}`);
      }
    });
  };

  const home = { path: 'index.html', title: site.name, description: site.description, bodyClass: 'page-home', navKey: 'home' };
  out(home.path, layout({ site, page: home, root: './', content: partial('index.html', home) }));

  const playground = {
    path: 'playground.html',
    title: 'Playground',
    description:
      'Drive a small web app with Reins right in this tab: the real driver, broker and agent SDK over in-memory links, with a live view of every reins.v1 frame and a console for your own requests.',
    bodyClass: 'page-playground',
    navKey: 'playground',
  };
  out(playground.path, layout({ site, page: playground, root: './', content: partial('playground.html', playground), scripts: ['assets/playground/main.js'] }));

  const missing = { path: '404.html', title: 'Page not found', description: 'This address has no page on the Reins site.' };
  out(missing.path, notFound({ site, page: missing }));

  // ── 7. assets ──
  for (const f of walk(join(here, 'src/assets'))) copy(join(here, 'src/assets', f), join(dist, 'assets', f));
  // The bundle without its source map or the comment that names it: the map's sourcesContent
  // is the TypeScript of every package. The check in step 9 refuses a map in dist/.
  out('assets/reins/reins.js', bundle.replace(/\n\/\/# sourceMappingURL=\S*\s*$/, '\n'));
  // The page code for any tab, byte for byte: loaders that name this address pin its hash.
  copy(tabBundle, join(dist, site.tab.path));
  for (const f of site.playground.kiosk) copy(repo(f), join(dist, 'assets/kiosk', posix.basename(f)));
  for (const [to, a] of assets) {
    if (a.text !== undefined) out(to, a.text);
    else copy(a.from, join(dist, to));
  }

  // ── 8. search index, sitemap, robots, the files for agents, hosting files ──
  const abs = (path) => `${site.url}${site.base}${path}`;
  const index = [];
  for (const p of published) {
    for (const s of p.sections) {
      if (s.text === '' && s.id !== '') continue;
      index.push({ u: `${p.path}${s.id ? `#${s.id}` : ''}`, p: p.title, s: p.sectionTitle, h: s.title, x: s.id === '' ? `${p.description} ${s.text}` : s.text });
    }
  }
  index.push({ u: 'playground.html', p: 'Playground', s: 'Site', h: '', x: playground.description });
  out('search-index.json', JSON.stringify(index));

  const urls = ['', 'playground.html', 'wiki/index.html', ...published.map((p) => p.path)];
  out('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${esc(abs(u))}</loc></url>`).join('\n')}\n</urlset>\n`);
  out('robots.txt', `User-agent: *\nAllow: /\n\nSitemap: ${abs('sitemap.xml')}\n`);

  const llms = [`# ${site.name}`, '', `> ${site.description}`, '', fillFacts(read(join(here, 'src/llms-intro.md')), 'src/llms-intro.md').trim(), ''];
  for (const s of nav) {
    const list = s.pages.filter((p) => !p.draft);
    if (list.length === 0) continue;
    llms.push(`## ${s.title}`, '', ...list.map((p) => `- [${p.navTitle}](${abs(p.mdPath)}): ${p.description}`), '');
  }
  llms.push('## Test vectors', '', ...published.filter((p) => p.hidden).map((p) => `- [${p.navTitle}](${abs(p.mdPath)}): ${p.title}`), '');
  llms.push('## Optional', '', `- [Everything in one file](${abs('llms-full.txt')}): every page above as plain text, the specification and the security model included`, `- [Playground](${abs('playground.html')}): the protocol running in a browser tab, with a live frame inspector`, '');
  out('llms.txt', llms.join('\n'));

  const full = [`# ${site.name}: the documentation in one file`, '', `> ${site.description}`, '', `Source: ${abs('')}. Built from ${site.repo}. Each part below is one page; its address is given under its title.`, ''];
  for (const p of [...ordered.filter((x) => !x.draft), ...published.filter((x) => x.hidden)]) {
    full.push('', '---', '', `# ${p.title}`, '', `Page: ${abs(p.path)}`, `Section: ${p.sectionTitle}`, '', p.description ? `> ${p.description}\n` : '', rewriteMdLinks(p.markdown, p).trim(), '');
  }
  out('llms-full.txt', full.join('\n'));

  copy(join(here, 'CNAME'), join(dist, 'CNAME'));
  out('.nojekyll', '');

  // ── 9. check what was written ──
  const report = checkSite(dist, { site, repoRoot });
  if (report.errors.length > 0) {
    throw new BuildError(`the build has ${plural(report.errors.length, 'problem')}:\n${report.errors.map((e) => `  - ${e}`).join('\n')}`);
  }

  const drafts = pages.filter((p) => p.draft).length;
  console.log(
    [
      `site/dist: ${plural(report.pages, 'page')} (${published.length} in the wiki), ${report.files} files, ${(report.size / 1e6).toFixed(1)} MB`,
      `links: ${report.internal} internal and ${report.anchors} anchors checked, ${report.external.length} to other sites (not fetched)`,
      `facts: ${facts.requirements} requirements, ${facts.vectorFiles} vector files, ${facts.errorCodes} error codes, kit bundle ${facts.bundleKit}`,
      withDrafts ? `drafts: ${drafts} included (preview only, do not publish this build)` : 'drafts: not included',
      `done in ${((Date.now() - started) / 1000).toFixed(1)} s`,
    ].join('\n'),
  );
}

try {
  await build();
} catch (e) {
  if (!(e instanceof BuildError)) throw e;
  console.error(`site build failed: ${e.message}`);
  process.exit(1);
}
