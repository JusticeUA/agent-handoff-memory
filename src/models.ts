/**
 * Core data shapes shared by the store, the MCP server and the demo agents.
 *
 * Two ideas carry the whole project:
 *   1. a memory *record* is immutable — updating a key appends a new version;
 *   2. a *handoff packet* is a first-class object, not a blob of prose:
 *      it points at the exact record versions the next agent must read.
 */

/** Outcome vocabulary, kept identical to SenseLab AMFS so traces stay portable. */
export type OutcomeType =
  | "success"
  | "minor_failure"
  | "failure"
  | "critical_failure";

export const OUTCOME_TYPES: readonly OutcomeType[] = [
  "success",
  "minor_failure",
  "failure",
  "critical_failure",
] as const;

/**
 * How much an outcome moves the confidence of the records that caused it.
 * Positive evidence pushes confidence toward 1, negative evidence scales it down.
 * (SenseLab's own table is multiplicative in the opposite direction — see
 * docs/senselab-amfs.md for the measurement.)
 */
export const OUTCOME_EFFECT: Record<OutcomeType, number> = {
  success: 0.2,
  minor_failure: -0.15,
  failure: -0.35,
  critical_failure: -0.6,
};

export interface MemoryRecord {
  /** Namespace of the fact, e.g. "listing/482" or "source/boards-io". */
  scope: string;
  /** Name of the fact inside the scope, e.g. "assessment". */
  key: string;
  /** 1-based, incremented on every write to the same scope+key. */
  version: number;
  value: unknown;
  tags: string[];
  /** 0..1 — how much the writer trusts this fact right now. */
  confidence: number;
  agentId: string;
  sessionId: string;
  writtenAt: string;
  /** null while this version is the current one. */
  supersededAt: string | null;
  /** How many outcomes have been committed against this record. */
  outcomeCount: number;
  /** sha256 of the record body — makes silent edits detectable. */
  contentHash: string;
  /** contentHash of the previous version; null for version 1. */
  prevHash: string | null;
}

/** A pointer to one exact version of one record. */
export interface RecordRef {
  scope: string;
  key: string;
  version: number;
}

export type HandoffStatus = "open" | "claimed" | "closed";

export interface HandoffPacket {
  id: string;
  fromAgent: string;
  /** null = whoever picks it up first. */
  toAgent: string | null;
  title: string;
  summary: string;
  nextSteps: string[];
  openQuestions: string[];
  /** Exact record versions the receiving agent should start from. */
  refs: RecordRef[];
  status: HandoffStatus;
  createdAt: string;
  claimedBy: string | null;
  claimedAt: string | null;
  closedAt: string | null;
}

/** A handoff plus the records it points at, resolved in one call. */
export interface ResumedHandoff {
  packet: HandoffPacket;
  records: MemoryRecord[];
  /** Refs whose version was superseded since the handoff was written. */
  staleRefs: Array<RecordRef & { currentVersion: number }>;
}

export interface OutcomeReport {
  outcomeRef: string;
  outcomeType: OutcomeType;
  agentId: string;
  note: string | null;
  handoffId: string | null;
  createdAt: string;
  affected: Array<{
    scope: string;
    key: string;
    version: number;
    confidenceBefore: number;
    confidenceAfter: number;
  }>;
}

export interface MemoryStats {
  records: number;
  currentRecords: number;
  scopes: number;
  agents: Record<string, number>;
  avgConfidence: number;
  handoffs: Record<HandoffStatus, number>;
  outcomes: number;
}

export interface IntegrityReport {
  checked: number;
  valid: number;
  corrupted: RecordRef[];
  chainBreaks: RecordRef[];
}
