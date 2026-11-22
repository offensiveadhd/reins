import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT, hubFileName, hubPort, parseHubFile, parseSessionFile, sessionFileName } from '../src/index.js';

const hub = { v: 1, url: 'ws://127.0.0.1:7346/', port: 7346, pid: 4242, started: '2026-01-01T00:00:00.000Z', profile: 'guarded', origins: ['https://app.example'] };
const session = { v: 1, port: 50123, pid: 4343, secret: 'x'.repeat(43), hub: 'ws://127.0.0.1:7346', name: 'shell-agent', started: '2026-01-01T00:00:00.000Z' };

describe('the Reins folder: names', () => {
  it('names a hub by its port and a session by the hub port and its id', () => {
    expect(hubFileName(7346)).toBe('hub-7346.json');
    expect(sessionFileName(7346, 'default')).toBe('session-7346-default.json');
  });
});

describe('parseHubFile', () => {
  it('reads an announcement, with and without a token file', () => {
    expect(parseHubFile(JSON.stringify(hub))).toEqual(hub);
    const full = { ...hub, tokenFile: '/home/u/.reins/token', managed: true };
    expect(parseHubFile(JSON.stringify(full))).toEqual(full);
  });

  it('drops fields it does not know, and managed unless it is true', () => {
    expect(parseHubFile(JSON.stringify({ ...hub, key: 'never', managed: 'yes' }))).toEqual(hub);
  });

  it('refuses what is not an announcement', () => {
    const bad = [
      '',
      'not json',
      '[]',
      'null',
      JSON.stringify({ ...hub, v: 2 }),
      JSON.stringify({ ...hub, port: 0 }),
      JSON.stringify({ ...hub, port: '7346' }),
      JSON.stringify({ ...hub, pid: -1 }),
      JSON.stringify({ ...hub, origins: 'https://app.example' }),
      JSON.stringify({ ...hub, origins: [1] }),
      JSON.stringify({ ...hub, tokenFile: 7 }),
      JSON.stringify({ ...hub, url: '' }),
    ];
    for (const text of bad) expect(parseHubFile(text), text).toBeUndefined();
  });
});

describe('parseSessionFile', () => {
  it('reads a session file', () => {
    expect(parseSessionFile(JSON.stringify(session))).toEqual(session);
  });

  it('refuses a short secret, a bad port and anything that is not a session file', () => {
    const bad = ['', '{}', JSON.stringify({ ...session, secret: 'short' }), JSON.stringify({ ...session, port: 70000 }), JSON.stringify({ ...session, v: 0 }), JSON.stringify({ ...session, name: '' })];
    for (const text of bad) expect(parseSessionFile(text), text).toBeUndefined();
  });
});

describe('hubPort', () => {
  it('is the default port without a URL', () => {
    expect(hubPort(undefined)).toBe(DEFAULT_PORT);
  });

  it('takes the port a ws URL names', () => {
    expect(hubPort('ws://127.0.0.1:9000')).toBe(9000);
    expect(hubPort('ws://127.0.0.1:7346/')).toBe(7346);
    expect(hubPort('ws://localhost:7400/x?y')).toBe(7400);
    expect(hubPort('ws://[::1]:7401')).toBe(7401);
  });

  it('is 80 or 443 when the URL names none', () => {
    expect(hubPort('ws://127.0.0.1')).toBe(80);
    expect(hubPort('wss://hub.example/')).toBe(443);
  });

  it('is undefined for what is not a ws URL or names no real port', () => {
    for (const bad of ['', 'http://127.0.0.1:7346', '127.0.0.1:7346', 'ws://', 'ws://127.0.0.1:0', 'ws://127.0.0.1:70000', 'ws://127.0.0.1:abc']) expect(hubPort(bad), bad).toBeUndefined();
  });
});
