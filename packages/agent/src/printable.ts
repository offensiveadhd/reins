/**
 * Text from a page or a hub may end up in a terminal. Control characters other than newline and
 * tab are shown escaped, so it cannot carry terminal escape sequences.
 */
export function printable(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}
