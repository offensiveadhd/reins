/**
 * Which hub a tab's driver may be pointed at. Shared by the extension's service worker, the
 * code that runs in a page, and the command that prints that code: no imports, so that each
 * of them carries only this.
 */

export const DEFAULT_HUB = 'ws://127.0.0.1:7346/';

/**
 * The two names the extension's own Content Security Policy lets its worker dial
 * (`extension/manifest.json`): a source list has no way to write `[::1]`.
 */
export const EXTENSION_HOSTS: readonly string[] = ['127.0.0.1', 'localhost'];
/** A page's own socket can also name the IPv6 loopback address. */
export const PAGE_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * A hub address a tab's frames may be carried to: `ws:` on a loopback address, and nothing
 * else. A driver that somebody else's page was talked into loading must not be something
 * that can be pointed at another machine. Returns the address normalised; throws with the
 * reason, in words for a person, for anything else.
 */
export function loopbackHub(url: string, hosts: readonly string[] = EXTENSION_HOSTS): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('the hub address is not a URL: write it as ws://127.0.0.1:7346');
  }
  if (u.protocol !== 'ws:') throw new Error('the hub address must start with ws://');
  if (!hosts.includes(u.hostname.toLowerCase())) throw new Error(`the hub must be on this machine, at ${hosts.join(' or ')}`);
  if (u.username !== '' || u.password !== '') throw new Error('the hub address takes no user name or password');
  return `ws://${u.host}/`;
}
