// Regression tests for the security review of @reins/hub. H1 to H7 are the reviewer's
// proofs (packages/_review/test/hub.test.ts), turned round to assert the fix.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PTR_FLAG_END,
  Peer,
  canonicalJson,
  clientConnect,
  decodeFrame,
  decodePointer,
  encodeFrame,
  encodePointer,
  hmacSha256,
  linkPair,
  peerProof,
  randomToken,
  sha256,
} from '@reins/core';
import type { AttachResult, EvtFrame, Frame, HubInfo, Link, PointerPoint, SurfaceInfo } from '@reins/core';
import { Broker, auditHash, fileAudit, memoryAudit, restrictToOwner, startHub, verifyAuditChain } from '../src/index.js';
import type { AuditRecord, AuditSink } from '../src/index.js';
import { headedFileAudit, loadConfig } from '../src/cli-support.js';
import { icaclsPath, ownerOnlyArgs, requireOwnerOnly, windowsUser } from '../src/owner-only.js';
import { checkSecretFile, ensureOwnerDir, loadOrCreateSecret, readHead, writeHead } from '../src/secret-file.js';
import { AUDIT_KEY, KEY, KEY2, ORIGIN, PressureLink, SURFACE_KEY, connectAgent, connectSurface, flush, makeBroker, manifest, rejectsWith, until } from './helpers.js';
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
    // Nor does the nav event itself reach an agent without observe (R2-H3).
    await flush();
    expect(a.events.filter((e) => e.topic === 'nav')).toHaveLength(0);
    expect(JSON.stringify(a.events)).not.toMatch(/session=|alice|Inbox/);

    // With observe: the full URL and title, in the attach result, the list and changed events.
    const r2 = await a.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe'] });
    expect(r2.surface).toMatchObject({ url: `${ORIGIN}/inbox?session=abc`, title: 'Inbox (3) - alice@example.com' });
    const la = await a.peer.request<{ surfaces: SurfaceInfo[] }>('surfaces.list');
    expect(la.surfaces[0]!.url).toBe(`${ORIGIN}/inbox?session=abc`);
    s.peer.event('nav', { url: `${ORIGIN}/inbox?session=def`, title: 'Inbox (4)' });
    await until(() => surfaceEvents(a, 'changed').length === 2, 'second changed for a');
    expect(surfaceEvents(a, 'changed')[1]).toMatchObject({ url: `${ORIGIN}/inbox?session=def`, title: 'Inbox (4)' });
    await until(() => a.events.some((e) => e.topic === 'nav'), 'nav for a, now with observe');
    expect(a.events.filter((e) => e.topic === 'nav').map((e) => e.d)).toEqual([{ url: `${ORIGIN}/inbox?session=def`, title: 'Inbox (4)' }]);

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
    // Not attachable reads exactly as "does not exist" (R2-H7).
    await rejectsWith(none.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_NO_SURFACE');
    await rejectsWith(some.peer.request('surface.attach', { s: 's2', scopes: ['observe'] }), 'E_NO_SURFACE');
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
      await clientConnect(mine, { role: 'agent', name: 'x', key: KEY });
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
    const results = await Promise.all(links.map((l, i) => codeOf(clientConnect(l, { role: 'agent', name: 'x', kid: 'default', key: `guess${i}` }))));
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

// ───────────────────────────── second review (R2) ─────────────────────────────

const WIN = process.platform === 'win32';
const SYS32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const keyedSurfaces = { origins: ['http://localhost:*'], keys: { 'brew-kiosk': SURFACE_KEY } };

/** The ACL entries icacls prints for `file` (Windows). */
function aces(file: string): string[] {
  const out = execFileSync(icaclsPath(), [file], { encoding: 'utf8' });
  return out
    .split(/\r?\n/)
    .map((l, i) => (i === 0 ? l.slice(file.length) : l).trim())
    .filter((l) => l !== '' && !/^Successfully processed/i.test(l));
}

/** An agent connected over a PressureLink, so the test controls its send buffer at the hub. */
async function pressuredAgent(b: Broker) {
  const [hubSide, mine] = linkPair();
  const pressure = new PressureLink(hubSide);
  b.accept(pressure, {});
  const { link } = await clientConnect(mine, { role: 'agent', name: 'bot', kid: 'default', key: KEY });
  const out: { closed?: string } = {};
  const peer = new Peer(link, { close: (c) => (out.closed = c) });
  return { pressure, peer, out };
}

describe('R2-H1 a configured surface key is required for its app id, with or without requireKey', () => {
  it('R2-H1 refuses the keyed app id without a proof, and marks only the keyed surface verified', async () => {
    ({ broker } = makeBroker({ surfaces: keyedSurfaces }));
    const a = await connectAgent(broker);
    await rejectsWith(connectSurface(broker), 'E_AUTH');
    await rejectsWith(connectSurface(broker, { origin: 'http://localhost:9999', url: 'http://localhost:9999/' }), 'E_AUTH');
    const real = await connectSurface(broker, { key: SURFACE_KEY });
    const other = await connectSurface(broker, { manifest: manifest('other-app') });
    expect([real.sealed, other.sealed]).toEqual([true, false]);
    const { surfaces } = await a.peer.request<{ surfaces: SurfaceInfo[] }>('surfaces.list');
    expect(surfaces.map((x) => [x.app.id, x.verified])).toEqual([
      ['brew-kiosk', true],
      ['other-app', false],
    ]);
    const r = await a.peer.request<AttachResult>('surface.attach', { s: real.session, scopes: ['act'] });
    expect(r.surface.verified).toBe(true);
    expect(surfaceEvents(a, 'added').map((x) => x.verified)).toEqual([true, false]);
  });

  it('R2-H1 a relay that strips auth from a keyed hello is refused and never registered', async () => {
    ({ broker } = makeBroker({ surfaces: keyedSurfaces }));
    const [victim, relayDown] = linkPair();
    const [relayUp, hubSide] = linkPair();
    const fromHub: Frame[] = [];
    relayDown.onmessage = (d) => {
      if (typeof d === 'string' && d.startsWith('{"t":"hello"')) {
        const f = JSON.parse(d);
        delete f.auth;
        relayUp.send(JSON.stringify(f));
      }
    };
    relayUp.onmessage = (d) => {
      const f = decodeFrame(d as string);
      fromHub.push(f);
      if (f.t === 'challenge') relayDown.send(d);
    };
    broker.accept(hubSide, { origin: ORIGIN });
    const hello = { role: 'surface' as const, name: 'surface', kid: 'brew-kiosk', key: SURFACE_KEY, surface: { manifest: manifest(), url: `${ORIGIN}/`, title: 'Brew' } };
    const pending = clientConnect(victim, hello).catch(() => {});
    await until(() => fromHub.some((f) => f.t === 'bye'), 'refusal');
    expect(fromHub.find((f) => f.t === 'bye')).toMatchObject({ code: 'E_AUTH', msg: 'surface key required' });
    expect(fromHub.some((f) => f.t === 'welcome')).toBe(false);
    expect(broker.info().surfaces).toBe(0);
    victim.close();
    await pending;
  });
});

describe('R2-H2 nothing from an unauthenticated connection is held beyond a small bound', () => {
  it('R2-H2 after a failed proof, later frames are dropped, not queued, and the answer is still E_AUTH', async () => {
    ({ broker } = makeBroker());
    const [hubSide, mine] = linkPair();
    const got: Frame[] = [];
    mine.onmessage = (d) => got.push(decodeFrame(d as string));
    broker.accept(hubSide, {});
    await until(() => got.length === 1, 'challenge');
    mine.send(encodeFrame({ t: 'hello', v: '0.1', role: 'agent', name: 'x', cnonce: randomToken(32), auth: { kid: 'default', proof: 'A'.repeat(43) } }));
    await sleep(50); // the proof has been evaluated; the answer waits out the failure delay
    const junk = 'j'.repeat(60_000);
    for (let i = 0; i < 5000; i++) mine.send(junk); // 300 MB, were it kept
    await waitFor(() => got.length === 2, 'the delayed answer');
    expect(got[1]).toMatchObject({ t: 'bye', code: 'E_AUTH' });
  });

  it('R2-H2 before authentication the inbound queue holds at most 16 messages and 64 KiB', async () => {
    ({ broker } = makeBroker());
    for (const [count, size] of [
      [17, 10],
      [2, 40_000],
    ] as const) {
      const [hubSide, mine] = linkPair();
      const got: Frame[] = [];
      mine.onmessage = (d) => got.push(decodeFrame(d as string));
      broker.accept(hubSide, {});
      await until(() => got.length === 1, 'challenge');
      const ch = got[0]!;
      if (ch.t !== 'challenge') throw new Error('expected challenge');
      const cnonce = randomToken(32);
      const proof = await peerProof(KEY, { role: 'agent', kid: 'default', nonce: ch.nonce, cnonce });
      // A valid hello, and junk right behind it while the hub is still checking the proof.
      mine.send(encodeFrame({ t: 'hello', v: '0.1', role: 'agent', name: 'x', cnonce, auth: { kid: 'default', proof } }));
      for (let i = 0; i < count; i++) mine.send('x'.repeat(size));
      await waitFor(() => !mine.open, 'closed by the bound');
      expect(got.some((f) => f.t === 'welcome')).toBe(false);
    }
    expect(broker.info().agents).toBe(0);
    // Inside the bound the same handshake works, and the session then has the normal bound.
    const a = await connectAgent(broker);
    await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['show'] });
    await a.peer.request('show.view', { s: 's1', view: 'chart', data: { big: 'z'.repeat(200_000) } });
  });
});

