// Diagrams drawn for the site in place of ASCII art.
//
// A canonical document keeps its ASCII art: that is what GitHub, the Markdown copies of the
// pages, the search index and llms.txt show. On the site, a code block whose text is exactly
// the `ascii` of an entry below is drawn as that entry's HTML instead, with the styles under
// "diagrams" in src/assets/site.css. Nothing else about the page changes.
//
// The match is exact on purpose. When the art in the source changes, no block matches any
// more and the build stops: redraw the entry from the new art, and copy the art into it.
// So a drawing cannot drift from the text it stands for.
import { esc } from './util.mjs';

const glyph = (body) =>
  `<svg class="arch-glyph" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

const GLYPHS = {
  // the agent's cursor, as in the site's mark
  agent: glyph('<path d="M6.5 3.5v14.6l3.9-3.5 2.7 5.9 2.6-1.2-2.7-5.8h5.3z" fill="currentColor" stroke-width="1.3"/>'),
  // a broker: one node that every peer connects to
  hub: glyph('<circle cx="12" cy="12" r="3"/><circle cx="12" cy="3.8" r="1.6"/><circle cx="12" cy="20.2" r="1.6"/><circle cx="3.8" cy="12" r="1.6"/><circle cx="20.2" cy="12" r="1.6"/><path d="M12 5.4V9M12 15v3.6M5.4 12H9M15 12h3.6"/>'),
  // a browser window
  tab: glyph('<rect x="3" y="4.5" width="18" height="15" rx="2.6"/><path d="M3 9.2h18"/><path d="M6.2 6.9h.01M8.8 6.9h.01M11.4 6.9h.01"/>'),
};

/** One role: where it runs, what runs there (or the alternative), and what that does. */
function node({ glyph, where, tag, name, alt, duties, hub }) {
  return (
    `<li class="arch-node${hub ? ' arch-hub' : ''}">` +
    `<span class="arch-icon">${GLYPHS[glyph]}</span>` +
    `<p class="arch-where">${esc(where)}${tag ? ` <span class="arch-tag">${esc(tag)}</span>` : ''}</p>` +
    `<p class="arch-name">${esc(name)}</p>` +
    (alt ? `<p class="arch-alt"><span class="arch-or">or</span> ${esc(alt)}</p>` : '') +
    (duties ? `<ul class="arch-duties">${duties.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : '') +
    '</li>'
  );
}

/** A connection both ways: the protocol over it, and what carries it. */
function link(protocol, carrier) {
  return (
    '<li class="arch-link">' +
    `<span class="arch-proto">${esc(protocol)}</span><span class="sr-only">, both ways, over</span>` +
    '<span class="arch-wire" aria-hidden="true"><i></i><i></i></span>' +
    `<span class="arch-via">${esc(carrier)}</span>` +
    '</li>'
  );
}

export const DIAGRAMS = [
  {
    name: 'roles',
    source: 'docs/SPEC.md, section 2. Roles',
    ascii: String.raw`
  agent harness                 hub (loopback)                  browser tab
 ┌──────────────┐   reins.v1   ┌──────────────┐   reins.v1   ┌────────────────┐
 │ agent SDK    │◄────────────►│ broker       │◄────────────►│ driver         │
 │ or MCP tools │  ws / port   │ auth, grants │  ws / port   │ app actions,   │
 └──────────────┘              │ policy, audit│              │ UI tree, cursor│
                               └──────────────┘              └────────────────┘
`,
    html:
      '<figure class="arch">' +
      '<ol class="arch-flow" aria-label="The agent harness, the hub and the browser tab, from left to right">' +
      node({ glyph: 'agent', where: 'agent harness', name: 'agent SDK', alt: 'MCP tools' }) +
      link('reins.v1', 'ws / port') +
      node({ glyph: 'hub', where: 'hub', tag: 'loopback', name: 'broker', duties: ['auth', 'grants', 'policy', 'audit'], hub: true }) +
      link('reins.v1', 'ws / port') +
      node({ glyph: 'tab', where: 'browser tab', name: 'driver', duties: ['app actions', 'UI tree', 'cursor'] }) +
      '</ol>' +
      '</figure>\n',
  },
];

/** The text of a code block as the comparison sees it: no blank lines around it, no spaces at line ends. */
const normalize = (text) => text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');

const byArt = new Map(DIAGRAMS.map((d) => [normalize(d.ascii), d]));

/** The diagram drawn for this code block's text, or undefined. */
export const diagramFor = (code) => byArt.get(normalize(code));
