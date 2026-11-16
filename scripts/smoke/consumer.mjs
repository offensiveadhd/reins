// Runs inside the throwaway consumer project, against the installed package only.
// Prints one line, `RESULTS [...]`, of { name, ok, detail } for scripts/smoke-package.mjs.
import { createRequire } from 'node:module';

const PKG = '@offensiveadhd/reins';
const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.stack ?? err).split('\n').slice(0, 4).join(' | ') });
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

// 1. Every subpath imports, and has what it promises.
const expectations = {
  '': ['createDriver', 'connect', 'Broker', 'linkPair', 'randomToken', 'ReinsError'],
  '/driver': ['createDriver'],
  '/agent': ['connect'],
  '/broker': ['Broker'],
  '/core': ['linkPair', 'Peer', 'clientConnect'],
  '/hub': ['startHub', 'Broker'],
  '/mcp': ['createReinsMcpServer'],
};
for (const [sub, names] of Object.entries(expectations)) {
  await check(`import ${PKG}${sub}`, async () => {
    const mod = await import(PKG + sub);
    for (const n of names) assert(mod[n] !== undefined, `missing export ${n}`);
  });
}
await check(`resolve ${PKG}/package.json and ${PKG}/bundle/*`, async () => {
  const require = createRequire(import.meta.url);
  assert(require(`${PKG}/package.json`).name === PKG, 'package.json name');
  assert(import.meta.resolve(`${PKG}/bundle/reins.js`).includes('/dist/bundle/reins.js'), 'bundle path');
});

const kit = await import(PKG);
const { Peer, clientConnect } = await import(`${PKG}/core`);

// 2. In memory: a broker, an agent client, and a minimal surface that completes the real handshake.
await check('in-memory end to end (Broker + linkPair + connect)', async () => {
  const key = kit.randomToken(32);
  const broker = new kit.Broker({
    agents: [{ kid: 'default', key, name: 'default' }],
    surfaces: { origins: ['http://localhost:*'] },
    policy: 'open',
  });
  try {
    const [surfaceHub, surfaceEnd] = kit.linkPair();
    broker.accept(surfaceHub, { origin: 'http://localhost:5173' });
    const manifest = {
      reins: '0.1',
      app: { id: 'smoke-app', name: 'Smoke App', version: '1.0.0' },
      actions: [
        { name: 'cart.add', description: 'Add an item', risk: 'safe', params: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] } },
      ],
      views: [],
      state: [],
      exposure: 'auto',
      profile: 'open',
    };
    const { link } = await clientConnect(surfaceEnd, {
      role: 'surface',
      name: 'surface',
      surface: { manifest, url: 'http://localhost:5173/', title: 'Smoke' },
    });
    new Peer(link, {
      request: (method) => {
        if (method === 'attach') return { scopes: ['observe', 'act'], ttlMs: 60_000 };
        if (method === 'act') return { result: { ok: true }, rev: 1 };
        return { rev: 1 };
      },
    });

    const [agentHub, agentEnd] = kit.linkPair();
    broker.accept(agentHub, {});
    const client = await kit.connect({ link: agentEnd, kid: 'default', key, name: 'smoke' });
    const surfaces = await client.surfaces();
    assert(surfaces.length === 1 && surfaces[0].app.id === 'smoke-app', `surfaces(): ${JSON.stringify(surfaces)}`);
    const handle = await client.attach(surfaces[0].s, { scopes: ['observe', 'act'] });
    const out = await handle.act('cart.add', { sku: 'latte' });
    assert(out && out.ok === true, `act result: ${JSON.stringify(out)}`);
    client.close();
    return '1 surface, attach and act';
  } finally {
    broker.close?.();
  }
});

// 3. A real hub on a free port and an agent over a real WebSocket.
await check('startHub on port 0 + agent over WebSocket', async () => {
  const { startHub } = await import(`${PKG}/hub`);
  const key = kit.randomToken(32);
  const hub = await startHub({
    port: 0,
    agents: [{ kid: 'default', key, name: 'default' }],
    surfaces: { origins: ['http://localhost:*'] },
    policy: 'open',
  });
  try {
    assert(hub.port > 0 && hub.url.startsWith('ws://'), `hub url ${hub.url}`);
    const client = await kit.connect({ url: hub.url, kid: 'default', key, name: 'smoke' });
    const surfaces = await client.surfaces();
    assert(Array.isArray(surfaces), 'surfaces() is not an array');
    const info = await client.info();
    assert(info && typeof info === 'object', 'info()');
    client.close();
    return hub.url;
  } finally {
    await hub.close();
  }
});

console.log('RESULTS ' + JSON.stringify(results));
// Hubs and links may leave handles open; the checks are done.
process.exit(0);