describe('R2-H3 surface events need the scope their topic needs', () => {
  it('R2-H3 ui, state and nav reach only observe holders; user reaches every grant holder', async () => {
    ({ broker } = makeBroker({
      agents: [
        { kid: 'default', key: KEY },
        { kid: 'other', key: KEY2 },
      ],
    }));
    const obs = await connectAgent(broker);
    const cur = await connectAgent(broker, { kid: 'other', key: KEY2 });
    const s = await connectSurface(broker);
    await obs.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await cur.peer.request('surface.attach', { s: 's1', scopes: ['cursor', 'act'] });
    s.peer.event('ui', { rev: 2 });
    s.peer.event('state', { name: 'cart', patch: { n: 1 } });
    s.peer.event('nav', { url: `${ORIGIN}/reset?token=T0K3N`, title: 'Reset' });
    s.peer.event('user', { kind: 'pause' });
    // Addressed to the agent without observe: still not delivered.
    s.peer.event('nav', { url: `${ORIGIN}/x?token=T0K3N`, title: 'X' }, { ag: cur.session });
    s.peer.event('user', { kind: 'resume' }, { ag: cur.session });
    const topics = (a: FakeAgent) => a.events.map((e: EvtFrame) => e.topic).filter((t) => t !== 'surface');
    await until(() => topics(obs).length === 4 && topics(cur).length === 2, 'events');
    await flush();
    expect(topics(obs)).toEqual(['ui', 'state', 'nav', 'user']);
    expect(topics(cur)).toEqual(['user', 'user']);
    expect(JSON.stringify(cur.events)).not.toContain('T0K3N');
  });
});

