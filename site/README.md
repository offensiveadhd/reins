# The Reins website

The public site for Reins: a landing page, a wiki and a playground, meant for
`reins.offensiveadhd.com` on GitHub Pages. It is a static site built by one script,
`build.mjs`. No framework, no client-side rendering of content, no request to any other
host.

- [Build and preview](#build-and-preview)
- [What is here](#what-is-here)
- [How the build works](#how-the-build-works)
- [Add or change a wiki page](#add-or-change-a-wiki-page)
- [The playground](#the-playground)
- [What the build refuses](#what-the-build-refuses)
- [Going live](#going-live)

## Build and preview

The site is built from this folder and from the rest of the repository: the specification,
the security model, the conformance suite, the README and the built package. So the
repository is built first.

```bash
npm ci                # in the repository root: installs and builds dist/, which the playground runs
cd site
npm ci                # the site's one dependency, a Markdown renderer
npm run build         # writes site/dist and checks it
npm run preview       # serves site/dist on http://127.0.0.1:4173
```

`node site/build.mjs` from the repository root does the same as `npm run build`.
Open the pages through the preview server, not from disk: they use ES modules.

| Command | What it does |
|---|---|
| `npm run build` | The site as it is published. |
| `npm run build:drafts` | Also the pages whose front matter says `draft: true`. For previewing only. |
| `npm run preview` | Serves `dist/` on loopback. `-- --port 8080` picks a port, `-- --base /reins/` serves it under a subfolder. |
| `npm run verify` | Drives the built site in headless Chrome: every kind of page, both themes, a narrow screen, and the playground end to end, with the panel, the chat, a second agent, keys at a prompt, a card taller than the window and what stays on the next grant. `-- --only playground` or `-- --only pages` runs one half, `-- --shots <folder>` saves screenshots. Needs Chrome and `puppeteer-core` (see the top of `tools/verify.mjs`). |
| `npm run social-card` | Renders `src/social-card.html` to `src/assets/social-card.png`. Needs the same two. |

`site/` is not one of the repository's npm workspaces. It has its own `package.json` and
lock file, and the root `npm ci`, build and tests do not touch it.

## What is here

```
build.mjs            the build
site.config.mjs      the site's address, the wiki's sections, which repository files become pages
lib/                 the parts of the build: Markdown, includes, generated pages, templates, checks
wiki/                the wiki, as Markdown with front matter: one folder per section
src/pages/           the bodies of the home page and the playground, as HTML with {{tokens}}
src/assets/          styles, scripts and images, copied to dist/assets as they are
src/assets/playground/   the playground's scripts
src/llms-intro.md    the paragraph at the top of llms.txt
src/social-card.html the source of the link-preview image
tools/               the preview server, the browser check, the social card renderer
CNAME                the custom domain, copied into dist
dist/                the built site (ignored by git)
```

## How the build works

`build.mjs` runs these steps and fetches nothing:

1. **Checks what it needs.** `dist/bundle/reins.js` and `dist/core` must exist (run `npm ci`
   in the root), the bundle must export what the playground imports, and the demo app's
   logic and its chat script must export what the playground uses and import nothing.
2. **Counts facts.** Numbers are read from the repository, and pages use them as
   `{{fact name="requirements"}}`, so no page states such a number by hand: `requirements`,
   `requirementTests`, `vectorFiles`, `errorCodes`, `methods`, `scopes`, `levels`,
   `mcpTools` (the rows of the tool table in the specification), `commands` (the `bin`
   entries of `package.json`), `securityRules`, `threats` (the rows of the threat table)
   `bundleKit` (the size of the bundle), and `protocol`, `versions` and `package`: the
   protocol version the built package speaks (`PROTOCOL_VERSION`), the versions it lists
   in `challenge.v` (`SUPPORTED_VERSIONS`), and its package version. The footer and the
   home page take them from there too, so a new version changes no page by hand.
3. **Collects pages.**
   - every `wiki/<section>/<page>.md`;
   - the canonical documents, rendered from their real files and listed in
     `site.config.mjs`: `docs/SPEC.md`, `docs/SECURITY.md`, `docs/CHAT.md`,
     `docs/ELECTRON.md`, `docs/TAB.md`, `conformance/README.md`, `CHANGELOG.md`, and the READMEs of
     `integrations/claude-code`, `integrations/chat-serve` and `integrations/hermes-desktop`.
     A link to one of these files from any page becomes a link to its page on the site;
   - one page per file in `conformance/vectors/`, generated from the JSON.
4. **Expands includes.** A line like `<!-- @table file="docs/SPEC.md" under="9. Methods" n="1" -->`
   is replaced by that table from that file. See the list below.
5. **Renders Markdown** to HTML: heading ids as GitHub makes them (so anchors written for
   the files on GitHub work on the site), a table of contents, code blocks with a copy
   button and build-time colouring, scrollable tables, callouts, and
   [diagrams](#diagrams) in place of the ASCII art they draw. Links between Markdown
   files become links between pages; links to other files in the repository become links
   to GitHub. A link to a file that does not exist stops the build.
6. **Writes** every page as HTML and as Markdown (`page.html` and `page.md`), the wiki's
   front page, the home page, the playground and `404.html`.
7. **Copies assets**: `src/assets`, the Reins bundle (without its source map, whose
   `sourcesContent` is the TypeScript of every package), the demo app's logic, the page code
   for any tab (`dist/bundle/reins-tab.min.js`, published as `tab/reins-tab.js` for a loader
   to fetch), and the media the pages use from `docs/`. For an animated SVG it also writes a still, which pages
   offer under `prefers-reduced-motion`.
8. **Writes the rest**: `search-index.json`, `sitemap.xml`, `robots.txt`, `llms.txt`,
   `llms-full.txt` (every page as plain text in one file), `CNAME`, `.nojekyll`.
9. **Checks `dist/`** and fails on any problem: see [What the build refuses](#what-the-build-refuses).

### Includes

A wiki page takes text from the repository at build time instead of copying it. Each
include is a line of its own and reads as a comment on GitHub.

| Include | Becomes |
|---|---|
| `<!-- @table file="docs/SPEC.md" under="9. Methods" n="1" has="chat.say" -->` | The n-th table under that heading of that file. |
| `<!-- @code file="README.md" under="Install" n="1" has="npm install" -->` | The n-th code block under that heading. |
| `<!-- @section file="CHANGELOG.md" under="0.2.0" level="3" has="E_WAITING" -->` | Everything under that heading, without the heading. `level` moves its own headings so that the highest becomes that level. |
| `<!-- @cli name="reins-hub" -->` | What the built command prints for `--help`. Also `reins`, `reins-mcp`, `reins-tools`, `reins-electron`, `reins-tab`. |
| `<!-- @tabloader -->` | The loader for the page code this site publishes at `tab/reins-tab.js`, pinned to the hash of the file the build copied. `form="tag"` and `form="bookmarklet"` give its other two forms. |
| `<!-- @presets -->`, `<!-- @rates -->` | The three policy profiles, from `POLICY_PRESETS` of the built package. |
| `<!-- @bundles -->` | The files in `dist/bundle` with their sizes in this build. |
| `<!-- @errors -->`, `<!-- @limits -->` | Tables from `conformance/vectors/errors.json` and `limits.json`. |
| `<!-- @vectors -->`, `<!-- @requirements -->` | The list of vector files, and the requirements index. |
| `<!-- @csp -->` | The Content Security Policy the site's pages carry. |

`under` is the heading's text, with or without its section number. If the heading, the
table or the code block is gone, the build stops and says so: that is the point.

### Diagrams

A block of ASCII art in a source file can be drawn properly on the site. `lib/diagrams.mjs`
holds, for each drawing, a copy of the art and the HTML that replaces it; the styles are
under "diagrams" in `src/assets/site.css`. A code block whose text is exactly that art,
on any page and through any include, is shown as the drawing. The source keeps its art,
so GitHub, the Markdown copies, the search index and `llms.txt` still show it.

At present one block is drawn: the roles of section 2 of the specification, which the
pages "What is Reins" and "Roles and trust" include too. When the art in the source changes, nothing matches
and the build stops: redraw the entry from the new art and copy the art into it.

A table or a code block is picked by its number, so a new one inserted above it would
silently change which one a page shows. `has="..."` guards against that: the build stops
unless the included text still contains that string. Give every include one, with a word
that only the intended table or block has. The same works in the `{{table ...}}` and
`{{code ...}}` tokens of `src/pages/*.html`.

## Add or change a wiki page

A page is `wiki/<section>/<name>.md`. The sections are the folders: `start`, `concepts`,
`guides`, `reference`, `implementers`, `community` (their titles and order are in
`site.config.mjs`). The file starts with front matter:

```
---
title: The title of the page
description: One sentence. It is shown under the title, in search results and in link previews.
order: 45
---
```

- `title` and `description` are required. The text starts at `##` headings.
- `order` is required: a number that places the page in its section.
- `nav` is a shorter title for the sidebar.
- `draft: true` keeps the page out of the published site, its navigation, search, sitemap
  and `llms.txt`. A published page cannot link to a draft.

Front matter is `key: value` lines only. Put a title that contains a colon in quotes.

Writing rules:

- **State only what the sources say**: the specification, the security model, the README,
  the conformance suite, the code. Do not add features, numbers or dates. Where the README
  says something is untested, say the same.
- **Include, do not copy**, tables and code that exist in the canonical files.
- **Links.** To another wiki page: a relative path to its `.md` file,
  `[Consent](../concepts/consent.md)`. To a file in the repository: from the root,
  `[section 5](/docs/SPEC.md#5-handshake-and-authentication)`. To the playground or the
  home page: the full address, `https://reins.offensiveadhd.com/playground.html`; the
  build turns it into a relative link. All three also work when the file is read on GitHub.
- **Images** come from the repository: `![alt text](/docs/demo/1-attach-consent.jpg)`.
  The build copies the file and writes its size into the page.
- **No raw HTML**: it is shown as text. Callouts are GitHub's: a block quote that starts
  with `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]`.
- The troubleshooting page has a heading for every error code of the protocol. The build
  checks that against `conformance/vectors/errors.json`.

No page is a draft at present. Some guides are not files in `wiki/` at all: "Chat from a
Claude Code subagent", "Serve chat from any command-line agent" and "The Hermes Desktop
plugin" are the READMEs under `integrations/`, shown where `site.config.mjs` places them.
Change those files, not a copy.

## The playground

`playground.html` runs Reins in the in-tab shape: the real `dist/bundle/reins.js`, copied
by the build to `dist/assets/reins/`, with the demo app's own logic, action definitions and
scripted chat answers (`examples/kiosk/public/app.js`, `actions.js` and `chat-script.js`).
It uses the bundle's documented exports only: `Broker`, `ReinsError`, `connect`,
`createDriver`, `linkPair`, `randomToken`, and `memoryAudit` when it is there.

The scripted assistant (`assistant.js`) makes its tour and then stays attached, answering
in the Chat tab with the demo's script until the person types "stop" or presses "Send it
away". No model is involved. The panel, its tabs and the prompts are the driver's own: the
playground adds nothing to them and cannot reach into them, which is why `tools/verify.mjs`
finds their controls through the accessibility tree and presses them with real mouse and
keyboard input.

The protocol inspector does not fake frames. Each in-memory link is cut in two and a relay
passes every message on unchanged, noting it (`src/assets/playground/tap.js`). A frame is
parsed from what crossed, following the wire format of the specification
(`frames.js`).

After a change to the package: run `npm ci` or `npm run build` in the repository root, then
build the site again. Nothing is vendored into `site/`.

## What the build refuses

The last step reads `dist/` and stops the build on:

- a dead internal link, a dead anchor, or a link to a repository file that does not exist;
- a resource (script, style, image, video, font) from another host;
- an inline script, an inline style, a `style` attribute or an inline event handler, all of
  which the site's Content Security Policy would block;
- a script that imports a file that is not in the build, or uses `eval`;
- a source map, or a script or style sheet that names one in a `sourceMappingURL` comment;
- a page without exactly one `<h1>`, a title, a description, or the target of the skip link;
- an image without alt text, or without a width and a height.

Every page carries this policy in a `<meta>` element:

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self';
font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'
```

GitHub Pages cannot send response headers, so `frame-ancestors` cannot be set there. The
playground does not depend on it: the Reins driver refuses to connect inside a frame.

Relative URLs are used everywhere, so `dist/` works at a domain root and in a subfolder.
The one exception is `404.html`, which a host serves at any depth: it links from the site
base. For a subfolder, build with `SITE_BASE=/folder/` (and `SITE_URL` for the host), and
preview it with `npm run preview -- --base /folder/`. In Git Bash on Windows, set
`MSYS_NO_PATHCONV=1` first, or the shell rewrites `/folder/` into a Windows path.

## Going live

There are two ways, and which one applies depends on whether this repository is public.

### While this repository is private: a public repository that holds the build

GitHub Pages serves a private repository only on a paid plan. Until then the site is
published the way `lets.offensiveadhd.com` is: the built files sit at the root of the
`main` branch of a public repository, `offensiveadhd/reins-site`, and Pages serves that
branch.

```sh
cd site
npm run build
npm run publish-site -- --dry-run   # what would change
npm run publish-site                # commit and push the build to offensiveadhd/reins-site
```

`tools/publish.mjs` fetches the target into a temporary folder, replaces what is there with
`dist/`, commits and pushes. It changes nothing in this repository and needs only git and
push access to the target. Run it again after any change the site shows.

Set up once, by the owner: a public repository `offensiveadhd/reins-site`, Settings, Pages,
Source: **Deploy from a branch**, `main`, `/`; the custom domain comes from the `CNAME` file
the build writes; and a DNS `CNAME` record for `reins` that points to
`offensiveadhd.github.io`. Enforce HTTPS once GitHub has issued the certificate.

While the repository is private, the "Edit this page on GitHub" links and the links into
the source only work for people who can see it, and the `deploy` job of
`.github/workflows/pages.yml` is skipped (the `build` job still runs and checks the site).

### Once this repository is public: GitHub Actions

1. **Merge** `site/` and `.github/workflows/pages.yml` into `main`.
2. **Take the custom domain off `offensiveadhd/reins-site`** (or archive it): one domain
   belongs to one Pages site.
3. **Turn Pages on**: repository Settings, Pages, Build and deployment, Source: **GitHub
   Actions**.
4. **Set the custom domain**: in the same place, Custom domain: `reins.offensiveadhd.com`.
   `site/CNAME` already holds the name, and the build copies it into the artifact.
5. **DNS**: at the DNS provider of `offensiveadhd.com`, add a `CNAME` record for `reins`
   that points to `offensiveadhd.github.io`.
6. **Run the workflow**: Actions, "Pages", Run workflow (or push a change under `site/`,
   `docs/` or `conformance/` to `main`).
7. **Enforce HTTPS** in the Pages settings, once GitHub has issued the certificate.
8. **Check** `https://reins.offensiveadhd.com/`, the playground, and `/sitemap.xml`.

The workflow builds the package and the site and deploys `site/dist`. It runs on pushes to
`main` that touch `site/**`, `docs/**`, `conformance/**` or `integrations/**`, and on manual
dispatch. A change to the README, the examples or the packages alone does not start it,
although the site takes text, the demo's scripts and the bundle from them: run it by hand
after such a change.

The build also writes `.nojekyll` into `dist/`. A deployment through GitHub Actions never
runs Jekyll and leaves hidden files out of the artifact, so the file matters for the first
way, where Pages serves a branch.
