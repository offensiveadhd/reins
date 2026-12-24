---
title: Contributing
description: How to work on Reins. Building and testing the repository, what its checks expect of a change, and how to add or fix a page of this wiki with an ordinary pull request.
order: 10
---

## The repository

Reins is developed in one repository, [offensiveadhd/reins](https://github.com/offensiveadhd/reins), under the Apache-2.0 licence.

<!-- @table file="README.md" under="Develop" n="1" has="packages/core" -->

This site lives in `site/`, apart from the npm workspaces.

## Build and test

Node 22 or newer.

<!-- @code file="README.md" under="Develop" n="1" has="npm run test:conformance" -->

CI runs the build, `test:package`, `test:conformance` and `npm test` on Ubuntu and Windows. The opt-in checks are run by hand. Tests run against the package sources, so no build is needed before `npm test`.

## What the checks expect of a change

The repository is strict about a few things, and a pull request passes more easily if you know them.

- **The specification and the wire types move together.** `docs/SPEC.md` describes the behaviour and `packages/core/src/protocol.ts` holds the wire types. If the two ever disagree, fix both in one change.
- **Every normative sentence has a test.** A meta-test in `conformance/` fails when a MUST, MUST NOT or SHALL sentence in the specification has no entry in `conformance/requirements.json`, or when an entry names a test that does not exist. A change to the specification comes with its requirement and its test.
- **The vectors are regenerated, not edited.** `node conformance/tools/make-vectors.mjs --check` exits 1 if a vector file would change.
- **The published package is tested as installed.** `npm run test:package` packs the package, installs it into an empty project, imports it and type-checks against it. The commands the README hands out are run against the installed tarball.
- **Security fixes come with a regression test.**
- **A real Electron is opt-in.** `npm run test:electron` runs the Electron checks after `npm install` in `examples/electron`. It is not part of `npm test`, and the repository never installs Electron by itself. `npm run test:tab`, which runs the extension, pasted code and loaders in a Chromium it finds on the machine, is opt-in as well.

A change to the wire format is a protocol change: see [How to propose a protocol change](protocol-changes.md).

## This wiki

Every page of the wiki that is not one of the canonical documents is a Markdown file under [`site/wiki/`](/site/wiki), in the folder of its section. Each page has an "Edit this page on GitHub" link at the bottom. A pull request that changes the file changes the page.

### Add a page

Create `site/wiki/<section>/<name>.md`. The sections are `start`, `concepts`, `guides`, `reference`, `implementers` and `community`. The file starts with front matter:

```text
---
title: The title of the page
description: One sentence that says what the page is for. It is shown under the title, in search results and in link previews.
order: 45
---
```

| Field | Meaning |
|---|---|
| `title` | The page's heading. The text starts at `##` headings. |
| `description` | One sentence. Required. |
| `order` | A number that places the page in its section's list. Required. |
| `nav` | A shorter title for the sidebar. Optional. |
| `draft` | `true` keeps the page out of the published site, its navigation, search and sitemap. Optional. |

### Write it

- Link to another wiki page with a relative path to its `.md` file: `[Consent](../concepts/consent.md)`. Link to the canonical documents from the repository root: `[section 5](/docs/SPEC.md#5-handshake-and-authentication)`. Both forms also work when the file is read on GitHub.
- **State only what the sources say.** Every technical statement, command and number on this site comes from the specification, the security model, the README, the conformance suite or the code. Where the README says something is untested, say the same.
- **Do not copy a table or a code sample out of the canonical files.** Include it, and the build takes it from the real file every time:

```text
<!-- @table file="docs/SPEC.md" under="9. Methods" n="1" has="chat.say" -->
<!-- @code file="README.md" under="Make an app drivable" n="1" has="createDriver" -->
<!-- @cli name="reins-hub" -->
```

The wiki pages on chat, Electron, any tab, WebMCP tools, the safeguards and the comparison lean on `docs/CHAT.md`, `docs/ELECTRON.md`, `docs/TAB.md`, `docs/WEBMCP.md`, `docs/SAFEGUARDS.md`, `docs/COMPARISON.md` and the READMEs under `integrations/`, which the site also renders in full. Change the text there and the site follows.

- Raw HTML in Markdown is not rendered. Callouts are GitHub's: a block quote that starts with `[!NOTE]`, `[!TIP]` or `[!WARNING]`.

### Build it

```bash
npm ci                    # in the repository root: builds the package the playground runs
cd site
npm ci
npm run build             # writes site/dist and checks every link and anchor
npm run preview           # serves site/dist on http://127.0.0.1:4173
```

The build fails on a dead link or anchor, on a resource from another host, and on anything the site's Content Security Policy would block. [`site/README.md`](/site/README.md) has the details.

## Reporting problems

- A bug or an unclear page: an issue in the repository.
- A suspected vulnerability: not in a public issue. See [Reporting a vulnerability](vulnerability-disclosure.md).