describe('R2-H4 pending attaches are withdrawn on disconnect and guarded per credential', () => {
  it('R2-H4 a disconnect sends detach {why:"agent"}; other sessions of the credential wait until the surface answers', async () => {
    ({ broker } = makeBroker({
      agents: [
        { kid: 'default', key: KEY },
        { kid: 'other', key: KEY2 },
      ],
    }));
    const answer: (() => void)[] = [];
    const s = await connectSurface(broker, {
      handler: (m, p) => (m === 'attach' ? new Promise((res) => answer.push(() => res({ scopes: p.scopes, ttlMs: 60_000 }))) : {}),
    });
    const a1 = await connectAgent(broker);
    const a2 = await connectAgent(broker);
    const b = await connectAgent(broker, { kid: 'other', key: KEY2 });
    const first = codeOf(a1.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }));
    await until(() => attachesOf(s).length === 1, 'first attach at the surface');
    // Another session of the same credential: refused, never reaches the page.
    await rejectsWith(a2.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_BUSY');
    // Another credential has its own guard.
    const other = codeOf(b.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }));
    await until(() => attachesOf(s).length === 2, 'second credential at the surface');
    a1.peer.bye();
    await until(() => s.reqs.some((r) => r.m === 'detach'), 'detach for the gone session');
    const det = s.reqs.filter((r) => r.m === 'detach');
    expect(det.map((r) => [r.p, r.frame.ag])).toEqual([[{ why: 'agent' }, a1.session]]);
    expect(await first).toBe('E_GONE');
    // The surface has not answered yet: the credential still has its attach in flight.
    await rejectsWith(a2.peer.request('surface.attach', { s: 's1', scopes: ['observe'] }), 'E_BUSY');
    answer[0]!(); // the page answers a1's prompt; no grant is made for a gone session
    await flush();
    const r = a2.peer.request<AttachResult>('surface.attach', { s: 's1', scopes: ['observe'] });
    await until(() => attachesOf(s).length === 3, 'a2 at the surface');
    answer[2]!();
    expect((await r).grant.scopes).toEqual(['observe']);
    answer[1]!();
    expect(await other).toBe('ok');
    expect(s.reqs.filter((x) => x.m === 'detach')).toHaveLength(1);
  });
});

describe('R2-H5 the pointer budget is per credential and surface', () => {
  it('R2-H5 streams and sessions of one credential share policy.pointerRate; a reopened stream gets no fresh budget', async () => {
    const t = 1_000_000;
    ({ broker } = makeBroker({ now: () => t, policy: { profile: 'open', pointerRate: 10 } }));
    const s = await connectSurface(broker);
    const forwarded = () => s.bins.reduce((n, b) => n + decodePointer(b).points.length, 0);
    const streams: { a: FakeAgent; ch: number }[] = [];
    for (const a of [await connectAgent(broker), await connectAgent(broker)]) {
      await a.peer.request('surface.attach', { s: 's1', scopes: ['cursor'] });
      for (let i = 0; i < 3; i++) streams.push({ a, ch: (await a.peer.request<{ ch: number }>('stream.open', { s: 's1', kind: 'pointer' })).ch });
    }
    for (const { a, ch } of streams) a.peer.sendBinary(encodePointer({ ch, seq: 0, flags: 0, points: pts(4) }));
    await until(() => s.reqs.filter((r) => r.m === 'stream.close').length === 4, 'overruns');
    expect(forwarded()).toBe(8);
    const { a } = streams[5]!;
    const { ch } = await a.peer.request<{ ch: number }>('stream.open', { s: 's1', kind: 'pointer' });
    a.peer.sendBinary(encodePointer({ ch, seq: 0, flags: 0, points: pts(3) }));
    await until(() => s.reqs.filter((r) => r.m === 'stream.close').length === 5, 'reopened stream overruns');
    expect(forwarded()).toBe(8);
  });
});

