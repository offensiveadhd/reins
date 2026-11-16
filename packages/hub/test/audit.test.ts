import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson, hmacSha256, randomToken, sha256 } from '@reins/core';
import { fileAudit, verifyAuditChain } from '../src/index.js';
import type { AuditRecord, Broker } from '../src/index.js';
import { AUDIT_KEY, KEY, connectAgent, connectSurface, makeBroker, rejectsWith, until } from './helpers.js';

let broker: Broker | undefined;
afterEach(() => {
  broker?.close();
  broker = undefined;
});

const SECRET_ARG = 'secret-sku-value-7781';

describe('audit log', () => {
  it('records the listed kinds, digests arguments and never logs secrets', async () => {
    const made = makeBroker({ policy: { profile: 'open', actions: { 'admin.*': 'deny' } } });
    broker = made.broker;
    const { audit } = made;
    await rejectsWith(connectAgent(broker, { key: randomToken(32) }), 'E_AUTH');
    const a = await connectAgent(broker);
    await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['observe', 'act', 'ui', 'show', 'nav'] });
    await a.peer.request('observe', { s: 's1' });
    await a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: SECRET_ARG } });
    await rejectsWith(a.peer.request('act', { s: 's1', a: 'admin.refund', args: { order: SECRET_ARG } }), 'E_DENIED');
    await a.peer.request('ui.type', { s: 's1', h: 'e1', text: SECRET_ARG });
    await a.peer.request('show.view', { s: 's1', view: 'chart', data: { title: SECRET_ARG } });
    await a.peer.request('nav.go', { s: 's1', url: '/menu' });
    await a.peer.request('surface.detach', { s: 's1' });
    await rejectsWith(a.peer.request('observe', { s: 's1' }), 'E_NOT_ATTACHED');
    a.peer.bye();
    await until(() => audit.records.some((r) => r.kind === 'disconnect'), 'disconnect record');

    const rs = audit.records;
    const kinds = new Set(rs.map((r) => r.kind));
    for (const k of ['connect', 'attach', 'detach', 'grant.end', 'request', 'disconnect']) expect(kinds).toContain(k);
    expect(rs.find((r) => r.kind === 'connect' && r.outcome === 'E_AUTH')).toMatchObject({ role: 'agent', kid: 'default' });
    expect(rs.find((r) => r.kind === 'connect' && r.outcome === 'ok' && r.role === 'surface')).toMatchObject({ surface: 's1', origin: 'http://localhost:5173' });
    const all = rs.filter((r) => r.kind === 'request');
    // Every request that reached the surface has an `accepted` record before its outcome.
    expect(all.map((r) => `${r.method}:${r.outcome}`)).toEqual([
      'act:accepted',
      'act:ok',
      'act:E_DENIED',
      'ui.type:accepted',
      'ui.type:ok',
      'show.view:accepted',
      'show.view:ok',
      'nav.go:accepted',
      'nav.go:ok',
      'observe:E_NOT_ATTACHED',
    ]);
    for (const r of all.filter((x) => x.outcome === 'ok')) {
      const acc = rs.find((x) => x.seq === r.ref)!;
      expect(acc).toMatchObject({ outcome: 'accepted', method: r.method, agent: r.agent, surface: r.surface, args: r.args });
      expect(acc.seq).toBeLessThan(r.seq);
    }
    // The hub's own refusal is one record, with no `accepted` before it.
    expect(all.find((r) => r.outcome === 'E_DENIED')!.ref).toBeUndefined();
    const reqs = all.filter((r) => r.outcome !== 'accepted');
    // observe is not audited when it succeeds.
    const act = reqs[0]!;
    expect(act).toMatchObject({ agent: 'a1', surface: 's1', action: 'cart.add' });
    // Keyed broker: the args digest is an HMAC under the audit key (R2-H12).
    expect(act.args).toBe(await hmacSha256(AUDIT_KEY, canonicalJson({ a: 'cart.add', args: { sku: SECRET_ARG } })));
    expect(typeof act.ms).toBe('number');
    const attach = rs.filter((r) => r.kind === 'attach');
    expect(attach.map((r) => r.outcome)).toEqual(['accepted', 'ok']);
    expect(attach[1]!.ref).toBe(attach[0]!.seq);
    expect(rs.find((r) => r.kind === 'grant.end')).toMatchObject({ outcome: 'agent', agent: 'a1', surface: 's1' });

    const text = JSON.stringify(rs);
    expect(text).not.toContain(SECRET_ARG);
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/proof/i);

    // seq order and chain order agree.
    expect(rs.map((r) => r.seq)).toEqual(rs.map((_, i) => i + 1));
    expect(await verifyAuditChain(rs, { key: AUDIT_KEY })).toEqual({ ok: true });
    expect(await verifyAuditChain(rs, { key: AUDIT_KEY, head: broker.auditHead()! })).toEqual({ ok: true });
  });

  it('detects tampering and deletion (unkeyed chain)', async () => {
    const made = makeBroker({ auditKey: undefined });
    broker = made.broker;
    const a = await connectAgent(broker);
    await connectSurface(broker);
    await a.peer.request('surface.attach', { s: 's1', scopes: ['act'] });
    await a.peer.request('act', { s: 's1', a: 'cart.add', args: { sku: 'x' } });
    await until(() => made.audit.records.some((r) => r.kind === 'request'));
    const rs = made.audit.records;
    expect(rs.length).toBeGreaterThanOrEqual(4);
    expect(await verifyAuditChain(rs)).toEqual({ ok: true });

    const edited: AuditRecord[] = rs.map((r) => ({ ...r }));
    edited[2]!.outcome = 'E_DENIED';
    expect(await verifyAuditChain(edited)).toEqual({ ok: false, badSeq: 3 });

    const deleted = rs.filter((_, i) => i !== 1);
    expect((await verifyAuditChain(deleted)).ok).toBe(false);

    const firstGone = rs.slice(1);
    expect((await verifyAuditChain(firstGone)).ok).toBe(false);

    // Re-hashing an edited record does not help: the next record's prev no longer matches.
    const rehashed: AuditRecord[] = rs.map((r) => ({ ...r }));
    rehashed[1]!.outcome = 'forged';
    const { hash: _h, ...rest } = rehashed[1]!;
    rehashed[1]!.hash = await sha256(`${rehashed[1]!.prev}\n${canonicalJson(rest)}`);
    expect(await verifyAuditChain(rehashed)).toEqual({ ok: false, badSeq: 3 });
  });

  it('fileAudit appends JSON lines and continues the chain across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reins-audit-'));
    try {
      const path = join(dir, 'sub', 'audit.log');
      for (let run = 0; run < 2; run++) {
        const made = makeBroker({ audit: fileAudit(path, { key: AUDIT_KEY }) });
        broker = made.broker;
        const a = await connectAgent(broker);
        a.peer.bye();
        await until(() => readFileSync(path, 'utf8').split('\n').filter(Boolean).length === 2 * (run + 1), 'records on disk');
        broker.close();
      }
      const records = readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as AuditRecord);
      expect(records.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
      expect(await verifyAuditChain(records, { key: AUDIT_KEY })).toEqual({ ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
