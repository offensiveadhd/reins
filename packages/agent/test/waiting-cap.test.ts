// The SDK's default wait for the person's answer has a ceiling of its own (round-3 review,
// finding 7): ten minutes, whatever the surface says the request waits.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_WAIT_CAP_MS, ReinsError, WaitingError, waitWords } from '@reins/core';
import { Waits } from '../src/waiting.js';

afterEach(() => vi.useRealTimers());

const DAY = 86_400_000;
const waits = (ms: number) => async () => {
  throw new ReinsError('E_WAITING', 'waits', { tk: 'T1', ms });
};

describe('the default wait', () => {
  it('ends after DEFAULT_WAIT_CAP_MS with the WaitingError and the time the request has left, when the surface says a day', async () => {
    vi.useFakeTimers();
    const w = new Waits();
    const p = w.request('k', 'cart.add', waits(DAY), {}, () => undefined).then(() => 'resolved', (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(DEFAULT_WAIT_CAP_MS - 1000);
    let done = false;
    void p.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    const e = (await p) as WaitingError;
    expect(e).toBeInstanceOf(WaitingError);
    expect(e.ms).toBeLessThanOrEqual(DAY - DEFAULT_WAIT_CAP_MS);
    expect(e.ms).toBeGreaterThan(DAY - DEFAULT_WAIT_CAP_MS - 5000);
    expect([e.ticket, e.action]).toEqual(['T1', 'cart.add']);
    expect(w.list()).toMatchObject([{ ticket: 'T1' }]);
  });

  it('an explicit wait may be longer than the default, and a short request ends the default wait sooner', async () => {
    vi.useFakeTimers();
    const w = new Waits();
    const long = w.request('k', 'cart.add', waits(DAY), { wait: 700_000 }, () => undefined).then(() => 'resolved', (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(650_000);
    let done = false;
    void long.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await long) as WaitingError).toBeInstanceOf(WaitingError);
    const short = w.request('k2', 'cart.add', waits(5000), {}, () => undefined).then(() => 'resolved', (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(7000);
    expect((await short) as WaitingError).toBeInstanceOf(WaitingError);
  });

  it('a day is said in hours', () => {
    expect(waitWords(DAY)).toBe('24 hours');
    expect(waitWords(DEFAULT_WAIT_CAP_MS)).toBe('10 minutes');
    expect(waitWords(5_400_000)).toBe('2 hours');
    expect(waitWords(5_000_000)).toBe('83 minutes');
  });
});