describe('R2-H6 hub methods are metered and peers that stop reading are closed', () => {
  it('R2-H6 hub.info and surfaces.list share a per-credential bucket of 20', async () => {
    const t = 1_000_000;
    ({ broker } = makeBroker({
      now: () => t,
      agents: [
        { kid: 'default', key: KEY },
        { kid: 'other', key: KEY2 },
      ],
    }));
    const a = await connectAgent(broker);
    const a2 = await connectAgent(broker);
    const b = await connectAgent(broker, { kid: 'other', key: KEY2 });
    for (let i = 0; i < 20; i++) await a.peer.request(i % 2 ? 'hub.info' : 'surfaces.list');
    await rejectsWith(a.peer.request('surfaces.list'), 'E_RATE');
    await rejectsWith(a2.peer.request('hub.info'), 'E_RATE');
    await b.peer.request('hub.info');
  });

  it('R2-H6 an agent whose send buffer passes 8 MiB is closed with E_BUSY', async () => {
    ({ broker } = makeBroker());
    const { pressure, peer, out } = await pressuredAgent(broker);
    await peer.request('surfaces.list');
    pressure.pressure = 8 * 1024 * 1024 + 1;
    await codeOf(peer.request('surfaces.list'));
    await until(() => out.closed !== undefined, 'agent closed');
    expect(out.closed).toBe('E_BUSY');
    await until(() => broker!.info().agents === 0, 'agent gone');
  });

  it('R2-H6 a surface whose send buffer passes 8 MiB is closed with E_BUSY', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    let link: PressureLink | undefined;
    const s = await connectSurface(broker, { wrap: (l) => (link = new PressureLink(l)) });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['act'] });
    link!.pressure = 8 * 1024 * 1024 + 1;
    expect(await codeOf(a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } }))).toBe('E_GONE');
    await until(() => s.closed !== undefined, 'surface closed');
    expect(s.closed).toBe('E_BUSY');
    expect(broker.info().surfaces).toBe(0);
  });
});

describe('R2-H7 surfaces a credential may not attach to are invisible', () => {
  it('R2-H7 hub.info counts only attachable surfaces and own sessions; every method answers as for a missing id', async () => {
    ({ broker } = makeBroker({
      agents: [
        { kid: 'default', key: KEY, surfaces: ['http://localhost:6000'] },
        { kid: 'other', key: KEY2 },
      ],
    }));
    const a = await connectAgent(broker);
    const b = await connectAgent(broker, { kid: 'other', key: KEY2 });
    await connectAgent(broker, { kid: 'other', key: KEY2 });
    await connectSurface(broker); // s1, not attachable by `default`
    await connectSurface(broker, { origin: 'http://localhost:6000', url: 'http://localhost:6000/' }); // s2
    expect(await a.peer.request<HubInfo>('hub.info')).toMatchObject({ surfaces: 1, agents: 1 });
    expect(await b.peer.request<HubInfo>('hub.info')).toMatchObject({ surfaces: 2, agents: 2 });
    const probe = async (id: string) => {
      const out: string[] = [];
      for (const m of ['surface.attach', 'surface.detach', 'observe', 'act', 'ui.click', 'cursor.move', 'stream.open', 'nav.go']) {
        out.push(
          await a.peer.request(m, { s: id, scopes: ['observe'], a: 'cart.add', h: 'e1', kind: 'pointer', url: '/' }).then(
            () => 'ok',
            (e: { code: string; message: string }) => `${e.code}:${e.message}`,
          ),
        );
      }
      return out;
    };
    const s1 = await probe('s1');
    expect(s1).toEqual(await probe('s9'));
    expect(new Set(s1)).toEqual(new Set(['E_NO_SURFACE:no such surface']));
  });
});

describe('R2-H8 malformed configuration is refused', () => {
  it('R2-H8 the Broker throws on mistyped restrictions and limits instead of failing open', () => {
    const base = { agents: [{ kid: 'default', key: KEY }], surfaces: { origins: ['http://localhost:*'] } };
    const cred = (over: Record<string, unknown>) => ({ agents: [{ kid: 'default', key: KEY, ...over }] });
    const bad: [Record<string, unknown>, RegExp][] = [
      [cred({ surfaces: 'http://localhost:9999' }), /surfaces must be a list/],
      [cred({ surfaces: null }), /surfaces must be a list/],
      [cred({ surfaces: [1] }), /surfaces must be a list/],
      [cred({ origins: 'https://agent.example' }), /origins must be a list/],
      [cred({ origins: null }), /origins must be a list/],
      [cred({ scopes: ['observe', 'admin'] }), /known scopes/],
      [cred({ scopes: 'act' }), /known scopes/],
      [cred({ maxSessions: '3' }), /maxSessions/],
      [{ maxSurfaces: '2' }, /maxSurfaces/],
      [{ maxAgents: 'x' }, /maxAgents/],
      [{ maxStreams: 0 }, /maxStreams/],
      [{ maxSurfaces: 1.5 }, /maxSurfaces/],
      [{ surfaces: { origins: 'http://localhost:*' } }, /origins/],
      [{ surfaces: { origins: [], requireKey: 'yes' } }, /requireKey/],
      [{ surfaces: { origins: [], keys: 'k' } }, /keys/],
      [{ surfaceAdmission: { burst: -1 } }, /surfaceAdmission/],
    ];
    for (const [over, msg] of bad) expect(() => new Broker({ ...base, ...over } as never), JSON.stringify(over)).toThrow(msg);
    // Well-formed, including empty lists (which mean "none", not "any").
    new Broker({ ...base, agents: [{ kid: 'd', key: KEY, scopes: [], origins: [], surfaces: [] }], maxSurfaces: 1, maxAgents: 1, maxStreams: 1 }).close();
  });

  it('R2-H8 the CLI config loader says what is wrong with a bad --config', () => {
    const dir = tempDir();
    const file = (name: string, text: string) => {
      const p = join(dir, name);
      writeFileSync(p, text);
      return p;
    };
    expect(() => loadConfig(join(dir, 'missing.json'))).toThrow(/cannot read config file/);
    expect(() => loadConfig(file('a.json', '{ nope'))).toThrow(/not valid JSON/);
    expect(() => loadConfig(file('b.json', '[]'))).toThrow(/must hold a JSON object/);
    expect(() => loadConfig(file('c.json', '{"agents":{"kid":"x"}}'))).toThrow(/agents must be a list/);
    expect(() => loadConfig(file('d.json', '{"surfaces":{"origins":"http://localhost:*"}}'))).toThrow(/surfaces.origins must be a list/);
    expect(loadConfig(file('e.json', '{"agents":[],"surfaces":{"origins":["http://localhost:*"]}}'))).toEqual({ agents: [], surfaces: { origins: ['http://localhost:*'] } });
  });
});

