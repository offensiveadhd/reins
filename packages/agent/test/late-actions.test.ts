// Actions that come and go while a handle is attached (`evt surface {kind:"manifest"}`, SPEC 7):
// the manifest, the digest and everything the SDK takes from them are the current ones.
import { afterEach, describe, expect, it } from 'vitest';
import { applyManifestChange, manifestDigest } from '@reins/core';
import type { ActionDef, Manifest } from '@reins/core';
import { connect } from '../src/index.js';
import type { ReinsClient } from '../src/index.js';
import { FakeHub, KEY, defaultRespond, manifest, surfaceInfo, tick } from './fakehub.js';
import type { FakeOptions } from './fakehub.js';

let client: ReinsClient | undefined;
afterEach(() => {
  client?.close();
  client = undefined;
});

const def = (name: string, over: Partial<ActionDef> = {}): ActionDef => ({ name, description: `Does ${name}`, risk: 'safe', ...over });
type Change = { add?: ActionDef[]; remove?: string[] };
/** The manifest after `c`, and the event a hub sends for it. */
async function step(m: Manifest, c: Change) {
  const next = applyManifestChange(m, c).manifest;
  return { next, event: { kind: 'manifest', surface: { ...surfaceInfo('s1', true), digest: await manifestDigest(next) }, add: c.add ?? [], remove: c.remove ?? [] } };
}
async function setup(o: FakeOptions = {}) {
  const hub = new FakeHub(o);
  client = await connect({ link: hub.link, key: KEY });
  await hub.ready;
  return { hub, client };
}

describe('actions that come and go', () => {
  it('replaces the manifest and the digest, and tells the listeners afterwards', async () => {
    const { hub, client } = await setup();
    const h = await client.attach('s1');
    const before = h.manifest;
    const seen: unknown[] = [];
    h.on('surface', (d) => seen.push([d, h.manifest.actions.map((a) => a.name), h.info.digest]));
    const change = { add: [def('late.one', { preview: true })], remove: ['cart.add'] };
    const { next, event } = await step(manifest, change);
    hub.event('surface', event);
    await tick(20);
    expect(seen).toEqual([[event, ['late.one'], event.surface.digest]]);
    expect(h.manifest).toEqual(next);
    expect(await manifestDigest(h.manifest)).toBe(h.info.digest);
    // The object somebody holds from before is not changed under them.
    expect(before.actions.map((a) => a.name)).toEqual(['cart.add']);
  });

  it('the card and the check before a preview go by the current manifest', async () => {
    const { hub, client } = await setup({ respond: (m, p) => (m === 'act.preview' ? { preview: { summary: 'x' } } : defaultRespond(m, p)) });
    const h = await client.attach('s1');
    await expect(h.preview('late.one')).rejects.toMatchObject({ code: 'E_BAD_ARGS' });
    const one = await step(manifest, { add: [def('late.one', { preview: true })], remove: ['cart.add'] });
    hub.event('surface', one.event);
    await tick(20);
    expect(h.card()).toContain('late.one() [preview]. Does late.one');
    expect(h.card()).not.toContain('cart.add');
    expect(await h.preview('late.one')).toEqual({ summary: 'x' });
    hub.event('surface', (await step(one.next, { add: [manifest.actions[0]!], remove: ['late.one'] })).event);
    await tick(20);
    const sent = hub.received.length;
    await expect(h.preview('late.one')).rejects.toMatchObject({ code: 'E_NO_TARGET' });
    expect(hub.received).toHaveLength(sent);
    expect(h.card()).toContain('cart.add(');
  });

  it('a removal ends the rule allow and leaves confirm and deny', async () => {
    const { hub, client } = await setup();
    const h = await client.attach('s1');
    const one = await step(manifest, { add: [def('late.one'), def('late.two')] });
    hub.event('surface', one.event);
    for (const [a, d] of [['cart.add', 'allow'], ['late.one', 'deny'], ['late.two', 'confirm']]) hub.event('user', { kind: 'rule', a, d }, 's1');
    hub.event('surface', (await step(one.next, { remove: ['cart.add', 'late.one', 'late.two'] })).event);
    await tick(20);
    expect(h.rules).toEqual({ 'late.one': 'deny', 'late.two': 'confirm' });
  });

  it('a change told before the attach answer reaches the caller is not lost, and one already in the answer is not made twice', async () => {
    const one = await step(manifest, { add: [def('late.one')] });
    const two = await step(one.next, { remove: ['cart.add'] });
    const { hub, client } = await setup();
    // The answer holds the manifest after `one`; both events are on the wire before it.
    hub.respond = (m, p) => {
      if (m !== 'surface.attach') return defaultRespond(m, p);
      hub.event('surface', one.event);
      hub.event('surface', two.event);
      return { ...(defaultRespond(m, p) as object), surface: one.event.surface, manifest: one.next };
    };
    const h = await client.attach('s1');
    expect(h.manifest).toEqual(two.next);
    expect(h.info.digest).toBe(two.event.surface.digest);
  });

  it('an event that does not fit or is malformed changes nothing, and the digest stays that of the manifest', async () => {
    const { hub, client } = await setup();
    const h = await client.attach('s1');
    const { event } = await step(manifest, { add: [def('late.one')] });
    hub.event('surface', { ...event, remove: ['no.such'] });
    hub.event('surface', { ...event, add: 'x' });
    hub.event('surface', { ...event, surface: null });
    await tick(20);
    expect(h.manifest).toEqual(manifest);
    expect(h.info.digest).toBe('digest');
  });

  it('a link on 0.1 has no such event', async () => {
    const { hub, client } = await setup({ versions: ['0.1'] });
    const h = await client.attach('s1');
    hub.event('surface', (await step(manifest, { add: [def('late.one')] })).event);
    await tick(20);
    expect(h.manifest).toEqual(manifest);
  });
});
