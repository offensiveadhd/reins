# Reins next to WebMCP, Claude in Chrome and others

## Which one to use

1. **You want Claude to work on websites you do not control, today.** Use Claude in Chrome. It
   is an extension for Google Chrome on Anthropic's paid plans, and its setup has no step for
   the website.
2. **You own a page and want the browser's own agent to find its functions.** Register WebMCP
   tools. The page needs no library and the person needs no hub, in a browser that has WebMCP.
3. **You own a page and it has to hold any agent to what the person approved.** Use Reins. The
   page asks, and a hub authenticates each agent, with a log where the hub keeps one
   (`--audit`). This costs a library in the page, and a hub when the agent is outside the browser.
4. **You own a page and want both.** Write the tools for WebMCP and
   [adopt them into Reins](WEBMCP.md#quick-start). Calls from the browser's own agent then still
   go past Reins.
5. **You are building the agent itself.** Look at [the other projects](#other-projects) first.
   Tracking of untrusted content, for one, reaches further inside an agent framework than it
   can from a page.

This page is written by the Reins project, so read it with that in mind. Every statement about
another project comes from its own documents, read on 24 December 2026 and listed under
[Sources](#sources). "Not described" is short for "not described in the documentation we read",
which leaves open that the feature exists.

## Side by side

| | WebMCP | Claude in Chrome | Reins |
|---|---|---|---|
| Who enforces consent | The agent or the browser, if it chooses to. The draft offers `effectHint` as help and says it "cannot define precise mitigation strategies" that agents must provide ([draft](https://webmachinelearning.github.io/webmcp/)) | The extension, by the mode the person picked: "Manually approve", "Automatically approve" or "Skip all approvals". Some actions ask in every mode, and some are prohibited ([permissions guide](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide)) | The page, and the hub with a policy of its own. Script in the page's own realm can defeat it ([limits](SECURITY.md#what-reins-does-not-protect-against)) |
| Who the caller is | Agent identity is left to other work: the draft points to a proposed Agentic Web Working Group ([draft](https://webmachinelearning.github.io/webmcp/)). Chrome's page says extensions can call tools through content scripts ([Chrome](https://developer.chrome.com/docs/ai/webmcp)) | Claude, in the browser of the person who installed it | Any agent with a credential of the hub, named on the page while attached. The name is that of the credential, or the agent's own claim where the credential has none |
| What the approval prompt shows | Not described. It is left to the agent or browser | In the classic side panel a plan with the sites and the approach. Elsewhere a choice such as "Allow this time only" or "Allow all for this website" ([permissions guide](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide)) | The agent, the action, every argument in full, and the preview and the matches with content others wrote where there are any |
| Preview of the effect | Not described. [Issue 198](https://github.com/webmachinelearning/webmcp/issues/198), open, proposes a hint whose value `review` asks for a preview or summary | The plan, before the work starts. A preview of what one action would change is not described | Yes, where the app wrote one. An approval is held to it. It is the app's word |
| Undo | Not described. [Issue 398](https://github.com/webmachinelearning/webmcp/issues/398), open, asks for a way to group the calls of one instruction so that an editor can undo them together | Not described | Yes, where the app wrote one, for 30 seconds by default. Call by call, with no grouping |
| Origin of argument values | `outputTrustHint` lets a tool say its output is untrusted. Tracing a value into a later call is not described ([draft](https://webmachinelearning.github.io/webmcp/)) | Not described for single values | Named on the card when the value is reused as it was written. A paraphrase is not found |
| Detection of a steered agent | The draft discusses prompt injection and puts the defence mainly with the agent's own security model ([draft](https://webmachinelearning.github.io/webmcp/)) | Classifiers screen incoming content and check each action, and a flagged action is blocked or paused. Anthropic says "The risk is not zero" ([safety guide](https://support.claude.com/en/articles/12902428-using-claude-in-chrome-safely)) | Decoy actions and canary codes the app plants. An agent that uses one is refused and, by default, loses its grant. Reins reads no content for signs of an attack |
| Standing permission and its limits | Not described | "Always allow actions on this site", for each site, revoked in the settings. Downloads, sensitive information and authorizations still ask. A limit by count or amount is not described ([permissions guide](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide)) | A rule for one action and one agent, with any arguments, until the agent leaves or for 15 minutes. More than 20 unasked runs in ten minutes ask again under `guarded`. There is no limit by amount |
| Audit record | Not described | A permission history in the settings, and saved side panel sessions ([permissions guide](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide), [safety guide](https://support.claude.com/en/articles/12902428-using-claude-in-chrome-safely)) | A hash-chained log on the person's machine, where the hub keeps one (`--audit`) |
| A page that offers nothing | Outside its scope: a page registers its tools | Works there: Claude reads, clicks and navigates in the tab ([get started](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome)) | [Any tab](TAB.md) can be handed over by extension or pasted code. One Allow then covers everything in that tab |
| Setup cost | For the page: register tools. For the person: a browser that has it, in origin trials in Chrome from Chrome 149 ([Chrome](https://developer.chrome.com/docs/ai/webmcp)) and in Edge ([Edge](https://developer.microsoft.com/en-us/microsoft-edge/origin-trials/trials/0b76fe60-b266-458e-a285-04e375c0c31a)) | Install from the Chrome Web Store and sign in with a paid plan ([get started](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome)) | A library in the page, or the extension or pasted code, and a hub when the agent is outside the browser. Installed from Git |
| Who is behind it | A W3C Community Group, with editors from Google and Microsoft ([draft](https://webmachinelearning.github.io/webmcp/)) | Anthropic | One project |
| Maturity | A Community Group draft that is "not a W3C Standard". Experimental support in React, Angular and Vue ([Chrome](https://developer.chrome.com/docs/ai/webmcp)) | A product on the Pro, Max, Ultra, Team and Enterprise plans, for Google Chrome only ([get started](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome)) | Protocol 0.2, before 1.0. The four safeguards are new, were run once in one Chromium by the project itself, without the decoy, and have had no independent review |

## Where the others are ahead

- **WebMCP** is part of the browser. A page needs no library and a person needs no hub, it has
  editors from Google and Microsoft, and three frameworks have experimental support. If browsers
  settle on it, pages will have one way to describe their functions to any browser's agent.
- **WebMCP is also working on the same questions.** The group agreed on 3 November 2026 that a
  way for a tool to ask the person is required, with the details open ([issue 165](https://github.com/webmachinelearning/webmcp/issues/165)).
  [Issue 364](https://github.com/webmachinelearning/webmcp/issues/364) proposes agent identity and approval thresholds by amount for commerce, and
  is labelled beyond the scope. [Pull request 333](https://github.com/webmachinelearning/webmcp/pull/333), open, adds non-normative advice for
  pages on limiting write tools and on refusing a write to a document that changed meanwhile.
- **Claude in Chrome** works on pages whose owners did nothing, comes from the company that
  trains the model, and checks content and actions with classifiers. Reins has no classifier. It
  also refuses whole categories, such as purchases and trades, whatever the person allows.
- **Reins** was run in Chromium and Electron by its own project only, and its newest parts have
  had no independent review.

## Other projects

Several of the ideas in the [safeguards](SAFEGUARDS.md) exist elsewhere, some of them in a
stronger form.

| Project | What it has | How it relates |
|---|---|---|
| [MCP tool annotations](https://modelcontextprotocol.io/specification/2026-07-28/schema) | `readOnlyHint`, `destructiveHint` and others. The specification calls all of them hints, and clients must treat them as untrusted unless the server is trusted | Asking the person is a SHOULD for the client ([tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)). Reins lets the page decide |
| [MCP elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) | A server asks the person for input through the client, as a form or a URL. The client must show which server asks, and offer to decline and to cancel | The question is shown by the client. In Reins the page shows it |
| [mcp4h](https://mcp4h.github.io/) | Proposals for MCP by one author, with no affiliation stated on the page. With `_meta.preview` a tool returns what it would do and applies nothing | The same idea as `act.preview`. Reins adds that an approval is held to the preview |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | Drives Chrome, Firefox, WebKit and Edge through accessibility snapshots. Its readme says it is "not a security boundary" | It covers more browsers and needs nothing from the page. A consent prompt is not described |
| [Microsoft Agent Framework, FIDES](https://learn.microsoft.com/en-us/agent-framework/agents/security) | Labels for trust and confidentiality on all content, carried through tool calls and checked before a tool runs. With `approval_on_violation` the person sees the tool and the label that caused the stop. Experimental, Python only | It reaches further than provenance in Reins: once untrusted content is in the context it counts, also after a paraphrase. It has to be built into the agent, while Reins works from the page with any agent |
| [AP2](https://ap2-protocol.org/ap2/payment_mandate/) | Payment mandates with an amount range, a total budget, and a recurrence with a number of uses. Published by Google | Reins has no limit by amount or budget. For payments AP2 is the closer fit |
| [HoneyMCP](https://github.com/barvhaim/HoneyMCP) | Decoy "ghost tools" in an MCP server. After a call to one, further calls fail, or get made-up data in a second mode | The same idea as a decoy action. Reins puts it in a page, ends the agent's grant by default, and adds a code planted in text |

## Limits of Reins to weigh

- The page needs the library, or a person who hands the tab over with the extension or pasted
  code. An agent outside the browser needs a hub on the same machine.
- The protocol is 0.2 and may change before 1.0. One project maintains it.
- Preview and undo are the app's word, and exist only where the app wrote them.
- Provenance finds verbatim reuse only, in content the app marked.
- A tripwire shows an agent that fell for it. An agent that trips none may have been steered all
  the same.
- A browser's own agent, an extension or any script that reaches the page another way is
  outside all of it.
- The safeguards are new. The project itself ran them once, in one Chromium, with a script as the
  assistant and the person's clicks played by automation. The decoy was not part of that run.
  Nobody has reviewed them independently. [What was run](SAFEGUARDS.md#what-was-run) has the
  details.

## Sources

All opened on 24 December 2026. The date in the last column is the one the source gives.

| Source | Its own date |
|---|---|
| [WebMCP draft](https://webmachinelearning.github.io/webmcp/) | 23 December 2026 |
| [WebMCP in Chrome's documentation](https://developer.chrome.com/docs/ai/webmcp) | updated 7 October 2026 |
| [WebMCP origin trial in Microsoft Edge](https://developer.microsoft.com/en-us/microsoft-edge/origin-trials/trials/0b76fe60-b266-458e-a285-04e375c0c31a) | none given; the trial ends 25 May 2027 |
| WebMCP issues [165](https://github.com/webmachinelearning/webmcp/issues/165), [198](https://github.com/webmachinelearning/webmcp/issues/198), [364](https://github.com/webmachinelearning/webmcp/issues/364) and [398](https://github.com/webmachinelearning/webmcp/issues/398), pull request [333](https://github.com/webmachinelearning/webmcp/pull/333) | all open when read |
| [Claude in Chrome permissions guide](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide) | 18 November 2026 |
| [Using Claude in Chrome safely](https://support.claude.com/en/articles/12902428-using-claude-in-chrome-safely) | "Updated yesterday" |
| [Get started with Claude in Chrome](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome) | "Updated today" |
| MCP specification: [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools), [schema](https://modelcontextprotocol.io/specification/2026-07-28/schema), [elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) | version 2026-07-28 |
| [mcp4h proposals](https://mcp4h.github.io/) | none given |
| [Playwright MCP readme](https://github.com/microsoft/playwright-mcp) | none noted |
| [Agent Security with FIDES](https://learn.microsoft.com/en-us/agent-framework/agents/security) | 18 December 2026 |
| [AP2 payment mandate](https://ap2-protocol.org/ap2/payment_mandate/) | none given |
| [HoneyMCP readme](https://github.com/barvhaim/HoneyMCP) | none noted |

What is said about Reins comes from the [specification](SPEC.md), the
[security model](SECURITY.md) and the code in this repository.
