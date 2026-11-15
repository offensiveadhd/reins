import { describe, expect, it } from 'vitest';
import {
  BIN_POINTER,
  PTR_FLAG_END,
  PTR_MAX_POINTS,
  ReinsError,
  binaryKind,
  decodeFrame,
  decodePointer,
  encodeFrame,
  encodePointer,
  utf8Length,
} from '../src/index.js';
import type { Frame } from '../src/index.js';

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof ReinsError ? e.code : 'not-reins';
  }
  return undefined;
}

const limits = { maxText: 1, maxBinary: 2, heartbeatMs: 3, reqTimeoutMs: 4, consentTimeoutMs: 5 };
const frames: Frame[] = [
  { t: 'challenge', v: ['0.1'], nonce: 'n', hub: { name: 'h', ver: '1' } },
  { t: 'hello', v: '0.1', role: 'agent', name: 'a', cnonce: 'c', auth: { kid: 'k', proof: 'p' } },
  { t: 'hello', v: '0.1', role: 'surface', name: 's', cnonce: 'c', surface: { manifest: { x: 1 } as never, url: 'http://x/', title: 't' } },
  { t: 'welcome', v: '0.1', session: 'a1', role: 'agent', limits, proof: 'p' },
  { t: 'req', id: 1, m: 'observe', p: { s: 's1' }, ag: 'a1', c: 1 },
  { t: 'req', id: 2, m: 'hub.info' },
  { t: 'res', re: 1, ok: true, r: { a: [1, null] } },
  { t: 'res', re: 1, ok: true },
  { t: 'res', re: 2, ok: false, e: { code: 'E_SCOPE', msg: 'no', data: { x: 1 } } },
  { t: 'evt', topic: 'ui', s: 's1', ag: 'a1', d: { rev: 3 } },
  { t: 'flow', ch: 1, credit: 128 },
  { t: 'ping', ts: 12.5 },
  { t: 'pong', ts: 12.5 },
  { t: 'bye', code: 'OK' },
  { t: 'bye', code: 'E_AUTH', msg: 'nope' },
];

