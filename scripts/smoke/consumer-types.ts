// Type-checked by scripts/smoke-package.mjs against the installed package, under bundler and nodenext resolution.
import { Broker, ReinsError, connect, createDriver, isHandshakeError, linkPair, randomToken } from '@offensiveadhd/reins';
import type {
  BrokerConfig,
  ConnectOptions,
  Driver,
  DriverOptions,
  Grant,
  Link,
  Manifest,
  Policy,
  ReinsClient,
  Scope,
  SurfaceHandle,
  SurfaceInfo,
} from '@offensiveadhd/reins';
import { createDriver as createDriver2 } from '@offensiveadhd/reins/driver';
import type { Driver as Driver2 } from '@offensiveadhd/reins/driver';
import { connect as connect2 } from '@offensiveadhd/reins/agent';
import type { ReinsClient as ReinsClient2 } from '@offensiveadhd/reins/agent';
import { Broker as Broker2 } from '@offensiveadhd/reins/broker';
import { Peer, clientConnect, validateManifest } from '@offensiveadhd/reins/core';
import type { Manifest as Manifest2 } from '@offensiveadhd/reins/core';
import { startHub } from '@offensiveadhd/reins/hub';
import type { Hub, HubOptions } from '@offensiveadhd/reins/hub';
import { createReinsMcpServer } from '@offensiveadhd/reins/mcp';
import type { ReinsMcpOptions } from '@offensiveadhd/reins/mcp';
import { mainPortLink, preloadPath, reinsMain } from '@offensiveadhd/reins/electron';
import type { ReinsMain, ReinsMainOptions } from '@offensiveadhd/reins/electron';
import { electronAttention, electronLink } from '@offensiveadhd/reins/electron/renderer';
import { exposeReins } from '@offensiveadhd/reins/electron/bridge';
import { Cdp, adopt, debugEndpoint } from '@offensiveadhd/reins/electron/adopt';
import type { AdoptOptions, Adoption } from '@offensiveadhd/reins/electron/adopt';

const scopes: Scope[] = ['observe', 'act', 'cursor', 'show'];
const key: string = randomToken(32);
const [pageEnd, brokerEnd]: [Link, Link] = linkPair();

const config: BrokerConfig = {
  agents: [{ kid: 'a', key, origins: ['http://localhost:5173'] }],
  surfaces: { origins: ['http://localhost:5173'] },
  policy: 'guarded',
};
const broker: Broker = new Broker(config);
const broker2: Broker2 = broker;
broker.accept(brokerEnd, { origin: 'http://localhost:5173' });

const options: DriverOptions = {
  app: { id: 'x', name: 'X', version: '1.0.0' },
  link: pageEnd,
  policy: { profile: 'guarded', nav: [] },
};
const driver: Driver = createDriver(options);
const driver2: Driver2 = createDriver2(options);

async function agent(): Promise<void> {
  const opts: ConnectOptions = { link: pageEnd, kid: 'a', key };
  const client: ReinsClient = await connect(opts);
  const same: ReinsClient2 = await connect2(opts);
  const surfaces: SurfaceInfo[] = await client.surfaces();
  const handle: SurfaceHandle = await client.attach(surfaces[0]!.s, { scopes });
  const grant: Grant = handle.grant;
  const manifest: Manifest = handle.manifest;
  const manifest2: Manifest2 = manifest;
  const result = await handle.act<{ ok: boolean }>('cart.add', { sku: 'latte' });
  await handle.show.toast('hi', 'ok');
  void [same, grant, manifest2, result, validateManifest, Peer, clientConnect];
}

async function hub(): Promise<void> {
  const o: HubOptions = { port: 0, agents: config.agents, surfaces: config.surfaces };
  const h: Hub = await startHub(o);
  await h.close();
  const m: ReinsMcpOptions = { name: 'x' };
  void createReinsMcpServer(m);
}

const failure: unknown = new ReinsError('E_BAD_ARGS', 'x');
const policy: Policy | undefined = undefined;
void [broker2, driver, driver2, agent, hub, failure, policy, isHandshakeError];

// Electron: the main-process half takes what the app hands it from `electron`, by structure.
function electronApp(ipcMain: ReinsMainOptions['ipcMain'], Channel: ReinsMainOptions['MessageChannelMain']): ReinsMain {
  const main: ReinsMain = reinsMain({ ipcMain, MessageChannelMain: Channel, accept: (link, meta) => broker2.accept(link, meta) });
  const preload: string = preloadPath;
  const end: { host: string; port: number } = debugEndpoint('9222');
  void [preload, end, mainPortLink, electronLink, electronAttention, exposeReins];
  return main;
}
async function adopted(cdp: Cdp, pageSource: string): Promise<Adoption> {
  const options: AdoptOptions = { cdp, pageSource, app: { id: 'notes', name: 'Notes' }, connect: { link: (link, page) => (broker2.accept(link, { origin: page.origin }), true) } };
  return adopt(options);
}
void [electronApp, adopted];
