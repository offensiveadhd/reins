/**
 * Audit records and the hash chain (SPEC 13). Isomorphic: no Node imports.
 */
import { canonicalJson, sha256, timingSafeEqual } from '@reins/core';
import type { Role } from '@reins/core';

export type AuditKind = 'connect' | 'disconnect' | 'attach' | 'detach' | 'grant.end' | 'request' | 'stream';

/**
 * One audit record. `hash = sha256(prev + "\n" + canonicalJson(record without hash))`.
 * Arguments appear only as `args`, the SHA-256 of their canonical JSON. Fields that do
 * not apply are absent.
 */
export interface AuditRecord {
  seq: number;
  /** Epoch milliseconds. */
  ts: number;
  kind: AuditKind;
  /** Agent session id. */
  agent?: string;
  /** Surface session id. */
  surface?: string;
  /** Connection records: the role the peer asked for. */
  role?: Role;
  /** Connection records: the connection's origin, when it had one. */
  origin?: string;
  /** Connection records of agents: the credential id the agent named. */
  kid?: string;
  method?: string;
  /** `act` only: the action name. */
  action?: string;
  /** `ok`, an error code, or for `grant.end` the reason the grant ended. */
  outcome: string;
  /** base64url SHA-256 of the canonical JSON of the request params (without `s`). */
  args?: string;
  /** Duration in milliseconds. */
  ms?: number;
  /** Hash of the previous record; empty for the first record of a chain. */
  prev: string;
  hash: string;
}

export interface AuditSink {
  write(record: AuditRecord): void;
  /** Where an existing log ends, so a new broker continues the same chain. Optional. */
  readonly last?: { seq: number; hash: string };
}

/** An in-memory sink, mostly for tests and in-page brokers. */
export function memoryAudit(): AuditSink & { records: AuditRecord[] } {
  const records: AuditRecord[] = [];
  return {
    records,
    write(record: AuditRecord): void {
      records.push(record);
    },
  };
}

/** The hash a record must carry, given the previous record's hash. */
export function auditHash(prev: string, record: Omit<AuditRecord, 'hash'> & { hash?: string }): Promise<string> {
  const { hash: _ignored, ...rest } = record;
  return sha256(`${prev}\n${canonicalJson(rest)}`);
}

/**
 * Check a whole log: sequence numbers count up from 1 without gaps, every `prev` is the
 * previous record's `hash` (the first is empty), and every `hash` matches its record.
 * `badSeq` is the sequence number of the first record that fails.
 */
export async function verifyAuditChain(records: AuditRecord[]): Promise<{ ok: boolean; badSeq?: number }> {
  if (!Array.isArray(records)) return { ok: false };
  let prev = '';
  let seq = 0;
  for (const r of records) {
    if (r === null || typeof r !== 'object') return { ok: false, badSeq: seq + 1 };
    const badSeq = typeof r.seq === 'number' ? r.seq : seq + 1;
    if (r.seq !== seq + 1 || r.prev !== prev || typeof r.hash !== 'string') return { ok: false, badSeq };
    let h: string;
    try {
      h = await auditHash(prev, r);
    } catch {
      return { ok: false, badSeq };
    }
    if (!timingSafeEqual(h, r.hash)) return { ok: false, badSeq };
    prev = r.hash;
    seq = r.seq;
  }
  return { ok: true };
}
