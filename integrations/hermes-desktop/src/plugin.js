// Reins for Hermes Desktop: a desktop plugin that makes the Hermes window a Reins surface.
//
// An agent outside Hermes (Claude Code, for one) can then send Hermes a prompt and read the
// reply through declared actions, behind the Reins consent prompt, with the indicator, Pause
// and Stop in the Hermes window. See README.md next to this file.
//
// Written against the Desktop plugin SDK as documented in the Hermes repository
// (website/docs/developer-guide/desktop-plugin-sdk.md). It has NOT been run in a live
// Hermes: everything the SDK gives it is used defensively, so a missing piece turns an
// action into a refusal, not into a broken plugin.
//
// The loader accepts imports from `@hermes/plugin-sdk` and React only, so the build
// (`npm run build`, scripts/package.mjs) bundles the Reins driver into this file. The
// result, dist/hermes-desktop/reins/plugin.js, is one module with one import.
//
// Hermes is an agent that holds tools. So what this plugin lets another agent do in the
// Hermes window is kept to the declared actions, and the two that write ask the person:
//
//   - No `ui` scope, and nothing of the page is exposed (`exposure: 'none'`). An agent can
//     neither see nor press Hermes's own controls: not Send, and not the button with which
//     the person approves a tool call of Hermes. With clicks, one approved attach would be
//     worth every approval after it.
//   - `prompt.send` and `prompt.draft` are both `dangerous`. Under Strict, Ask and Auto
//     each call asks: Auto waives the question for sensitive actions, never for dangerous
//     ones. A draft sends nothing, but it puts an agent's words one Enter away from
//     Hermes, in the person's name.
//   - A prompt is approved on a card that shows all of it, or not at all: one too long for
//     a card (about 1,900 characters) is refused with E_TOO_LARGE.
//   - Only Bypass, or the person's own rule Allow for one of the two actions, lets prompts
//     through unasked. Both take a second press on a step that names the agent, and the
//     indicator shows it in red for as long as it holds. The README says what that means.
//   - The reply belongs to the agent whose prompt it answers. Another agent on the same
//     window, whatever it was granted, reads nothing of it.
//
// The person who drives Hermes from another window is not looking at this one. Four things
// are there for that, and none of them takes a decision out of the person's hands:
//
//   - The card on which the person lets the agent connect offers the rule Allow for
//     `prompt.send` as a box to tick ("without asking each time"), at the one moment they
//     are in the Hermes window anyway. It is the same rule they could set in the panel, with
//     the same second step, for fifteen minutes or until the agent disconnects, as they
//     choose there. Unticked, nothing changes. `prompt.draft` is not offered: a draft
//     nobody was asked about is the agent's words in the person's message box.
//   - A request nobody answered is not refused any more. After a minute, or when the person
//     presses Later, it waits in the panel for ten minutes; the agent is told that it waits
//     and that nothing ran, and repeats it with the ticket once the person approved it
//     there. An approval is good for that one request.
//   - Prompts that run without a question are counted: after five in ten minutes the next
//     one asks again, whatever waived the question. A prompt spends a turn of Hermes's
//     model and whatever Hermes does with it.
//   - While something waits for an answer and the Hermes window does not have the focus,
//     the plugin raises one desktop notification, with words of its own and nothing an
//     agent chose. It takes no focus and brings no window forward.
//
// Two conversations share the Hermes window once this runs, and they are not the same:
//   - Hermes's own: the person and Hermes. `prompt.send` writes into it, `reply.read` reads it.
//   - the Reins chat room: the Chat tab of the panel behind "AI connected", between the
//     person and the agent that drives Hermes. That agent uses `reins_chat` for it.
// The state this plugin exposes about Hermes's own is therefore called `conversation`.
import * as sdk from '@hermes/plugin-sdk';
import { ReinsError, createDriver } from '@reins/driver';

/** Where the hub listens. Start it with the configuration next to this plugin (hub.json): the Hermes window is a file page, and a guarded hub refuses dangerous actions unless told to ask about them. */
const HUB = 'ws://127.0.0.1:7346';
/** The longest reply kept for `reply.read`: enough to read, well under a frame. */
const MAX_REPLY_CHARS = 16_000;

const MIN = 60_000;

/**
 * What an agent may be given in the Hermes window, and how the person may loosen it. The
 * guarded profile refuses a dangerous action outright; here the two that write are asked
 * about instead, each time, under every level but Bypass.
 */
