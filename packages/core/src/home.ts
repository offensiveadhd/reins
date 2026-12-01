/**
 * The user's Reins folder (`~/.reins`): the names and shapes of what a hub and an agent
 * session leave there, so that an agent on the same machine finds the hub without being
 * told a path. Pure: nothing here touches a file. The hub, the agent SDK and the shell
 * tools each resolve the folder themselves (`REINS_HOME`, else `.reins` in the home folder).
 */
import { DEFAULT_PORT } from './protocol.js';

/** The folder's name inside the user's home folder. */
export const HOME_DIR = '.reins';
/** The launcher a hub writes there: `node "$HOME/.reins/reins.mjs" <tool>` runs the shell tools. */
export const LAUNCHER_FILE = 'reins.mjs';
/** A session id: what tells two agent sessions on one hub apart. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** The file a running hub announces itself in. It holds paths, never a secret. */
export function hubFileName(port: number): string {
  return `hub-${port}.json`;
}
/** The file a shell session keeps its local port and secret in. Owner-only. */
export function sessionFileName(port: number, id: string): string {
  return `session-${port}-${id}.json`;
}

/** What a running hub says about itself. */
export interface HubFile {
  v: 1;
  /** `ws://127.0.0.1:7346/` */
  url: string;
  port: number;
  pid: number;
  /** ISO time the hub started. */
  started: string;
  profile: string;
  /** The surface origins the hub admits. */
  origins: string[];
  /** The browser extensions that may carry tabs to the hub (`--allow-extension`), as origins. */
  carriers?: string[];
  /** The file holding the key that signs passes, when the hub takes pages with a pass (`--allow-paste`). Never the key. */
  pasteKeyFile?: string;
  /** The file holding the default agent credential's key, when the hub made one. */
  tokenFile?: string;
  /** Started by `reins-tools up`, which may restart it to admit another origin. */
  managed?: boolean;
}

/** What a shell session says about itself, to the shell tools of the same user. */
export interface SessionFile {
  v: 1;
  /** The loopback port the session listens on. */
  port: number;
  pid: number;
  /** Bearer secret for that port. */
  secret: string;
  /** The hub URL the session talks to. */
  hub: string;
  /** The agent name shown to the person. */
  name: string;
  started: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPort = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 65_535;
const isPid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
const isText = (v: unknown, max = 4096): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A hub file's content, or undefined when it is not one. Unknown fields are dropped. */
export function parseHubFile(text: string): HubFile | undefined {
  const o = parseJson(text);
  if (!isObject(o) || o['v'] !== 1) return undefined;
  const { url, port, pid, started, profile, origins, carriers, pasteKeyFile, tokenFile, managed } = o;
  if (!isText(url) || !isPort(port) || !isPid(pid) || !isText(started, 64) || !isText(profile, 32)) return undefined;
  if (!Array.isArray(origins) || origins.length > 256 || !origins.every((x) => isText(x, 512))) return undefined;
  if (tokenFile !== undefined && !isText(tokenFile)) return undefined;
  if (carriers !== undefined && !(Array.isArray(carriers) && carriers.length <= 64 && carriers.every((x) => isText(x, 128)))) return undefined;
  if (pasteKeyFile !== undefined && !isText(pasteKeyFile)) return undefined;
  const out: HubFile = { v: 1, url, port, pid, started, profile, origins: [...(origins as string[])] };
  if (Array.isArray(carriers) && carriers.length > 0) out.carriers = [...(carriers as string[])];
  if (pasteKeyFile !== undefined) out.pasteKeyFile = pasteKeyFile;
  if (tokenFile !== undefined) out.tokenFile = tokenFile;
  if (managed === true) out.managed = true;
  return out;
}

/** A session file's content, or undefined when it is not one. */
export function parseSessionFile(text: string): SessionFile | undefined {
  const o = parseJson(text);
  if (!isObject(o) || o['v'] !== 1) return undefined;
  const { port, pid, secret, hub, name, started } = o;
  if (!isPort(port) || !isPid(pid) || !isText(secret, 256) || secret.length < 32 || !isText(hub, 512) || !isText(name, 256) || !isText(started, 64)) return undefined;
  return { v: 1, port, pid, secret, hub, name, started };
}

/**
 * The port a hub URL names: `ws://127.0.0.1:9000` is 9000, no URL at all is the default
 * port, and a `ws:` URL without a port is 80. Undefined for anything that is not a ws URL.
 */
export function hubPort(url: string | undefined): number | undefined {
  if (url === undefined) return DEFAULT_PORT;
  const m = /^(wss?):\/\/(?:\[[0-9A-Fa-f:.]+\]|[^/:?#\s]+)(?::(\d{1,5}))?(?:[/?#]|$)/.exec(url.trim());
  if (!m) return undefined;
  const port = m[2] === undefined ? (m[1] === 'wss' ? 443 : 80) : Number(m[2]);
  return isPort(port) ? port : undefined;
}
