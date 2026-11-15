// Regression tests for the security review of @reins/hub. H1 to H7 are the reviewer's
// proofs (packages/_review/test/hub.test.ts), turned round to assert the fix.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PTR_FLAG_END, clientHandshake, decodeFrame, encodeFrame, encodePointer, linkPair, peerProof, randomToken } from '@reins/core';
import type { AttachResult, Frame, Link, PointerPoint, SurfaceInfo } from '@reins/core';
import { Broker, auditHash, fileAudit, memoryAudit, restrictToOwner, startHub, verifyAuditChain } from '../src/index.js';
import type { AuditRecord, AuditSink } from '../src/index.js';
import { ownerOnlyArgs, windowsUser } from '../src/owner-only.js';
import { AUDIT_KEY, KEY, KEY2, ORIGIN, PressureLink, connectAgent, connectSurface, flush, makeBroker, rejectsWith, until } from './helpers.js';
import type { FakeAgent, FakeSurface } from './helpers.js';

let broker: Broker | undefined;
const dirs: string[] = [];
afterEach(() => {
  broker?.close();
  broker = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
const codeOf = (p: Promise<unknown>) => p.then(
  () => 'ok',
  (e: { code?: string }) => e?.code ?? 'throw',
);
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'reins-sec-'));
  dirs.push(d);
  return d;
};
const pts = (n: number): PointerPoint[] => Array.from({ length: n }, (_, i) => ({ x: i / 100, y: 0.5, dt: 8 }));
const attachesOf = (s: FakeSurface) => s.reqs.filter((r) => r.m === 'attach');
const surfaceEvents = (a: FakeAgent, kind?: string) =>
  a.events.filter((e) => e.topic === 'surface' && (kind === undefined || (e.d as { kind: string }).kind === kind)).map((e) => (e.d as { surface: SurfaceInfo }).surface);

// ───────────────────────────── 1. attach ─────────────────────────────

describe('1. surface.attach limits (H1)', () => {
  it('allows one attach in flight per session and surface; the rest are E_BUSY and never reach the page', async () => {
    ({ broker } = makeBroker({ policy: 'guarded' }));
    const a = await connectAgent(broker);
    // A surface that never answers attach: a consent prompt waiting on the user.
    const s = await connectSurface(broker, { handler: (m) => (m === 'attach' ? new Promise(() => {}) : {}) });
    const N = 500;
    const results = Array.from({ length: N }, () => codeOf(a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] })));
    const rest = await Promise.all(results.slice(1));
    expect(rest.every((c) => c === 'E_BUSY')).toBe(true);
    await vi.waitFor(() => expect(attachesOf(s)).toHaveLength(1));
    await flush();
    expect(attachesOf(s)).toHaveLength(1);
  });

  it('is rate limited per credential and surface: a burst of 3, then one every 2 s', async () => {
    let t = 1_000_000;
    ({ broker } = makeBroker({
      now: () => t,
      agents: [
        { kid: 'default', key: KEY },
        { kid: 'other', key: KEY2 },
      ],
    }));
    const a = await connectAgent(broker);
    const a2 = await connectAgent(broker); // same credential
    const b = await connectAgent(broker, { kid: 'other', key: KEY2 });
    const s = await connectSurface(broker);
    await connectSurface(broker);
    for (let i = 0; i < 3; i++) await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_RATE');
    // Another session of the same credential shares the bucket.
    await rejectsWith(a2.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_RATE');
    // Another surface, and another credential, have their own.
    await a.peer.request('surface.attach', { s: 's2', scopes: ['observe'] });
    await b.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    t += 1_999;
    await rejectsWith(a2.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_RATE');
    t += 1;
    await a2.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_RATE');
    expect(attachesOf(s)).toHaveLength(5);
  });
});

// ───────────────────────────── 2. what agents learn about surfaces ─────────────────────────────