describe('text frames', () => {
  it('round-trips every frame type', () => {
    for (const f of frames) expect(decodeFrame(encodeFrame(f))).toEqual(f);
  });

  it('drops unknown extra fields', () => {
    const f = decodeFrame(JSON.stringify({ t: 'ping', ts: 1, extra: 'x' }));
    expect(f).toEqual({ t: 'ping', ts: 1 });
    const r = decodeFrame(JSON.stringify({ t: 'req', id: 1, m: 'x', zzz: 1 }));
    expect(r).toEqual({ t: 'req', id: 1, m: 'x' });
  });

  it('rejects invalid JSON, non-objects and unknown types', () => {
    expect(code(() => decodeFrame('{'))).toBe('E_BAD_FRAME');
    expect(code(() => decodeFrame('[]'))).toBe('E_BAD_FRAME');
    expect(code(() => decodeFrame('null'))).toBe('E_BAD_FRAME');
    expect(code(() => decodeFrame('"ping"'))).toBe('E_BAD_FRAME');
    expect(code(() => decodeFrame('{"t":"nope"}'))).toBe('E_BAD_FRAME');
    expect(code(() => decodeFrame('{"ts":1}'))).toBe('E_BAD_FRAME');
    expect(code(() => decodeFrame(42 as unknown as string))).toBe('E_BAD_FRAME');
  });

  it('rejects missing or mistyped fields', () => {
    const bad = [
      { t: 'challenge', v: '0.1', nonce: 'n', hub: { name: 'h', ver: '1' } },
      { t: 'challenge', v: [1], nonce: 'n', hub: { name: 'h', ver: '1' } },
      { t: 'challenge', v: ['0.1'], nonce: 'n' },
      { t: 'hello', v: '0.1', role: 'admin', name: 'a', cnonce: 'c' },
      { t: 'hello', v: '0.1', role: 'agent', name: 'a' },
      { t: 'hello', v: '0.1', role: 'agent', name: 'a', cnonce: 'c', auth: { kid: 'k' } },
      { t: 'hello', v: '0.1', role: 'agent', name: 'a', cnonce: 'c', auth: null },
      { t: 'welcome', v: '0.1', session: 'a1', role: 'agent', limits: { ...limits, maxText: '1' } },
      { t: 'welcome', v: '0.1', session: 'a1', role: 'agent' },
      { t: 'req', id: '1', m: 'x' },
      { t: 'req', id: 1.5, m: 'x' },
      { t: 'req', id: -1, m: 'x' },
      { t: 'req', id: 1 },
      { t: 'req', id: 1, m: 'x', p: [] },
      { t: 'req', id: 1, m: 'x', c: 2 },
      { t: 'req', id: 1, m: 'x', ag: 5 },
      { t: 'res', re: 1 },
      { t: 'res', re: 1, ok: 'yes' },
      { t: 'res', re: 1, ok: false },
      { t: 'res', re: 1, ok: false, e: { code: 'E_X' } },
      { t: 'evt', d: 1 },
      { t: 'flow', ch: 1 },
      { t: 'flow', ch: 1, credit: 'x' },
      { t: 'ping' },
      { t: 'pong', ts: '1' },
      { t: 'bye' },
      { t: 'bye', code: 'OK', msg: 3 },
    ];
    for (const b of bad) expect(code(() => decodeFrame(JSON.stringify(b))), JSON.stringify(b)).toBe('E_BAD_FRAME');
  });

  it('enforces the size limit in UTF-8 bytes before parsing', () => {
    const f = encodeFrame({ t: 'bye', code: 'OK', msg: 'x'.repeat(100) });
    expect(code(() => decodeFrame(f, 50))).toBe('E_TOO_LARGE');
    // Not JSON at all, but too large wins because the size check runs first.
    expect(code(() => decodeFrame('{'.repeat(100), 50))).toBe('E_TOO_LARGE');
    const euro = String.fromCharCode(0x20ac);
    const multi = encodeFrame({ t: 'bye', code: 'OK', msg: euro.repeat(20) });
    expect(multi.length).toBeLessThan(60);
    expect(code(() => decodeFrame(multi, 60))).toBe('E_TOO_LARGE');
    expect(decodeFrame(multi, 100)).toEqual({ t: 'bye', code: 'OK', msg: euro.repeat(20) });
  });

  it('keeps __proto__ in params as plain data', () => {
    const f = decodeFrame('{"t":"req","id":1,"m":"act","p":{"__proto__":{"polluted":1}}}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(f.t === 'req' && Object.prototype.hasOwnProperty.call(f.p, '__proto__')).toBe(true);
  });
});

describe('utf8Length', () => {
  it('counts bytes like TextEncoder', () => {
    const samples = ['', 'abc', String.fromCharCode(0xe9), String.fromCharCode(0x20ac), String.fromCodePoint(0x1f600), 'a' + String.fromCharCode(0xd800) + 'b', String.fromCharCode(0xdc00)];
    const enc = new TextEncoder();
    for (const s of samples) expect(utf8Length(s)).toBe(enc.encode(s).length);
  });
});

describe('pointer frames', () => {
  it('round-trips within quantisation', () => {
    const f = { ch: 7, seq: 4_000_000_000, flags: PTR_FLAG_END, points: [{ x: 0, y: 1, dt: 0 }, { x: 0.25, y: 0.5, dt: 16 }] };
    const bytes = encodePointer(f);
    expect(bytes.length).toBe(10 + 12);
    expect(binaryKind(bytes)).toBe(BIN_POINTER);
    const d = decodePointer(bytes);
    expect(d.ch).toBe(7);
    expect(d.seq).toBe(4_000_000_000);
    expect(d.flags).toBe(PTR_FLAG_END);
    expect(d.points[0]).toEqual({ x: 0, y: 1, dt: 0 });
    expect(d.points[1]!.x).toBeCloseTo(0.25, 4);
    expect(d.points[1]!.y).toBeCloseTo(0.5, 4);
    expect(d.points[1]!.dt).toBe(16);
  });

  it('clamps x, y and dt', () => {
    const d = decodePointer(encodePointer({ ch: 1, seq: 0, flags: 0, points: [{ x: -1, y: 2, dt: 100_000 }, { x: Number.NaN, y: 0.5, dt: -5 }] }));
    expect(d.points[0]).toEqual({ x: 0, y: 1, dt: 65535 });
    expect(d.points[1]!.x).toBe(0);
    expect(d.points[1]!.dt).toBe(0);
  });

  it('refuses too many points', () => {
    const points = Array.from({ length: PTR_MAX_POINTS + 1 }, () => ({ x: 0, y: 0, dt: 1 }));
    expect(code(() => encodePointer({ ch: 1, seq: 0, flags: 0, points }))).toBe('E_TOO_LARGE');
    expect(encodePointer({ ch: 1, seq: 0, flags: 0, points: points.slice(1) }).length).toBeLessThanOrEqual(16_384);
  });

  it('rejects malformed binary', () => {
    const good = encodePointer({ ch: 1, seq: 0, flags: 0, points: [{ x: 0, y: 0, dt: 1 }] });
    expect(code(() => decodePointer(new Uint8Array(0)))).toBe('E_BAD_FRAME');
    expect(code(() => decodePointer(good.slice(0, 9)))).toBe('E_BAD_FRAME');
    expect(code(() => decodePointer(good.slice(0, good.length - 1)))).toBe('E_BAD_FRAME');
    const extra = new Uint8Array(good.length + 1);
    extra.set(good);
    expect(code(() => decodePointer(extra))).toBe('E_BAD_FRAME');
    const wrongKind = good.slice();
    wrongKind[0] = 0x02;
    expect(code(() => decodePointer(wrongKind))).toBe('E_BAD_FRAME');
  });

  it('decodes from a view at an offset', () => {
    const good = encodePointer({ ch: 3, seq: 9, flags: 1, points: [{ x: 1, y: 0, dt: 5 }] });
    const big = new Uint8Array(good.length + 4);
    big.set(good, 4);
    expect(decodePointer(big.subarray(4)).ch).toBe(3);
  });

  it('binaryKind of empty is -1', () => {
    expect(binaryKind(new Uint8Array(0))).toBe(-1);
  });
});