const POLICY = {
  profile: 'guarded',
  scopes: ['observe', 'act', 'show', 'chat'],
  exposure: 'none',
  actions: { 'prompt.send': 'confirm', 'prompt.draft': 'confirm' },
  human: {
    levels: ['strict', 'ask', 'auto', 'bypass'],
    // The attach card may offer the rule Allow for sending prompts. Not for drafts.
    offer: ['prompt.send'],
    // A rule Allow can be given for this long instead of for the whole grant.
    allowMs: 15 * MIN,
    // Unasked runs of one action by one agent before the next one asks again. A prompt is a
    // turn of a model with tools: far fewer than the profile's twenty.
    burst: { max: 5, perMs: 10 * MIN },
  },
  // A request nobody answered waits this long in the panel instead of being refused.
  consent: { waitMs: 10 * MIN },
};

/** The words of the desktop notification. Fixed: nothing an agent names or writes is ever in them. */
const NOTE_TITLE = 'Hermes Desktop: a request is waiting for you';
const NOTE_BODY = 'An AI agent asked for something in the Hermes window, and nothing has run. Open the window to answer.';

const host = sdk.host;

/** Read one of the host's state atoms, or undefined when this Hermes has no such atom. */
function atom(name) {
  try {
    return host?.state?.[name]?.get?.();
  } catch {
    return undefined;
  }
}