describe('2. surface info is redacted without an observe grant (H3)', () => {
  it('gives origin and app name until the agent holds observe, and changed events only to grant holders', async () => {
    ({ broker } = makeBroker({ policy: 'guarded' }));
    const a = await connectAgent(broker);
    const b = await connectAgent(broker); // never attaches
    const s = await connectSurface(broker, { url: `${ORIGIN}/reset?token=SECRET123#frag` });
    await until(() => surfaceEvents(b, 'added').length === 1, 'added');
    expect(surfaceEvents(b, 'added')[0]).toMatchObject({ s: 's1', origin: ORIGIN, url: ORIGIN, title: 'Brew Kiosk' });
    const list = await b.peer.request<{ surfaces: SurfaceInfo[] }>('surfaces.list');
    expect(list.surfaces[0]).toMatchObject({ url: ORIGIN, title: 'Brew Kiosk', attached: false });
    expect(JSON.stringify([list, b.events])).not.toContain('SECRET123');

    // A grant without observe: still redacted, also in the attach result.
    const r1 = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['act'] });
    expect(r1.surface).toMatchObject({ url: ORIGIN, title: 'Brew Kiosk', attached: true });
    s.peer.event('nav', { url: `${ORIGIN}/inbox?session=abc`, title: 'Inbox (3) - alice@example.com' });
    await until(() => surfaceEvents(a, 'changed').length === 1, 'changed for a');
    expect(surfaceEvents(a, 'changed')[0]).toMatchObject({ url: ORIGIN, title: 'Brew Kiosk' });

    // With observe: the full URL and title, in the attach result, the list and changed events.
    const r2 = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe'] });
    expect(r2.surface).toMatchObject({ url: `${ORIGIN}/inbox?session=abc`, title: 'Inbox (3) - alice@example.com' });
    const la = await a.peer.request<{ surfaces: SurfaceInfo[] }>('surfaces.list');
    expect(la.surfaces[0]!.url).toBe(`${ORIGIN}/inbox?session=abc`);
    s.peer.event('nav', { url: `${ORIGIN}/inbox?session=def`, title: 'Inbox (4)' });
    await until(() => surfaceEvents(a, 'changed').length === 2, 'second changed for a');
    expect(surfaceEvents(a, 'changed')[1]).toMatchObject({ url: `${ORIGIN}/inbox?session=def`, title: 'Inbox (4)' });

    // The agent without a grant heard none of it.
    await flush();
    expect(surfaceEvents(b, 'changed')).toHaveLength(0);
    expect(JSON.stringify(b.events)).not.toMatch(/session=|alice|Inbox/);
    const lb = await b.peer.request<{ surfaces: SurfaceInfo[] }>('surfaces.list');
    expect(lb.surfaces[0]).toMatchObject({ url: ORIGIN, title: 'Brew Kiosk' });
  });

  it("applies the credential's surface patterns to listing and to added, gone and changed events", async () => {
    ({ broker } = makeBroker({
      agents: [
        { kid: 'default', key: KEY, surfaces: [] },
        { kid: 'other', key: KEY2, surfaces: ['http://localhost:5173'] },
      ],
    }));
    const none = await connectAgent(broker);
    const some = await connectAgent(broker, { kid: 'other', key: KEY2 });
    const s1 = await connectSurface(broker);
    await connectSurface(broker, { origin: 'http://localhost:6000', url: 'http://localhost:6000/' });
    await until(() => surfaceEvents(some, 'added').length === 1, 'added for some');
    await flush();
    expect(surfaceEvents(some, 'added').map((x) => x.s)).toEqual(['s1']);
    expect(none.events).toEqual([]);
    expect((await none.peer.request<{ surfaces: SurfaceInfo[] }>('surfaces.list')).surfaces).toEqual([]);
    expect((await some.peer.request<{ surfaces: SurfaceInfo[] }>('surfaces.list')).surfaces.map((x) => x.s)).toEqual(['s1']);
    await rejectsWith(none.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_DENIED');
    await rejectsWith(some.peer.request('surface.attach', { s: 's2', scopes: ['observe'] }), 'E_DENIED');
    s1.peer.bye();
    await until(() => surfaceEvents(some, 'gone').length === 1, 'gone for some');
    await flush();
    expect(none.events).toEqual([]);
  });
});

// ───────────────────────────── 3. audit availability, bounds and ordering ─────────────────────────────

