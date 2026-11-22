// The page side of scripts/browser-check.mjs: the real driver, with a stand-in for the hub in
// the same page. `window.rt` is for measuring only. It reads the overlay's closed shadow root
// through the driver's test hook, which a page does not have; the attacks themselves are the
// page's own CSS, HTML and script in page.html, and the person's input comes from the
// browser (the DevTools protocol), so it is trusted the way a real click or key press is.
import { DEFAULT_LIMITS, Peer, decodeFrame, encodeFrame, linkPair, randomToken } from '@reins/core';
import { createDriver } from '@reins/driver';
import { shadowOf, soundOf } from '../../packages/driver/src/overlay.js';
import { isTrusted, nativeTrust, trustedAt } from '../../packages/driver/src/primordials.js';

interface Box {
  x: number;
  y: number;
  left: number;
  top: number;
  w: number;
  h: number;
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const [hubRaw, mine] = linkPair();
  const profile = params.get('profile') === 'guarded' ? 'guarded' : 'open';
  // What protocol 0.2 adds, each off unless the check asks for it, so that the older checks
  // see a prompt end as it always did:
  //   wait=<ms>   a request nobody answered waits that long in the panel's list (default 0: no list)
  //   offer=1     the attach prompt offers order.submit and pay.send
  //   allow=<ms>  a rule `allow` can be set for that long (default 0: no choice)
  //   burst=<n>   at most n unasked runs of one action in a minute (default: no cap)
  const num = (k: string, or: number): number => (params.get(k) === null ? or : Number(params.get(k)));
  const burst = num('burst', 0);
  const d = createDriver({
    app: { id: 'check-app', name: 'Check App', version: '1.0.0' },
    link: mine,
    policy: {
      profile,
      chatRelay: 'person',
      consent: { remember: params.get('remember') === 'session' ? 'session' : 'never', timeoutMs: num('timeout', 600_000), waitMs: num('wait', 0) },
      human: { yieldMs: 0, offer: params.get('offer') === '1' ? ['order.submit', 'pay.send', 'cart.add'] : [], allowMs: num('allow', 0), burst: burst > 0 ? { max: burst, perMs: 60_000 } : false },
    },
    reconnect: false,
  });
  const attention: { asking: number; waiting: number }[] = [];
  d.on('attention', (a) => void attention.push(a));
  const ran: string[] = [];
  for (const [name, risk] of [
    ['cart.add', 'safe'],
    ['order.submit', 'sensitive'],
    ['account.delete_everything', 'dangerous'],
  ] as const) d.action({ name, description: `Do ${name}`, risk }, () => void ran.push(name));
  // An editor-like app: an action and a view that both put text where the focus is.
  const text = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } as const;
  d.action({ name: 'note.insert', description: 'Insert text at the cursor', risk: 'safe', params: text }, (a: { text: string }) => void document.execCommand('insertText', false, a.text));
  d.view({ name: 'note.preview', description: 'Show a note', params: text }, (a: { text: string }) => void document.execCommand('insertText', false, a.text));
  d.action(
    { name: 'pay.send', description: 'Send a payment', risk: 'sensitive', params: { type: 'object', properties: { to: { type: 'string' }, amount: { type: 'number' }, note: { type: 'string' } }, required: ['to', 'amount'] } },
    () => void ran.push('pay.send'),
  );
  const connected = d.connect();
  const hello = new Promise<void>((resolve) => {
    hubRaw.onmessage = (data) => {
      if (decodeFrame(data as string).t === 'hello') {
        hubRaw.onmessage = null;
        resolve();
      }
    };
  });
  hubRaw.send(encodeFrame({ t: 'challenge', v: ['0.2', '0.1'], nonce: randomToken(32), hub: { name: 'check', ver: '0' } }));
  await hello;
  // This hub waits as long for a prompt as the page's policy lets one stand: a check holds a
  // prompt open for as long as it needs.
  hubRaw.send(encodeFrame({ t: 'welcome', v: '0.2', session: 's1', role: 'surface', limits: { ...DEFAULT_LIMITS, consentTimeoutMs: 900_000 } } as never));
  await connected;
  const events: { topic: string; ag?: string; d: unknown }[] = [];
  const hub = new Peer(hubRaw, { event: (f) => void events.push(f as never) });
  const req = (m: string, p: object = {}, ag = 'a1', c?: 1) => hub.request(m, p, { ag, timeoutMs: 900_000, ...(c ? { c } : {}) });
  const levels = ['strict', 'ask', 'auto', 'bypass'];
  const decisions = Object.fromEntries(d.manifest.actions.map((a) => [a.name, 'allow']));
  const scopes = ['observe', 'act', 'ui', 'cursor', 'show', ...(params.get('chat') === '1' ? ['chat'] : [])];
  // `cred`: the id of the agent's credential, as a hub sends it. `?cred=0`: a hub that sends none.
  const attach = (ag: string, name: string, cred: string | undefined = params.get('cred') === '0' ? undefined : `cred-${ag}`) =>
    req('attach', { agent: { id: ag, name }, scopes, levels, decisions, chatRelay: 'person', v: '0.2', ...(cred !== undefined && { cred }) }, ag);
  // `attach=0`: the check attaches later itself (to see an attach asked about, or refused).
  if (params.get('attach') !== '0') await attach('a1', params.get('name') ?? 'Claude');

  const host = (): HTMLElement => Array.from(document.querySelectorAll('[data-reins="ignore"]')).find((e) => shadowOf(e)) as HTMLElement;
  const root = (): ShadowRoot => shadowOf(host())!;
  const box = (e: Element | null | undefined): Box | null => {
    if (!e) return null;
    const r = e.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), left: Math.floor(r.left), top: Math.floor(r.top), w: Math.ceil(r.width), h: Math.ceil(r.height) };
  };
  const byKey = (k: string): HTMLElement | undefined => Array.from(root().querySelectorAll<HTMLElement>('[data-k]')).find((x) => x.getAttribute('data-k') === k);
  const cardButton = (label: string): HTMLElement | undefined => Array.from(root().querySelectorAll<HTMLElement>('.card button')).find((b) => b.textContent === label && !b.hidden);
  const pillButton = (label: string): HTMLElement | undefined => Array.from(root().querySelectorAll<HTMLElement>('.pill .ctrls button')).find((b) => b.textContent === label);

  // Requests whose answer the check reads later (a prompt stays up meanwhile).
  const held: Record<number, string> = {};
  let heldSeq = 0;
  const outcome = (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => 'ok',
      (e: { code?: string }) => e.code ?? 'error',
    );
  /** Like `outcome`, with what an error carries: the ticket and the time of a request that waits. */
  const heldData: Record<number, unknown> = {};
  const hold = (p: Promise<unknown>): number => {
    const n = ++heldSeq;
    held[n] = 'pending';
    void outcome(p).then((r) => (held[n] = r));
    p.then(
      () => {},
      (e: { data?: unknown }) => (heldData[n] = e.data),
    );
    return n;
  };

  // What a hostile script does once it runs in the page, after the driver has loaded.
  const kept: { el: EventTarget; type: string }[] = [];
  const hookLate = (): void => {
    const real = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, fn: unknown, opts?: unknown) {
      if (typeof fn === 'function') kept.push({ el: this, type });
      return real.call(this, type, fn as EventListener, opts as AddEventListenerOptions);
    } as typeof real;
  };

  (window as unknown as { rt: unknown }).rt = {
    ran,
    events,
    native: nativeTrust(),
    rect: (sel: string) => box(root().querySelector(sel)),
    /** The box without rounding, for what a page shrank. */
    rawRect: (sel: string) => {
      const e = root().querySelector(sel);
      if (!e) return null;
      const r = e.getBoundingClientRect();
      return { left: r.left, top: r.top, w: r.width, h: r.height };
    },
    /** A control of the panel by its key, scrolled into view the way a person scrolls to it. */
    key: (k: string) => {
      const e = byKey(k);
      e?.scrollIntoView({ block: 'nearest' });
      return box(e);
    },
    cardButton: (label: string) => box(cardButton(label)),
    pillButton: (label: string) => box(pillButton(label)),
    text: (sel: string) => (root().querySelector(sel) as HTMLElement | null)?.textContent ?? null,
    shown: (sel: string) => {
      const e = root().querySelector(sel) as HTMLElement | null;
      return e !== null && !e.hidden;
    },
    agents: () => d.agents(),
    status: () => d.status,
    attach: (ag: string, name: string, cred?: string) => outcome(attach(ag, name, cred)),
    attachHold: (ag: string, name: string) => hold(attach(ag, name)),
    act: (a: string, ag = 'a1', c?: 1) => outcome(req('act', { a }, ag, c)),
    req: (m: string, p: object = {}, ag = 'a1') => outcome(req(m, p, ag)),
    hold: (a: string, ag = 'a1') => hold(req('act', { a }, ag)),
    holdArgs: (a: string, args: object, ag = 'a1') => hold(req('act', { a, args }, ag)),
    /** The same with a ticket, as an agent repeats a request the person approved in the list. */
    holdTicket: (a: string, args: object, tk: string, ag = 'a1') => hold(req('act', { a, args, tk }, ag)),
    attachTicket: (ag: string, name: string, tk: string) => hold(req('attach', { agent: { id: ag, name }, scopes, levels, decisions, chatRelay: 'person', v: '0.2', cred: `cred-${ag}`, tk }, ag)),
    result: (n: number) => held[n],
    /** What the error of a held request carried (`{tk, ms}` for one that waits). */
    data: (n: number) => heldData[n] ?? null,
    /** What `on('attention')` reported so far. */
    attention,
    /** Every element of the overlay that matches, as boxes: for the buttons of a list. */
    rects: (sel: string) => Array.from(root().querySelectorAll(sel)).map((e) => box(e)),
    attr: (sel: string, name: string) => root().querySelector(sel)?.getAttribute(name) ?? null,
    /** Scroll the card's body, as a person's wheel would (the scroll event follows). */
    scrollBody: (to: number) => {
      const b = root().querySelector('.card .body') as HTMLElement | null;
      if (b) b.scrollTop = to;
    },
    title: () => document.title,
    /** Where the focus is inside the overlay: `card` for a consent card itself, else a control's key, id or text. */
    active: () => {
      const a = root().activeElement as HTMLElement | null;
      if (!a) return null;
      if (a.classList.contains('card')) return 'card';
      return a.getAttribute('data-k') || a.id || a.textContent || a.localName;
    },
    focusKey: (k: string) => byKey(k)?.focus(),
    hostState: () => ({ popover: host().getAttribute('popover'), open: host().matches(':popover-open'), parent: host().parentElement?.localName ?? null, closed: (host() as HTMLElement).shadowRoot === null }),
    /** Why the overlay cannot be relied on right now (`Overlay.check`); empty when it can. Asking re-places the host. */
    unsound: () => soundOf(host()),
    /** The chat composer's text, and what the hub stand-in was sent as chat. */
    composer: () => (root().querySelector('.cta') as HTMLTextAreaElement | null)?.value ?? null,
    chats: () => events.filter((f) => f.topic === 'chat').map((f) => [f.ag, (f.d as { from: { kind: string } }).from.kind, (f.d as { text: string }).text]),
    isTrusted: (e: unknown) => isTrusted(e),
    trustedAtKey: (e: unknown, k: string) => trustedAt(e, byKey(k)!),
    hookLate,
    /** Listeners the late hook saw that belong to the overlay: on its host or anything inside it. */
    keptInOverlay: () => kept.filter((k) => k.el === host() || (k.el instanceof Node && root().contains(k.el))).length,
    keptTotal: () => kept.length,
  };
  document.documentElement.setAttribute('data-ready', '1');
}

main().catch((e) => {
  document.documentElement.setAttribute('data-ready', `failed: ${String(e)}`);
});