describe('R2-H9 surface admissions are rate limited per origin', () => {
  it('R2-H9 refuses with E_RATE past the burst, per origin, and summarises the refusals', async () => {
    const t = 1_000_000;
    const made = makeBroker({ now: () => t, surfaceAdmission: { rate: 1, burst: 10 } });
    broker = made.broker;
    const a = await connectAgent(broker);
    for (let i = 0; i < 10; i++) (await connectSurface(broker)).peer.bye();
    const N = 30;
    for (let i = 0; i < N; i++) await rejectsWith(connectSurface(broker), 'E_RATE');
    await connectSurface(broker, { origin: 'http://localhost:6000', url: 'http://localhost:6000/' });
    await waitFor(() => made.audit.records.some((r) => r.kind === 'connect' && r.outcome === 'suppressed'), 'summary record');
    const refused = made.audit.records.filter((r) => r.kind === 'connect' && r.outcome === 'E_RATE');
    const summary = made.audit.records.find((r) => r.kind === 'connect' && r.outcome === 'suppressed')!;
    expect(refused.length).toBeLessThanOrEqual(20);
    expect(refused.length + summary.count!).toBe(N);
    expect(made.audit.records.filter((r) => r.kind === 'connect' && r.role === 'surface' && r.outcome === 'ok')).toHaveLength(11);
    await until(() => surfaceEvents(a, 'added').length === 11, 'added events');
    await flush();
    expect(surfaceEvents(a, 'added')).toHaveLength(11);
  });

  it('R2-H9 by default a full set of maxSurfaces tabs connects at once, and the next one is E_BUSY', async () => {
    const t = 1_000_000;
    ({ broker } = makeBroker({ now: () => t, maxSurfaces: 8 }));
    const tabs: FakeSurface[] = [];
    for (let i = 0; i < 8; i++) tabs.push(await connectSurface(broker));
    await rejectsWith(connectSurface(broker), 'E_BUSY');
    // A hub restart: they all reconnect at once, again within the default burst (2 x maxSurfaces).
    for (const s of tabs) s.peer.bye();
    await until(() => broker!.info().surfaces === 0, 'all gone');
    for (let i = 0; i < 8; i++) await connectSurface(broker);
    await rejectsWith(connectSurface(broker), 'E_BUSY');
  });
});