describe('3. the audit fails closed, is bounded, and records before forwarding (H5)', () => {
  it('bounds refusal records per connection and writes one summary with the count', async () => {
    const made = makeBroker();
    broker = made.broker;
    const a = await connectAgent(broker);
    const N = 2000;
    const t0 = Date.now();
    await Promise.all(Array.from({ length: N }, () => a.peer.request('surface.detach', { s: 'nope' }).catch(() => {})));
    const secs = Math.ceil((Date.now() - t0) / 1000) + 1;
    const refused = () => made.audit.records.filter((r) => r.method === 'surface.detach');
    expect(refused().length).toBeLessThanOrEqual(20 * secs);
    await waitFor(() => made.audit.records.some((r) => r.outcome === 'suppressed'), 'summary record');
    const summary = made.audit.records.find((r) => r.outcome === 'suppressed')!;
    expect(summary).toMatchObject({ kind: 'request', agent: 'a1' });
    expect(refused().length + summary.count!).toBe(N);
    expect((await verifyAuditChain(made.audit.records, { key: AUDIT_KEY })).ok).toBe(true);
  });

  it('bounds failed-connection records overall', async () => {
    const made = makeBroker();
    broker = made.broker;
    const N = 40;
    for (let i = 0; i < N; i++) {
      const [hubSide, mine] = linkPair();
      const got: Frame[] = [];
      mine.onmessage = (d) => got.push(decodeFrame(d as string));
      broker.accept(hubSide);
      await until(() => got.length === 1, 'challenge');
      mine.send(encodeFrame({ t: 'hello', v: '9.9', role: 'agent', name: 'x', cnonce: randomToken(32) }));
      await until(() => got.length === 2, 'bye');
    }
    const failed = () => made.audit.records.filter((r) => r.kind === 'connect' && r.outcome === 'E_VERSION');
    expect(failed().length).toBeLessThan(N);
    await waitFor(() => made.audit.records.some((r) => r.kind === 'connect' && r.outcome === 'suppressed'), 'summary record');
    const summary = made.audit.records.find((r) => r.outcome === 'suppressed')!;
    expect(failed().length + summary.count!).toBe(N);
  });

  it('writes the accepted record to the sink before the surface sees the request', async () => {
    const made = makeBroker();
    broker = made.broker;
    const a = await connectAgent(broker);
    const seenAtSurface: string[] = [];
    const audit = made.audit;
    await connectSurface(broker, {
      handler: (m, p) => {
        const last = audit.records[audit.records.length - 1]!;
        seenAtSurface.push(`${m}:${last.method}:${last.outcome}`);
        return m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000 } : { rev: 1 };
      },
    });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['act', 'ui', 'show', 'nav'] });
    await a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } });
    await a.peer.request('ui.click', { s: 's1', h: 'e1' });
    await a.peer.request('show.view', { s: 's1', view: 'chart', data: {} });
    await a.peer.request('nav.go', { s: 's1', url: '/menu' });
    expect(seenAtSurface).toEqual([
      'attach:surface.attach:accepted',
      'act:act:accepted',
      'ui.click:ui.click:accepted',
      'show.view:show.view:accepted',
      'nav.go:nav.go:accepted',
    ]);
  });

  it('refuses audited requests with E_INTERNAL "audit unavailable" while the sink fails, and recovers', async () => {
    let failing = false;
    const written: AuditRecord[] = [];
    const sink: AuditSink = {
      write(r) {
        if (failing) throw new Error('ENOSPC');
        written.push(r);
      },
    };
    ({ broker } = makeBroker({ audit: sink }));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe', 'act', 'ui'] });
    await a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } });
    failing = true;
    const e = await rejectsWith(a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'y' } }), 'E_INTERNAL');
    expect(e.message).toBe('audit unavailable');
    await rejectsWith(a.peer.request('ui.click', { s: 's1', h: 'e1' }), 'E_INTERNAL');
    await rejectsWith(a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_INTERNAL');
    // Requests that are not audited when they succeed still work.
    await a.peer.request('observe', { s: 's1' });
    expect(s.reqs.filter((r) => r.m === 'act')).toHaveLength(1);
    expect(s.reqs.some((r) => r.m === 'ui.click')).toBe(false);

    failing = false;
    // The broker retries the write about once a second; once it drains, audited requests work again.
    let ok = 'E_INTERNAL';
    for (let i = 0; i < 50 && ok !== 'ok'; i++) {
      ok = await codeOf(a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'z' } }));
      if (ok !== 'ok') await sleep(50);
    }
    expect(ok).toBe('ok');
    await broker.flushAudit();
    // Nothing was lost: the chain is whole, and the refused act shows as accepted, then E_INTERNAL.
    expect(await verifyAuditChain(written, { key: AUDIT_KEY, head: broker.auditHead()! })).toEqual({ ok: true });
    const acc = written.filter((r) => r.method === 'act' && r.outcome === 'accepted')[1]!;
    expect(written.find((r) => r.ref === acc.seq)).toMatchObject({ method: 'act', outcome: 'E_INTERNAL' });
  });
});

