/**
 * @reins/driver: the in-page runtime that exposes a web app to agents through a Reins hub,
 * executes their commands under the app's policy, renders the virtual cursor and keeps the
 * person in control. See docs/SPEC.md section 15.
 */
export { createDriver } from './driver.js';
// App handlers throw this to refuse a command with a code the agent can act on.
export { ReinsError } from '@reins/core';
export type { Borrowed, Preview, PreviewChange } from '@reins/core';
export type { ActionExtras, AttachedAgent, ChatNotice, CommandContext, ConsentRequest, DecoyDef, Driver, DriverEvent, DriverOptions, DriverStatus, TripwireEvent } from './driver.js';
