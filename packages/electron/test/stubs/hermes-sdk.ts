// A stand-in for @hermes/plugin-sdk, so that the Hermes Desktop plugin's own source can run in
// a test (vitest.config.ts maps the import here). Not Hermes: the "app" is the DOM a test
// builds, and these are the few things of the SDK's `host` that the plugin touches.
export const sent: string[] = [];
export const drafted: string[] = [];
export const atoms: Record<string, unknown> = { busy: false, awaitingResponse: false, focusedSessionId: 'sess-1', model: 'stub' };

export function reset(): void {
  sent.length = 0;
  drafted.length = 0;
  // busyBySession: this stand-in says only whether the conversation in front is busy, unless a test sets more.
  Object.assign(atoms, { busy: false, awaitingResponse: false, busyBySession: undefined, focusedSessionId: 'sess-1', model: 'stub', profile: undefined });
}

export const host = {
  state: new Proxy({}, { get: (_t, name: string) => ({ get: () => atoms[name] }) }),
  composer: {
    submit(_target: null, text: string): boolean {
      sent.push(text);
      return true;
    },
    setDraft(_target: null, text: string): boolean {
      drafted.push(text);
      return true;
    },
  },
};