// ───────────────────────────── 4. keyed chain and head ─────────────────────────────

describe('4. the audit chain reveals truncation and rewrites (H6)', () => {
  async function sampleLog() {
    const made = makeBroker();
    broker = made.broker;
    const a = await connectAgent(broker);
    await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['act'] });
    await a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } });
    await broker.flushAudit();
    return { made, log: made.audit.records.map((r) => ({ ...r })) };
  }

  it('exposes the head, and a keyed chain with its head catches a cut tail and a re-hashed rewrite', async () => {
    const { log } = await sampleLog();
    const head = broker!.auditHead()!;
    expect(head).toEqual({ seq: log[log.length - 1]!.seq, hash: log[log.length - 1]!.hash });
    expect(await verifyAuditChain(log, { key: AUDIT_KEY, head })).toEqual({ ok: true });
    const actIdx = log.findIndex((r) => r.method === 'act');
    expect(actIdx).toBeGreaterThan(0);
    // 1. Truncate: the chain alone still verifies, the head does not.
    expect((await verifyAuditChain(log.slice(0, actIdx), { key: AUDIT_KEY })).ok).toBe(true);
    expect(await verifyAuditChain(log.slice(0, actIdx), { key: AUDIT_KEY, head })).toEqual({ ok: false, badSeq: actIdx + 1 });
    // 2. Rewrite without the key: delete the act records, renumber and re-hash the rest.
    for (const key of [undefined, randomToken(32)]) {
      const forged: AuditRecord[] = [];
      let prev = '';
      for (const r of log.filter((x) => x.method !== 'act')) {
        const { hash: _h, ...rest } = r;
        const n = { ...rest, seq: forged.length + 1, prev } as AuditRecord;
        n.hash = await auditHash(prev, n, key);
        prev = n.hash;
        forged.push(n);
      }
      expect((await verifyAuditChain(forged, { key: AUDIT_KEY })).ok).toBe(false);
    }
    // A keyed log does not pass as an unkeyed one either.
    expect((await verifyAuditChain(log)).ok).toBe(false);
  });

  it('fileAudit verifies an existing log before continuing it, and refuses a broken one', async () => {
    const dir = tempDir();
    const path = join(dir, 'audit.jsonl');
    {
      const made = makeBroker({ audit: fileAudit(path, { key: AUDIT_KEY }) });
      broker = made.broker;
      const a = await connectAgent(broker);
      a.peer.bye();
      await until(() => readFileSync(path, 'utf8').split('\n').filter(Boolean).length === 2, 'records on disk');
      broker.close();
    }
    const text = readFileSync(path, 'utf8');
    const lines = text.split('\n').filter(Boolean);
    const last = JSON.parse(lines[lines.length - 1]!) as AuditRecord;
    const head = { seq: last.seq, hash: last.hash };
    expect(fileAudit(path, { key: AUDIT_KEY, head }).last).toEqual(head);
    // Wrong key, or no key, for a keyed log.
    expect(() => fileAudit(path, { key: randomToken(32) })).toThrow(/fails verification at record 1 with the audit key.*refusing to extend/);
    expect(() => fileAudit(path)).toThrow(/fails verification/);
    // Edited record.
    writeFileSync(path, text.replace('"outcome":"ok"', '"outcome":"E_AUTH"'));
    expect(() => fileAudit(path, { key: AUDIT_KEY })).toThrow(/refusing to extend/);
    // Cut tail, caught by the head.
    writeFileSync(path, `${lines[0]}\n`);
    expect(fileAudit(path, { key: AUDIT_KEY }).last?.seq).toBe(1);
    expect(() => fileAudit(path, { key: AUDIT_KEY, head })).toThrow(/cut short/);
    // Half-written last line.
    writeFileSync(path, text);
    appendFileSync(path, '{"seq":3,"ts":');
    expect(() => fileAudit(path, { key: AUDIT_KEY })).toThrow(/incomplete record/);
    // A log that vanished while its head says it held records.
    rmSync(path);
    expect(() => fileAudit(path, { key: AUDIT_KEY, head })).toThrow(/missing/);
  });

  it('startHub keys the file log with auditKey, and will not extend it under another key', async () => {
    const path = join(tempDir(), 'hub-audit.jsonl');
    const opts = { port: 0, agents: [{ kid: 'default', key: KEY }], surfaces: { origins: [ORIGIN] }, auditFile: path, auditKey: AUDIT_KEY };
    for (let run = 0; run < 2; run++) {
      const hub = await startHub(opts);
      const [hubSide, mine] = linkPair();
      hub.broker.accept(hubSide);
      await clientHandshake(mine, { role: 'agent', name: 'x', key: KEY });
      await hub.close(); // flushes the audit
      const records = readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as AuditRecord);
      expect(records).toHaveLength(2 * (run + 1));
      expect(await verifyAuditChain(records, { key: AUDIT_KEY, head: hub.broker.auditHead()! })).toEqual({ ok: true });
    }
    await expect(startHub({ ...opts, auditKey: randomToken(32) })).rejects.toThrow(/fails verification/);
  });
});