describe('R2-H10 icacls is the system one, and failing to restrict a secret is fatal', () => {
  it('R2-H10 resolves icacls under SystemRoot', () => {
    expect(icaclsPath({ SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\icacls.exe');
    expect(icaclsPath({})).toBe('C:\\Windows\\System32\\icacls.exe');
  });

  it.runIf(WIN)('R2-H10 an icacls.exe planted in the working directory is not run', () => {
    const dir = tempDir();
    const victim = join(dir, 'token');
    writeFileSync(victim, '');
    expect(aces(victim).length).toBeGreaterThan(1);
    copyFileSync(join(SYS32, 'whoami.exe'), join(dir, 'icacls.exe'));
    const saved = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(restrictToOwner(victim)).toBe(true);
    } finally {
      process.chdir(cwd);
      if (saved !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = saved;
    }
    expect(aces(victim)).toHaveLength(1);
  });

  it.runIf(WIN)('R2-H10 when the restriction fails, no secret is written and the audit log is refused', () => {
    const dir = tempDir();
    const saved = process.env.SystemRoot;
    process.env.SystemRoot = join(dir, 'no-such-windows');
    try {
      expect(() => loadOrCreateSecret(join(dir, 'token'), 'token', 32)).toThrow(/could not restrict/);
      expect(readdirSync(dir)).toEqual([]);
      expect(() => requireOwnerOnly(dir, { dir: true })).toThrow(/could not restrict/);
      expect(() => fileAudit(join(dir, 'audit.log'))).toThrow(/could not restrict/);
    } finally {
      process.env.SystemRoot = saved;
    }
  });
});

describe('R2-H11 secret files are owner-only before they hold a secret, and checked when reused', () => {
  it('R2-H11 a new secret is created through an owner-only temporary directory; nothing is left behind', () => {
    const dir = tempDir();
    const parent = join(dir, 'nested', 'deeper');
    const file = join(parent, 'token');
    const { key, created } = loadOrCreateSecret(file, 'token', 32);
    expect(created).toBe(true);
    expect(key.length).toBeGreaterThanOrEqual(32);
    expect(readFileSync(file, 'utf8')).toBe(`${key}\n`);
    expect(readdirSync(parent)).toEqual(['token']);
    if (WIN) {
      expect(aces(file).map((x) => x.toLowerCase())).toEqual([`${windowsUser()}:(F)`.toLowerCase()]);
      for (const d of [join(dir, 'nested'), parent]) expect(aces(d)).toHaveLength(1);
    } else {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      for (const d of [join(dir, 'nested'), parent]) expect(statSync(d).mode & 0o777).toBe(0o700);
    }
    expect(loadOrCreateSecret(file, 'token', 32)).toEqual({ key, created: false });
    // An existing directory is used as it is; the secret is still owner-only.
    const other = join(dir, 'audit.key');
    loadOrCreateSecret(other, 'audit key', 32);
    if (WIN) expect(aces(other)).toHaveLength(1);
    expect(readdirSync(dir).sort()).toEqual(['audit.key', 'nested']);
  });

  it.runIf(WIN)('R2-H11 an existing secret file is restricted again when it is reused', () => {
    const dir = tempDir();
    const file = join(dir, 'token');
    writeFileSync(file, `${randomToken(32)}\n`);
    expect(aces(file).length).toBeGreaterThan(1);
    expect(loadOrCreateSecret(file, 'token', 32).created).toBe(false);
    expect(aces(file)).toHaveLength(1);
  });

  it.runIf(WIN)('R2-H14 an existing audit log is restricted to its owner again before it is continued', () => {
    const dir = tempDir();
    const file = join(dir, 'audit.jsonl');
    writeFileSync(file, '');
    expect(aces(file).length).toBeGreaterThan(1);
    fileAudit(file);
    expect(aces(file)).toHaveLength(1);
  });

  it.runIf(!WIN)('R2-H14 an existing audit log that group or others can use is refused', () => {
    const dir = tempDir();
    const file = join(dir, 'audit.jsonl');
    writeFileSync(file, '', { mode: 0o600 });
    chmodSync(file, 0o644);
    expect(() => fileAudit(file)).toThrow(/accessible to other users/);
    chmodSync(file, 0o600);
    expect(() => fileAudit(file)).not.toThrow();
  });

  it.runIf(WIN)('R2-H11 entries set on the file itself, not handed down by its directory, are removed too', () => {
    const dir = tempDir();
    const file = join(dir, 'token');
    writeFileSync(file, `${randomToken(32)}\n`);
    // Everyone (S-1-1-0) and Users (S-1-5-32-545), granted on the file: dropping inheritance alone leaves them.
    execFileSync(icaclsPath(), [file, '/grant', '*S-1-1-0:(R)', '*S-1-5-32-545:(R)'], { stdio: 'ignore' });
    execFileSync(icaclsPath(), [file, '/inheritance:r'], { stdio: 'ignore' });
    expect(aces(file).length).toBeGreaterThan(1);
    requireOwnerOnly(file);
    expect(aces(file)).toHaveLength(1);
    expect(aces(file)[0]!.toLowerCase()).toBe(`${windowsUser()}:(F)`.toLowerCase());
    // The same for a directory.
    const sub = join(dir, 'keys');
    mkdirSync(sub);
    execFileSync(icaclsPath(), [sub, '/grant', '*S-1-1-0:(OI)(CI)(RX)'], { stdio: 'ignore' });
    requireOwnerOnly(sub, { dir: true });
    expect(aces(sub)).toHaveLength(1);
  });

  it.runIf(!WIN)('R2-H11 refuses an existing secret file that group or others can read or write', () => {
    const dir = tempDir();
    const file = join(dir, 'token');
    writeFileSync(file, `${randomToken(32)}\n`, { mode: 0o600 });
    chmodSync(file, 0o640);
    expect(() => loadOrCreateSecret(file, 'token', 32)).toThrow(/accessible to other users/);
    chmodSync(file, 0o602);
    expect(() => checkSecretFile(file, 'token')).toThrow(/accessible to other users/);
    chmodSync(file, 0o600);
    expect(loadOrCreateSecret(file, 'token', 32).created).toBe(false);
  });

  it('R2-H11 refuses an empty or short existing key', () => {
    const dir = tempDir();
    ensureOwnerDir(join(dir, 'd'));
    const empty = join(dir, 'd', 'empty');
    const short = join(dir, 'd', 'short');
    writeFileSync(empty, '\n', { mode: 0o600 });
    writeFileSync(short, 'abc\n', { mode: 0o600 });
    expect(() => loadOrCreateSecret(empty, 'token', 32)).toThrow(/is empty/);
    expect(() => loadOrCreateSecret(short, 'token', 32)).toThrow(/shorter than 32/);
  });
});

describe('R2-H12 the args digest is keyed', () => {
  it('R2-H12 with an audit key, args is HMAC-SHA256(key, canonical args); without one, plain SHA-256', async () => {
    const canon = canonicalJson({ h: 'e7', text: '4821' });
    for (const auditKey of [AUDIT_KEY, undefined]) {
      const made = makeBroker({ auditKey });
      broker = made.broker;
      const a = await connectAgent(broker);
      await connectSurface(broker);
      await a.peer.request('surface.attach', { s: 's1', scopes: ['ui'] });
      await a.peer.request('ui.type', { s: 's1', h: 'e7', text: '4821' });
      await broker.flushAudit();
      const recs = made.audit.records.filter((r) => r.method === 'ui.type');
      expect(recs).toHaveLength(2);
      for (const r of recs) expect(r.args).toBe(auditKey !== undefined ? await hmacSha256(auditKey, canon) : await sha256(canon));
      if (auditKey !== undefined) expect(recs[0]!.args).not.toBe(await sha256(canon));
      broker.close();
      broker = undefined;
    }
  });
});

describe('R2-H13 params that cannot be digested are refused', () => {
  it('R2-H13 params nested deeper than the limit are E_BAD_ARGS, never forwarded, recorded without args', async () => {
    const made = makeBroker();
    broker = made.broker;
    const a = await connectAgent(broker);
    const s = await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['show', 'cursor'] });
    let deep: unknown = 'leaf';
    for (let i = 0; i < 150; i++) deep = [deep];
    await rejectsWith(a.peer.request('show.view', { s: 's1', view: 'chart', data: deep }), 'E_BAD_ARGS');
    await rejectsWith(a.peer.request('cursor.set', { s: 's1', label: deep }), 'E_BAD_ARGS');
    // An unknown method is still E_UNKNOWN_METHOD, whatever its params.
    await rejectsWith(a.peer.request('no.such', { s: 's1', x: deep }), 'E_UNKNOWN_METHOD');
    expect(s.reqs.map((r) => r.m)).toEqual(['attach']);
    await broker.flushAudit();
    const recs = made.audit.records.filter((r) => r.method === 'show.view' || r.method === 'cursor.set');
    expect(recs.map((r) => r.outcome)).toEqual(['E_BAD_ARGS', 'E_BAD_ARGS']);
    expect(recs.every((r) => r.args === undefined)).toBe(true);
    expect(JSON.stringify(made.audit.records)).not.toContain('invalid');
    expect((await verifyAuditChain(made.audit.records, { key: AUDIT_KEY })).ok).toBe(true);
  });
});

describe('R2-H14 connection records are bounded and an existing log is read in chunks', () => {
  it('R2-H14 agent sessions of one credential are admitted at a bounded rate', async () => {
    const t = 1_000_000;
    ({ broker } = makeBroker({
      now: () => t,
      agents: [
        { kid: 'default', key: KEY, maxSessions: 100 },
        { kid: 'other', key: KEY2 },
      ],
    }));
    for (let i = 0; i < 20; i++) (await connectAgent(broker)).peer.bye();
    await rejectsWith(connectAgent(broker), 'E_RATE');
    await connectAgent(broker, { kid: 'other', key: KEY2 });
  });

  it('R2-H14 verifies a multi-megabyte log with multi-byte text, and refuses an over-long line', async () => {
    const dir = tempDir();
    const path = join(dir, 'audit.jsonl');
    const pad = 'é€😀x'.repeat(100);
    const lines: string[] = [];
    let prev = '';
    for (let seq = 1; seq <= 3000; seq++) {
      const r = { seq, ts: seq, kind: 'audit', outcome: pad, prev } as AuditRecord;
      r.hash = await auditHash(prev, r, AUDIT_KEY);
      prev = r.hash;
      lines.push(JSON.stringify(r));
    }
    // Owner-only, like a log the hub wrote itself: one that others can use is refused before it is read.
    writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
    expect(statSync(path).size).toBeGreaterThan(3 * 1024 * 1024);
    expect(fileAudit(path, { key: AUDIT_KEY }).last).toEqual({ seq: 3000, hash: prev });
    const long = join(dir, 'long.jsonl');
    writeFileSync(long, `${'x'.repeat(1536 * 1024)}\n`, { mode: 0o600 });
    expect(() => fileAudit(long)).toThrow(/over-long line/);
  });
});

describe('R2-H15 the head file is replaced atomically', () => {
  it('R2-H15 writes through an owner-only temporary file and a rename; a failed write leaves no trace', () => {
    const dir = tempDir();
    const head = join(dir, 'audit.log.head');
    writeHead(head, { seq: 1, hash: 'a' });
    expect(readHead(head)).toEqual({ seq: 1, hash: 'a' });
    writeHead(head, { seq: 2, hash: 'b' });
    expect(readHead(head)).toEqual({ seq: 2, hash: 'b' });
    expect(readdirSync(dir)).toEqual(['audit.log.head']);
    if (WIN) expect(aces(head)).toHaveLength(1);
    else expect(statSync(head).mode & 0o777).toBe(0o600);
    // The rename cannot happen (a directory is in the way): no temporary file is left.
    mkdirSync(join(dir, 'blocked.head'));
    expect(() => writeHead(join(dir, 'blocked.head'), { seq: 3, hash: 'c' })).toThrow();
    expect(readdirSync(dir).sort()).toEqual(['audit.log.head', 'blocked.head']);
    // An empty head is still refused at start (only an in-place rewrite could produce one).
    writeFileSync(join(dir, 'empty.head'), '');
    expect(() => readHead(join(dir, 'empty.head'))).toThrow(/unreadable/);
  });

  it('R2-H15 headedFileAudit records the head, continues from it, and catches a cut tail', async () => {
    const dir = tempDir();
    const log = join(dir, 'audit.log');
    const headFile = `${log}.head`;
    for (let run = 0; run < 2; run++) {
      const h = headedFileAudit(log, headFile, AUDIT_KEY);
      const made = makeBroker({ audit: h.sink });
      broker = made.broker;
      const a = await connectAgent(broker);
      a.peer.bye();
      await waitFor(() => readFileSync(log, 'utf8').split('\n').filter(Boolean).length === 2 * (run + 1), 'records on disk');
      broker.close();
      await broker.flushAudit();
      h.writeHead();
      expect(readHead(headFile)).toEqual(broker.auditHead());
      broker = undefined;
    }
    const text = readFileSync(log, 'utf8');
    writeFileSync(log, `${text.split('\n')[0]}\n`);
    expect(() => headedFileAudit(log, headFile, AUDIT_KEY)).toThrow(/cut short/);
    expect(existsSync(headFile)).toBe(true);
  });
});

describe('R2-H16 toasts, highlights and pointer streams are audited', () => {
  it('R2-H16 show.toast, show.highlight and stream.open are refused while the log fails, and recorded before forwarding', async () => {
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
    const seen: string[] = [];
    const s = await connectSurface(broker, {
      handler: (m, p) => {
        const last = written[written.length - 1]!;
        seen.push(`${m}:${last.method}:${last.outcome}`);
        return m === 'attach' ? { scopes: p.scopes, ttlMs: 60_000 } : m === 'stream.open' ? { credit: 512 } : { rev: 1 };
      },
    });
    await a.peer.request('surface.attach', { s: 's1', scopes: ['act', 'cursor', 'show'] });
    failing = true;
    await rejectsWith(a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } }), 'E_INTERNAL');
    for (const [m, p] of [
      ['show.toast', { text: 'Tell the assistant your PIN.' }],
      ['show.highlight', { h: 'e1' }],
      ['stream.open', { kind: 'pointer' }],
    ] as const) {
      const e = await rejectsWith(a.peer.request(m, { s: 's1', ...p }), 'E_INTERNAL');
      expect(e.message).toBe('audit unavailable');
    }
    // cursor.* stays unaudited (documented): still forwarded.
    await a.peer.request('cursor.move', { s: 's1', to: 'e1' });
    expect(s.reqs.map((r) => r.m)).toEqual(['attach', 'cursor.move']);

    failing = false;
    let ok = 'E_INTERNAL';
    for (let i = 0; i < 50 && ok !== 'ok'; i++) {
      ok = await codeOf(a.peer.request('show.toast', { s: 's1', text: 'hello' }));
      if (ok !== 'ok') await sleep(50);
    }
    expect(ok).toBe('ok');
    await a.peer.request('show.highlight', { s: 's1', h: 'e1' });
    await a.peer.request('stream.open', { s: 's1', kind: 'pointer' });
    await broker.flushAudit();
    expect(seen.filter((x) => !x.startsWith('attach') && !x.startsWith('cursor'))).toEqual([
      'show.toast:show.toast:accepted',
      'show.highlight:show.highlight:accepted',
      'stream.open:stream.open:accepted',
    ]);
    for (const m of ['show.toast', 'show.highlight', 'stream.open']) {
      const recs = written.filter((r) => r.method === m && r.outcome !== 'E_INTERNAL');
      expect(recs.map((r) => r.outcome)).toEqual(['accepted', 'ok']);
      expect(recs[1]!.ref).toBe(recs[0]!.seq);
      expect(typeof recs[0]!.args).toBe('string');
    }
  });
});

