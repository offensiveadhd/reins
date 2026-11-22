/**
 * The Reins kit: what a browser project needs, from one import.
 *
 *  - `createDriver` makes a web app drivable (the page side).
 *  - `connect` is the agent SDK (the assistant side).
 *  - `Broker` is the hub's broker, so a page can host both sides with no hub process.
 *  - `linkPair` joins two in-memory ends; `randomToken` makes a key.
 *
 * Nothing here touches Node: the kit bundles for a browser as it is.
 */
export { createDriver } from '@reins/driver';
export type { AttachedAgent, ChatNotice, CommandContext, ConsentRequest, Driver, DriverEvent, DriverOptions, DriverStatus } from '@reins/driver';

export { connect, isHandshakeError } from '@reins/agent';
export type { ConnectOptions, PointerStream, ReinsClient, SurfaceHandle } from '@reins/agent';

export { Broker, MIN_KEY_CHARS, memoryAudit } from '@reins/hub/broker';
export type { AgentCredential, AuditRecord, AuditSink, BrokerConfig, LinkMeta } from '@reins/hub/broker';

export { ReinsError, linkPair, randomToken } from '@reins/core';
export type {
  ActionDef,
  AgentInfo,
  AppInfo,
  ChatFrom,
  ChatMessage,
  ChatReadResult,
  ChatState,
  Decision,
  ErrorCode,
  Grant,
  HubInfo,
  Level,
  Limits,
  Link,
  Manifest,
  Observation,
  Point,
  Policy,
  PolicyInput,
  PolicyProfile,
  Risk,
  Schema,
  Scope,
  StateDef,
  SurfaceInfo,
  Target,
  ToastKind,
  Topic,
  UiKey,
  UiNode,
  ViewDef,
} from '@reins/core';