// ───────────────────────────── 5. per-credential limits ─────────────────────────────

describe('5. rate limits and sessions are per credential (H4)', () => {
  it('sessions of one credential share its budget, and a fifth session is E_BUSY', async () => {
    let t = 1_000_000;
    ({ broker } = makeBroker({ now: () => t, policy: { profile: 'kiosk', rates: { act: 2 } } }));
    await connectSurface(broker);
    const agents: FakeAgent[] = [];
    for (let i = 0; i < 4; i++) {
      const a = await connectAgent(broker);
      t += 2_000; // stay inside the attach rate
      await a.peer.request('surface.attach', { s: 's1', scopes: ['act'] });
      agents.push(a);
    }
    await rejectsWith(connectAgent(broker), 'E_BUSY');
    const out: string[] = [];
    for (const a of agents) for (let j = 0; j < 2; j++) out.push(await codeOf(a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } })));
    expect(out.filter((c) => c === 'ok')).toHaveLength(2); // the policy's 2 per second, for the credential
    expect(out.filter((c) => c === 'E_RATE')).toHaveLength(6);
  });

  it('honours maxSessions per credential', async () => {
    ({ broker } = makeBroker({ agents: [{ kid: 'default', key: KEY, maxSessions: 1 }] }));
    const a = await connectAgent(broker);
    const e = await rejectsWith(connectAgent(broker), 'E_BUSY');
    expect(e.message).toMatch(/sessions/);
    a.peer.bye();
    await until(() => broker!.info().agents === 0, 'session gone');
    await connectAgent(broker);
  });
});

// ───────────────────────────── 6. pointer frames ─────────────────────────────