/** The id of Hermes's conversation in front, or null when the host does not say. */
function focusedSession() {
  const id = atom('focusedSessionId');
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * Is Hermes in the middle of a turn in this conversation? True or false when the host says
 * so (per conversation, or for the one in front), undefined when this Hermes says neither.
 */
function midTurn(session) {
  const by = atom('busyBySession');
  if (by !== null && typeof by === 'object') return by[session] === true || atom('busy') === true || atom('awaitingResponse') === true;
  const busy = atom('busy');
  const waiting = atom('awaitingResponse');
  if (typeof busy === 'boolean' || typeof waiting === 'boolean') return busy === true || waiting === true;
  return undefined;
}

/**
 * Is Hermes working in this conversation now, for an agent that waits for its reply there?
 * Unlike `midTurn`, which errs towards "busy" before a prompt is sent, this is about that
 * one conversation: another one being busy in front does not count. Undefined when this
 * Hermes says nothing about it.
 */
function workingIn(session) {
  const by = atom('busyBySession');
  const inFront = focusedSession() === session;
  const front = () => atom('busy') === true || atom('awaitingResponse') === true;
  if (by !== null && typeof by === 'object') return by[session] === true || (inFront && front());
  if (!inFront) return undefined;
  if (typeof atom('busy') === 'boolean' || typeof atom('awaitingResponse') === 'boolean') return front();
  return undefined;
}

/** How long after a prompt sent without a known session its turn may start and still be taken for it. */
const CLAIM_MS = 30_000;

/** Is any conversation mid-turn? True or false when the host says, undefined when it says nothing. */
function anyTurn() {
  const by = atom('busyBySession');
  const front = atom('busy') === true || atom('awaitingResponse') === true;
  if (by !== null && typeof by === 'object') return Object.values(by).some((v) => v === true) || front;
  if (typeof atom('busy') === 'boolean' || typeof atom('awaitingResponse') === 'boolean') return front;
  return undefined;
}

function sessionOf(event) {
  const id = event?.session_id ?? event?.sessionId ?? event?.payload?.session_id;
  return typeof id === 'string' && id !== '' ? id : null;
}

function textOf(event) {
  const t = event?.payload?.text;
  return typeof t === 'string' ? t : '';
}

/** How Hermes says a turn ended (`complete`, `error`, `interrupted`), or undefined when the event says nothing an agent should be handed. */
function statusOf(event) {
  const s = event?.payload?.status;
  return typeof s === 'string' && /^[a-z_]{1,24}$/.test(s) ? s : undefined;
}

const NO_REPLY = Object.freeze({ session: null, text: '', complete: true, truncated: false, at: 0 });

export default {
  id: 'reins',
  name: 'Reins',
  // Off until its owner turns it on under Capabilities, Plugins: it opens a door to other agents.
  defaultEnabled: false,

  register(ctx) {
    /**
     * The assistant reply now streaming, or the last one that finished, and whose it is:
     * the agent (by the id of its grant on this page) whose prompt it answers.
     */
    const reply = { owner: null, session: null, text: '', complete: true, truncated: false, at: 0, status: undefined };
    const forget = () => Object.assign(reply, { owner: null, session: null, text: '', complete: true, truncated: false, at: 0, status: undefined });

    const driver = createDriver({
      app: {
        id: 'hermes-desktop',
        name: 'Hermes Desktop',
        version: '1',
        description:
          'The Hermes Agent desktop app. Send a prompt with prompt.send, then call reply.read until complete is true. The person is asked about every prompt, and sees all of it: one over about 1,900 characters cannot be shown and is refused. The page itself is not exposed.',
      },
      hub: HUB,
      policy: POLICY,
    });

    driver
      .action(
        {
          name: 'prompt.send',
          description:
            "Send a prompt to Hermes in its conversation in front, as if the person typed it and pressed Enter. The person is asked first and shown the whole prompt; keep it under about 1,900 characters, or it is refused with E_TOO_LARGE. Call reply.read for the answer.",
          // Hermes acts on a prompt with its own tools, in the person's name.
          risk: 'dangerous',
          returns: 'sent, and the session it went to',
          params: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 8000 } }, required: ['text'] },
        },
        ({ text }, call) => {
          const submit = host?.composer?.submit;
          if (typeof submit !== 'function') throw new ReinsError('E_INTERNAL', 'this Hermes has no composer API (host.composer.submit)');
          // The reply is read from the events of one session. Without knowing which one the
          // prompt goes to, any conversation's text could be taken for the answer.
          // Some Hermes builds name no live session for the chat in front although it answers
          // (host.state.focusedSessionId stays null). Then the prompt still goes to the chat the
          // app's focus routes to, and the reply's session is learned from the first turn that
          // starts after it (message.start), within CLAIM_MS. To keep that unambiguous, no
          // conversation may be mid-turn when it is sent.
          const session = focusedSession();
          // And without knowing that no turn is under way there, the rest of an answer to
          // the person's own message could be taken for the answer to this prompt.
          const busy = session === null ? anyTurn() : midTurn(session);
          if (busy === undefined) throw new ReinsError('E_INTERNAL', 'this Hermes does not say whether a conversation is in the middle of a turn (host.state.busyBySession, host.state.busy): the reply could not be told from the end of another answer');
          if (busy) throw new ReinsError('E_BUSY', 'Hermes is still answering; call reply.read until complete is true, or wait');
          const owner = typeof call?.agent?.id === 'string' && call.agent.id !== '' ? call.agent.id : null;
          if (owner === null) throw new ReinsError('E_INTERNAL', 'the call names no agent: the reply would be nobody\'s');
          // null: the composer the app's focus routes to. It refuses rather than guess a session.
          if (submit.call(host.composer, null, text) !== true) throw new ReinsError('E_NO_TARGET', 'no conversation is in front to send to: open one in Hermes');
          Object.assign(reply, { owner, session, text: '', complete: false, truncated: false, at: Date.now(), status: undefined });
          // `learning`: the session is taken from the turn that starts next; reply.read names it then.
          return { sent: true, session, ...(session === null && { learning: true }) };
        },
      )
      .action(
        {
          name: 'prompt.draft',
          description: 'Put text in the message box without sending it, for the person to review and send themselves. The person is asked first and shown the whole text; keep it under about 1,900 characters.',
          // Nothing is sent. The words still land in Hermes's message box, where one Enter sends them.
          risk: 'dangerous',
          params: { type: 'object', properties: { text: { type: 'string', maxLength: 8000 } }, required: ['text'] },
        },
        async ({ text }) => {
          const setDraft = host?.composer?.setDraft;
          if (typeof setDraft !== 'function') throw new ReinsError('E_INTERNAL', 'this Hermes has no composer API (host.composer.setDraft)');
          if ((await setDraft.call(host.composer, null, text)) !== true) throw new ReinsError('E_NO_TARGET', 'no conversation is in front to write to: open one in Hermes');
          return { drafted: true };
        },
      )
      // An action and not a state: a state is the same for everyone who may look, and this is one agent's.
      .action(
        {
          name: 'reply.read',
          description:
            'The assistant reply to your last prompt.send. While Hermes works: the text of the part it is writing now, with complete false. Once the turn has ended: its final answer, with complete true and status (complete, error or interrupted) when Hermes says it. working tells whether Hermes is in the middle of a turn in that conversation. Only the agent that sent the prompt reads it.',
          risk: 'safe',
          returns: '{session, text, complete, truncated, at, status?, working?}',
        },
        (_args, call) => {
          if (reply.owner === null || call?.agent?.id !== reply.owner) return { ...NO_REPLY };
          const { owner: _owner, status, ...mine } = reply;
          // Of the conversation the prompt went to, whichever one is in front now.
          const working = reply.session === null ? anyTurn() : workingIn(reply.session);
          return { ...mine, ...(status !== undefined && { status }), ...(typeof working === 'boolean' && { working }) };
        },
      )
      .state(
        'conversation',
        () => ({
          session: focusedSession(),
          busy: atom('busy') === true,
          awaitingResponse: atom('awaitingResponse') === true,
          model: typeof atom('model') === 'string' ? atom('model') : undefined,
          profile: typeof atom('profile') === 'string' ? atom('profile') : undefined,
        }),
        "Hermes's own conversation in front: its session id, whether Hermes is answering, and the model and profile it runs on",
      );

    // A reply does not outlive the grant it was given under: when its agent is detached,
    // or attached anew, what was read for it is gone. An id may be handed out again.
    driver.on('detach', (e) => {
      if (e?.agent?.id === reply.owner) forget();
    });
    driver.on('attach', (e) => {
      if (e?.agent?.id === reply.owner) forget();
    });
    // Without a hub there is no grant at all, and the next hub numbers its agents afresh.
    driver.on('status', (s) => {
      if (s === 'offline' || s === 'connecting' || s === 'idle') forget();
    });

    // Replies arrive as gateway events. An event counts only when it names a session and
    // that session is the one the prompt went to: an event without an id, or from any other
    // conversation, is not the answer, whatever it says.
    const mine = (event) => reply.owner !== null && reply.session !== null && sessionOf(event) === reply.session;
    ctx.onEvent('message.start', (event) => {
      // A prompt sent while Hermes named no session: the first turn to start soon after it is its answer.
      if (reply.owner !== null && reply.session === null && !reply.complete && sessionOf(event) !== null && Date.now() - reply.at <= CLAIM_MS) reply.session = sessionOf(event);
      if (!mine(event) || reply.complete) return;
      reply.text = '';
    });
    ctx.onEvent('message.delta', (event) => {
      if (!mine(event) || reply.complete) return;
      const room = MAX_REPLY_CHARS - reply.text.length;
      const add = textOf(event);
      if (add.length > room) reply.truncated = true;
      if (room > 0) reply.text += add.slice(0, room);
    });
    // A turn with tool calls is written in parts: Hermes seals the commentary beside a tool
    // call as its own part (message.interim) and goes on. What is kept is the part being
    // written now, so that a long run's commentary cannot use up the room the answer needs.
    ctx.onEvent('message.interim', (event) => {
      if (!mine(event) || reply.complete) return;
      reply.text = '';
      reply.truncated = false;
    });
    ctx.onEvent('message.complete', (event) => {
      if (!mine(event) || reply.complete) return;
      // The last event of a turn carries its final text (Hermes's contract: "The turn ended:
      // final text, usage and outcome"). That is the answer, whatever was streamed before
      // it; a turn that says none there is left with what its last part streamed.
      const final = textOf(event);
      if (final !== '') {
        reply.truncated = final.length > MAX_REPLY_CHARS;
        reply.text = final.slice(0, MAX_REPLY_CHARS);
      }
      reply.status = statusOf(event);
      reply.complete = true;
      reply.at = Date.now();
    });
    ctx.onEvent('message.error', (event) => {
      if (!mine(event) || reply.complete) return;
      reply.status = 'error';
      reply.complete = true;
      reply.at = Date.now();
    });

    // ── someone has to look ──
    // A card or a waiting request in a window the person is not looking at: one desktop
    // notification for each such stretch. A stretch ends when nothing asks or waits any
    // more, or when the window has the focus. Where there is no Notification API, or the
    // app does not grant it, nothing happens; the plugin never asks for the permission.
    let told = false;
    let note = null;
    const looking = () => {
      try {
        return document.hasFocus();
      } catch {
        return true;
      }
    };
    const settle = () => {
      told = false;
      try {
        note?.close();
      } catch {
        // it was gone already
      }
      note = null;
    };
    let open = false;
    driver.on('attention', (n) => {
      open = (Number(n?.asking) || 0) + (Number(n?.waiting) || 0) > 0;
      if (!open) {
        // A card that goes to the waiting list is counted as neither for an instant: the
        // stretch is over only when nothing asks or waits a moment later.
        (ctx.setTimeout ?? setTimeout)(() => {
          if (!open) settle();
        }, 300);
        return;
      }
      if (looking()) return settle();
      if (told) return;
      told = true;
      try {
        const N = globalThis.Notification;
        if (typeof N !== 'function' || N.permission !== 'granted') return;
        note = new N(NOTE_TITLE, { body: NOTE_BODY, tag: 'reins-waiting' });
        // A click on it is the person's own: it may bring the window they clicked for.
        note.onclick = () => {
          try {
            window.focus();
          } catch {
            // the app decides
          }
        };
      } catch {
        // no notification: the card and the panel are there all the same
      }
    });
    // The window's own focus, not that of something inside it: only then is the person looking.
    const onFocus = () => {
      if (looking()) settle();
    };
    try {
      window.addEventListener('focus', onFocus);
    } catch {
      // no window to listen on
    }
    ctx.onDispose(() => {
      try {
        window.removeEventListener('focus', onFocus);
      } catch {
        // nothing was added
      }
      settle();
    });

    // Connects when the hub is there and keeps trying when it is not. Nothing is shown and
    // nothing is granted until an agent asks to attach and the person allows it.
    driver.connect().catch((e) => console.warn('[reins] not connected:', e?.message ?? e));
    ctx.onDispose(() => driver.disconnect());
  },
};
