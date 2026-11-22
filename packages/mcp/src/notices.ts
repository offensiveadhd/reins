/**
 * Notices: what the adapter itself has to tell the model between tool calls.
 *
 * A model hears from the adapter only when it calls a tool. Something that happens in
 * between (the person changes the permission level on the page; later, a message waits to
 * be read) is posted here and goes out with the next tool result, whatever tool that is:
 * one line per notice, each starting with `[reins] `, ahead of the tool's own answer.
 *
 * A notice is the adapter's own text. Whoever posts one writes the words; a value that came
 * over the wire goes in only when it is one of a closed set the protocol defines (a level, a
 * scope, a decision) or a count. Nothing a page chose goes into a notice, and that includes
 * the names of its actions: a page declares them, and a name can be written to read as an
 * instruction. Because notices come before the tool's answer, they come before any
 * page-data marker: a line that looks like a notice after such a marker is page content.
 *
 * Detail that only the page's own words can give (which action a rule is for) goes out the
 * other way, with `detail`: after the tool's answer, under a page-data marker, where
 * everything else a page supplied is.
 */

export const NOTICE_PREFIX = '[reins] ';
/** Notices waiting at once. Beyond it the oldest goes. */
export const MAX_NOTICES = 20;
/** A notice is one line of at most this many characters. */
export const MAX_NOTICE_CHARS = 240;

/** Every run of white space, line and paragraph separators included. */
const BREAKS = new RegExp(`[\\s\\x85${String.fromCharCode(0x2028, 0x2029)}]+`, 'g');

/** Lines of detail waiting at once, over all keys. Beyond it the oldest block goes. */
export const MAX_DETAIL_LINES = 64;

export class Notices {
  /** Waiting notices in the order they were posted, by key. */
  #waiting = new Map<string, string>();
  /** Waiting blocks of page data, by key: the marker they go under, and their lines. */
  #details = new Map<string, { marker: string; lines: string[] }>();
  #seq = 0;

  /**
   * Post a notice for the next tool result. With a `key`, it takes the place of a waiting
   * notice with the same key, so that only the latest state is told: a level set twice, a
   * count that keeps changing. Line breaks become spaces.
   */
  post(text: string, key?: string): void {
    const line = text.replace(BREAKS, ' ').trim();
    if (line === '') return;
    const k = key ?? `#${++this.#seq}`;
    this.#waiting.delete(k);
    this.#waiting.set(k, line.length > MAX_NOTICE_CHARS ? `${line.slice(0, MAX_NOTICE_CHARS - 1)}…` : line);
    while (this.#waiting.size > MAX_NOTICES) this.#waiting.delete(this.#waiting.keys().next().value!);
  }

  /**
   * Detail in a page's own words for the next tool result: it goes out after the tool's
   * answer, under `marker` (a page-data marker line), never among the notices. With the same
   * `key` it takes the place of a waiting block. Each line is one line of at most
   * MAX_NOTICE_CHARS characters.
   */
  detail(marker: string, lines: readonly string[], key: string): void {
    const clean = lines
      .map((l) => l.replace(BREAKS, ' ').trim())
      .filter((l) => l !== '')
      .map((l) => (l.length > MAX_NOTICE_CHARS ? `${l.slice(0, MAX_NOTICE_CHARS - 1)}…` : l));
    this.#details.delete(key);
    if (clean.length === 0) return;
    this.#details.set(key, { marker: marker.replace(BREAKS, ' ').trim(), lines: clean.slice(0, MAX_DETAIL_LINES) });
    let total = 0;
    for (const d of this.#details.values()) total += d.lines.length;
    while (total > MAX_DETAIL_LINES && this.#details.size > 1) {
      const oldest = this.#details.keys().next().value!;
      total -= this.#details.get(oldest)!.lines.length;
      this.#details.delete(oldest);
    }
  }

  /** Withdraw the waiting notices and detail whose key starts with `prefix`: what they said no longer holds. */
  drop(prefix: string): void {
    for (const k of [...this.#waiting.keys()]) if (k.startsWith(prefix)) this.#waiting.delete(k);
    for (const k of [...this.#details.keys()]) if (k.startsWith(prefix)) this.#details.delete(k);
  }

  /** How many notices are waiting. */
  get size(): number {
    return this.#waiting.size;
  }

  /** The waiting notices as lines, oldest first. They are delivered by this call and wait no longer. */
  take(): string[] {
    const lines = [...this.#waiting.values()].map((t) => `${NOTICE_PREFIX}${t}`);
    this.#waiting.clear();
    return lines;
  }

  /**
   * The waiting detail as lines for the end of a tool result: each block's marker, then its
   * lines. Delivered by this call.
   */
  takeDetail(): string[] {
    const out: string[] = [];
    for (const d of this.#details.values()) out.push(d.marker, ...d.lines);
    this.#details.clear();
    return out;
  }
}