describe('6. pointer frames are always charged (H2)', () => {
  async function stream(opts: Parameters<typeof makeBroker>[0], credit: number, wrap?: (l: Link) => Link) {
    ({ broker } = makeBroker(opts));
    const a = await connectAgent(broker);
    const s = await connectSurface(broker, { wrap, handler: (m, p) => (m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000 } : m === 'stream.open' ? { credit } : {}) });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['cursor'] });
    const { ch } = await a.peer.request<{ ch: number }>('stream.open', { s: 's1', kind: 'pointer' });
    return { a, s, ch };
  }
  const closes = (s: FakeSurface) => s.reqs.filter((r) => r.m === 'stream.close');

  it('drops frames with no points, and charges an empty END frame one token', async () => {
    const t = 1_000_000;
    const { a, s, ch } = await stream({ now: () => t, policy: { profile: 'open', pointerRate: 10 } }, 1);
    for (let i = 0; i < 3000; i++) a.peer.sendBinary(encodePointer({ ch, seq: 0, flags: 0, points: [] }));
    await flush(100);
    expect(s.bins).toHaveLength(0);
    expect(closes(s)).toHaveLength(0);
    // Empty END frames pass, but each costs a token: the 11th overruns a rate of 10.
    for (let i = 0; i < 11; i++) a.peer.sendBinary(encodePointer({ ch, seq: i, flags: PTR_FLAG_END, points: [] }));
    await until(() => closes(s).length === 1, 'overrun');
    await flush();
    expect(s.bins).toHaveLength(10);
    await rejectsWith(a.peer.request('stream.close', { ch }), 'E_RATE');
  });

  it('closes a stream whose surface keeps buffering past 1 MiB', async () => {
    let link: PressureLink | undefined;
    const { a, s, ch } = await stream({}, 512, (l) => (link = new PressureLink(l)));
    link!.pressure = 900 * 1024;
    a.peer.sendBinary(encodePointer({ ch, seq: 0, flags: 0, points: pts(5) }));
    await until(() => s.bins.length === 1, 'first frame');
    link!.pressure = 1024 * 1024 + 1;
    a.peer.sendBinary(encodePointer({ ch, seq: 5, flags: 0, points: pts(5) }));
    await until(() => closes(s).length === 1, 'stall close');
    await flush();
    expect(s.bins).toHaveLength(1);
    await rejectsWith(a.peer.request('stream.close', { ch }), 'E_RATE');
  });
});

// ───────────────────────────── 7. kiosk coordinates ─────────────────────────────

describe('7. no pointer stream without raw coordinates', () => {
  it('refuses stream.open with E_DENIED when the hub policy has coordinates: false', async () => {
    for (const policy of ['kiosk', { profile: 'open', coordinates: false }] as const) {
      ({ broker } = makeBroker({ policy }));
      const a = await connectAgent(broker);
      const s = await connectSurface(broker);
      await a.peer.request('surface.attach', { s: 's1', scopes: ['cursor'] });
      await rejectsWith(a.peer.request('stream.open', { s: 's1', kind: 'pointer' }), 'E_DENIED');
      expect(s.reqs.some((r) => r.m === 'stream.open')).toBe(false);
      // One-shot cursor motion is unaffected at the hub.
      await a.peer.request('cursor.move', { s: 's1', h: 'e1' });
      broker.close();
    }
  });
});

// ───────────────────────────── 8. guessing ─────────────────────────────

describe('8. failed proofs are slowed, not a global lockout (H7)', () => {
  it('five bad proofs do not lock out the legitimate agent and surface', async () => {
    ({ broker } = makeBroker());
    const bad = await Promise.all(Array.from({ length: 5 }, () => codeOf(connectAgent(broker!, { key: randomToken(32) }))));
    expect(bad).toEqual(Array(5).fill('E_AUTH'));
    await connectAgent(broker);
    await connectSurface(broker);
  });

  it('evaluates at most 16 handshakes at once; the rest are E_BUSY', async () => {
    ({ broker } = makeBroker());
    const links: Link[] = [];
    for (let i = 0; i < 50; i++) {
      const [hubSide, mine] = linkPair();
      broker.accept(hubSide, {});
      links.push(mine);
    }
    const results = await Promise.all(links.map((l, i) => codeOf(clientHandshake(l, { role: 'agent', name: 'x', kid: 'default', key: `guess${i}` }))));
    expect(results.filter((r) => r === 'E_AUTH')).toHaveLength(16);
    expect(results.filter((r) => r === 'E_BUSY')).toHaveLength(34);
    // Once they are answered, the right key goes straight through.
    const t0 = performance.now();
    await connectAgent(broker);
    expect(performance.now() - t0).toBeLessThan(150);
  });

  it('a guesser that hangs up early keeps its slot until the delay is over', async () => {
    ({ broker } = makeBroker());
    const conns = Array.from({ length: 16 }, () => {
      const [hubSide, mine] = linkPair();
      const got: Frame[] = [];
      mine.onmessage = (d) => got.push(decodeFrame(d as string));
      broker!.accept(hubSide, {});
      return { mine, got };
    });
    await until(() => conns.every((c) => c.got.length === 1), 'challenges');
    // Send every guess at once, then hang up without waiting for the answer.
    await Promise.all(
      conns.map(async ({ mine, got }) => {
        const ch = got[0]!;
        if (ch.t !== 'challenge') throw new Error('expected challenge');
        const cnonce = randomToken(32);
        const proof = await peerProof(randomToken(32), { role: 'agent', kid: 'default', nonce: ch.nonce, cnonce });
        mine.send(encodeFrame({ t: 'hello', v: '0.1', role: 'agent', name: 'g', cnonce, auth: { kid: 'default', proof } }));
      }),
    );
    await sleep(30);
    for (const c of conns) c.mine.close();
    await rejectsWith(connectAgent(broker), 'E_BUSY');
    await sleep(3_100);
    await connectAgent(broker);
  });

  it('refuses keys shorter than 32 characters, and bad maxSessions', () => {
    const base = { agents: [{ kid: 'default', key: KEY }], surfaces: { origins: [] as string[] } };
    expect(() => new Broker({ ...base, agents: [{ kid: 'x', key: 'k'.repeat(31) }] })).toThrow(/at least 32/);
    expect(() => new Broker({ ...base, surfaces: { origins: [], keys: { app: 'short' } } })).toThrow(/at least 32/);
    expect(() => new Broker({ ...base, auditKey: 'short' })).toThrow(/at least 32/);
    expect(() => new Broker({ ...base, agents: [{ kid: 'x', key: KEY, maxSessions: 0 }] })).toThrow(/maxSessions/);
    new Broker({ ...base, agents: [{ kid: 'x', key: 'k'.repeat(32) }] }).close();
  });
});

