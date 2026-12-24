// Everything the build needs to know about the site that is not content.
//
// SITE_URL and SITE_BASE let a preview build live somewhere else, for example
//   SITE_URL=https://example.github.io SITE_BASE=/reins/ node site/build.mjs
// Pages link to each other with relative URLs, so the same dist/ works at a domain root
// and in a subfolder. Only canonical URLs, the sitemap, llms.txt and 404.html (which a
// host serves at any depth) use the two values below.

const url = (process.env.SITE_URL ?? 'https://reins.offensiveadhd.com').replace(/\/+$/, '');
let base = process.env.SITE_BASE ?? '/';
if (!base.startsWith('/')) base = `/${base}`;
if (!base.endsWith('/')) base = `${base}/`;

export default {
  name: 'Reins',
  tagline: 'Let an AI agent drive your web app. You hold the reins.',
  description:
    'Reins is an open protocol, and a reference implementation, for letting an AI agent drive a web app that is running in a browser tab, under the control of the app and of the person using it.',
  url,
  base,
  /** The address wiki sources use when they link to a page of this site that is not a wiki page. */
  home: 'https://reins.offensiveadhd.com/',
  repo: 'https://github.com/offensiveadhd/reins',
  branch: 'main',
  license: 'Apache-2.0',

  /** The wiki's sections, in sidebar order. A page belongs to the section its folder names. */
  sections: [
    { id: 'start', title: 'Start', blurb: 'From nothing to a page an agent can drive.' },
    { id: 'concepts', title: 'Concepts', blurb: 'How the protocol works, one idea at a time: from the handshake to permission levels and chat.' },
    { id: 'guides', title: 'Guides', blurb: 'Deploying, annotating, safeguards, WebMCP tools, any tab, serving the chat, Electron, and fixing things.' },
    { id: 'reference', title: 'Reference', blurb: 'Methods, events, codes, fields, commands and the canonical documents.' },
    { id: 'implementers', title: 'Implementers', blurb: 'Writing another implementation and proving it conforms.' },
    { id: 'community', title: 'Community', blurb: 'Contributing, proposing changes, reporting problems.' },
  ],

  /**
   * Documents that live elsewhere in the repository and are rendered from their real files
   * at build time. They are never copied into site/: the site cannot drift from them.
   */
  canonical: [
    {
      source: 'docs/SPEC.md',
      section: 'reference',
      slug: 'specification',
      order: 80,
      navTitle: 'Specification',
      description: 'Reins Protocol 0.2 in full, with what a link on 0.1 leaves out: the normative text, rendered from docs/SPEC.md.',
    },
    {
      source: 'docs/SECURITY.md',
      section: 'reference',
      slug: 'security-model',
      order: 90,
      navTitle: 'Security model',
      description: 'Who can attack an agent-driven page, what stops them, and what Reins does not protect against. Rendered from docs/SECURITY.md.',
    },
    {
      source: 'docs/CHAT.md',
      section: 'reference',
      slug: 'chat-guide',
      order: 92,
      navTitle: 'The chat guide',
      description: 'How the chat behaves, how an agent uses it and how to serve it from a harness, in full. Rendered from docs/CHAT.md.',
    },
    {
      source: 'docs/ELECTRON.md',
      section: 'reference',
      slug: 'electron-guide',
      order: 94,
      navTitle: 'The Electron guide',
      description: 'Reins in Electron in full: building it in, origins, adopting an app, the two walk-throughs with Claude and Hermes, and what was tested. Rendered from docs/ELECTRON.md.',
    },
    {
      source: 'docs/TAB.md',
      section: 'reference',
      slug: 'tab-guide',
      order: 96,
      navTitle: 'The any-tab guide',
      description: 'Reins in a tab that was not built for it, in full: the browser extension, pasted code and loaders, what an agent can do there, and what was run in a real browser. Rendered from docs/TAB.md.',
    },
    {
      source: 'integrations/claude-code/README.md',
      section: 'guides',
      slug: 'chat-in-claude-code',
      order: 34,
      navTitle: 'Chat from a Claude Code subagent',
      description: 'A Claude Code subagent that serves the Chat tab of a page from inside the session that holds the grant. Rendered from integrations/claude-code/README.md.',
    },
    {
      source: 'integrations/chat-serve/README.md',
      section: 'guides',
      slug: 'chat-serve',
      order: 36,
      navTitle: 'Serve chat from any command-line agent',
      description: 'Answering the chat with any program, and what that hands to whoever is at the page: read the warnings first. Rendered from integrations/chat-serve/README.md.',
    },
    {
      source: 'integrations/hermes-desktop/README.md',
      section: 'guides',
      slug: 'hermes-desktop-plugin',
      order: 76,
      navTitle: 'The Hermes Desktop plugin',
      description: 'A Hermes Desktop plugin that makes the Hermes window a surface with three named actions. Run once in a live Hermes Desktop, on Windows. Rendered from integrations/hermes-desktop/README.md.',
    },
    {
      source: 'conformance/README.md',
      section: 'implementers',
      slug: 'conformance-suite',
      order: 20,
      navTitle: 'The conformance suite',
      description: 'What the conformance suite checks, how to run it and what it does not cover. Rendered from conformance/README.md.',
    },
    {
      source: 'docs/WEBMCP.md',
      section: 'reference',
      slug: 'webmcp-guide',
      order: 98,
      navTitle: 'The WebMCP guide',
      description: 'Reins and WebMCP in full: adopting the tools a page registered on document.modelContext, what each hint becomes, the two side by side, the API, and what was run. Rendered from docs/WEBMCP.md.',
    },
    {
      source: 'docs/SAFEGUARDS.md',
      section: 'reference',
      slug: 'safeguards-guide',
      order: 100,
      navTitle: 'The safeguards guide',
      description: 'Preview, provenance, undo and tripwires in full: the steps for the app, what the person and the agent see, the limits, one worked example, and what was run. Rendered from docs/SAFEGUARDS.md.',
    },
    {
      source: 'docs/COMPARISON.md',
      section: 'reference',
      slug: 'comparison-in-full',
      order: 102,
      navTitle: 'The comparison in full',
      description: 'Reins next to WebMCP, Claude in Chrome and other projects, with a source and a date for each statement. Rendered from docs/COMPARISON.md.',
    },
    {
      source: 'CHANGELOG.md',
      section: 'community',
      slug: 'changelog',
      order: 18,
      navTitle: 'Changelog',
      description: 'What changed in each version of the package and of the protocol it speaks. Rendered from CHANGELOG.md.',
    },
  ],

  /**
   * The page code for any tab (docs/TAB.md), published as it is in the built package so
   * that a loader can fetch it from this site. The address is part of what people paste:
   * it does not move.
   */
  tab: { bundle: 'dist/bundle/reins-tab.min.js', path: 'tab/reins-tab.js' },

  /** Files of the built package the playground runs. Copied from the repository at build time. */
  playground: {
    bundle: 'dist/bundle/reins.js',
    /** Names the playground imports from the bundle. The build fails if one is missing. */
    bundleExports: ['Broker', 'ReinsError', 'connect', 'createDriver', 'linkPair', 'randomToken'],
    kiosk: ['examples/kiosk/public/app.js', 'examples/kiosk/public/actions.js', 'examples/kiosk/data/sales.json', 'examples/kiosk/public/chat-script.js'],
    /** Names the playground's view uses from the demo app's logic. Checked the same way. */
    /** Names the playground uses from the demo's chat script. */
    chatScript: 'examples/kiosk/public/chat-script.js',
    chatScriptExports: ['serveChat', 'CHAT_HELP'],
    kioskExports: ['MENU', 'getState', 'getInsights', 'subscribe', 'addToCart', 'removeFromCart', 'setCustomer', 'submitOrder', 'refundOrder', 'resetSession', 'showInsights'],
  },
};