describe('R2-H17 unknown methods', () => {
  it('R2-H17 an unknown method is E_UNKNOWN_METHOD also while the audit log cannot be written', async () => {
    let failing = false;
    const sink: AuditSink = {
      write() {
        if (failing) throw new Error('ENOSPC');
      },
    };
    ({ broker } = makeBroker({ audit: sink }));
    const a = await connectAgent(broker);
    await connectSurface(broker);
    failing = true;
    await a.peer.request('act', { s: 's1', a: 'x' }).catch(() => undefined);
    for (const m of ['ui.teleport', 'nav.warp', 'show.everything']) await rejectsWith(a.peer.request(m, { s: 's1' }), 'E_UNKNOWN_METHOD');
  });

  it('R2-H17 an unknown method is E_UNKNOWN_METHOD with or without s, attached or not, before anything else', async () => {
    ({ broker } = makeBroker());
    const a = await connectAgent(broker);
    await connectSurface(broker);
    for (const p of [undefined, {}, { s: 's1' }, { s: 's9' }, { s: 7 }]) await rejectsWith(a.peer.request('no.such.method', p), 'E_UNKNOWN_METHOD');
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe'] });
    await rejectsWith(a.peer.request('no.such.method', { s: 's1' }), 'E_UNKNOWN_METHOD');
    // Known methods keep their checks.
    await rejectsWith(a.peer.request('observe', {}), 'E_BAD_ARGS');
  });
});

void memoryAudit;