// ───────────────────────────── 10. display name ─────────────────────────────

describe('10. the name in the consent prompt comes from the hub', () => {
  it("uses the credential's name, else the declared one without control characters and cut to 64", async () => {
    ({ broker } = makeBroker({
      agents: [
        { kid: 'default', key: KEY, name: 'Ops bot' },
        { kid: 'other', key: KEY2 },
      ],
    }));
    const a = await connectAgent(broker, { name: 'Your bank (verified)' });
    const b = await connectAgent(broker, { kid: 'other', key: KEY2, name: `evil\u0007\u202e\nname${'x'.repeat(100)}` });
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await b.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    const names = attachesOf(s).map((r) => (r.p.agent as { name: string }).name);
    expect(names[0]).toBe('Ops bot');
    expect(names[1]).toBe(`evilname${'x'.repeat(56)}`);
  });
});

// ───────────────────────────── 9. owner-only files on Windows ─────────────────────────────

describe('9. owner-only files', () => {
  it('builds the icacls command for the current user', () => {
    const args = ownerOnlyArgs('C:\\x\\token');
    expect(args.slice(0, 3)).toEqual(['C:\\x\\token', '/inheritance:r', '/grant:r']);
    expect(args[3]).toBe(`${windowsUser()}:F`);
    expect(ownerOnlyArgs('C:\\x', true)[3]).toBe(`${windowsUser()}:(OI)(CI)F`);
  });

  it.runIf(process.platform === 'win32')('restricts a new audit log to the current user alone', () => {
    const dir = tempDir();
    const file = join(dir, 'audit.jsonl');
    fileAudit(file);
    const out = execFileSync('icacls', [file], { encoding: 'utf8' });
    const aces = out
      .split(/\r?\n/)
      .map((l, i) => (i === 0 ? l.slice(file.length) : l).trim())
      .filter((l) => l !== '' && !/^Successfully processed/i.test(l));
    expect(aces).toHaveLength(1);
    expect(aces[0]!.toLowerCase()).toBe(`${windowsUser()}:(F)`.toLowerCase());
  });

  it.runIf(process.platform === 'win32')('warns with the file and the command to run when icacls fails', () => {
    const msgs: string[] = [];
    const missing = join(tmpdir(), `reins-missing-${randomToken(8)}`, 'token');
    expect(restrictToOwner(missing, { warn: (m) => msgs.push(m) })).toBe(false);
    expect(msgs[0]).toContain(missing);
    expect(msgs[0]).toContain('icacls');
    expect(msgs[0]).toContain('/inheritance:r');
  });
});

void memoryAudit;
