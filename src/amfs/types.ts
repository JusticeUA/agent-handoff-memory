/**
 * Structural mirror of the pieces of `@senselab-ai/amfs` this project talks to.
 *
 * They are re-declared here on purpose: the SDK is an optional dependency, and
 * copying the shapes keeps `tsc` (and the tests) working when it is absent.
 * Shapes verified against @senselab-ai/amfs 0.3.2.
 */

/**
 * The four outcome names, plus the deprecated aliases the SDK still ships
 * (`clean_deploy`, `regression`, `p1_incident`, `p2_incident`). The trailing
 * `string & {}` keeps the union open so an SDK enum value assigns cleanly while
 * editors still suggest the canonical four.
 */
export type AmfsOutcomeType =
  | "success"
  | "minor_failure"
  | "failure"
  | "critical_failure"
  | (string & {});

export interface AmfsProvenance {
  agentId: string;
  sessionId: string;
  writtenAt: string;
  patternRefs: string[];
}

export interface AmfsMemoryEntry {
  amfsVersion: string;
  entityPath: string;
  key: string;
  version: number;
  value: unknown;
  provenance: AmfsProvenance;
  confidence: number;
  outcomeCount: number;
  ttlAt: string | null;
  shared: boolean;
  contentHash: string | null;
  integrityChain: string | null;
  commitId: string | null;
  memoryType?: string;
  branch?: string;
  recallCount?: number;
  priorityScore?: number;
  tier?: string;
}

export interface AmfsOutcomeRecord {
  outcomeRef: string;
  outcomeType: AmfsOutcomeType;
  causalConfidence: number;
  committedAt: string;
  /** Entries addressed as `${entityPath}/${key}`. */
  causalEntryKeys: string[];
  agentId: string;
}

export interface AmfsCommitEntry {
  entityPath: string;
  key: string;
  version: number;
  contentHash: string | null;
}

export interface AmfsCommit {
  id: string;
  message: string;
  authorAgentId: string;
  sessionId: string | null;
  entries: AmfsCommitEntry[];
  treeHash: string | null;
  parentIds: string[];
  branch: string;
  createdAt: string;
  namespace: string;
}

export interface AmfsWatchHandle {
  cancel(): void;
  readonly cancelled: boolean;
}

/** The interface every AMFS TypeScript adapter must implement. */
export interface AmfsAdapterLike {
  read(
    entityPath: string,
    key: string,
    options?: { minConfidence?: number },
  ): AmfsMemoryEntry | null;
  write(entry: AmfsMemoryEntry): AmfsMemoryEntry;
  list(
    entityPath?: string,
    options?: { includeSuperseded?: boolean },
  ): AmfsMemoryEntry[];
  watch(
    entityPath: string,
    callback: (entry: AmfsMemoryEntry) => void,
  ): AmfsWatchHandle;
  commitOutcome(record: AmfsOutcomeRecord): AmfsMemoryEntry[];
  listCommits?(options?: { limit?: number }): AmfsCommit[];
  getCommit?(commitId: string): AmfsCommit | null;
}

/**
 * Confidence multipliers as published in @senselab-ai/amfs 0.3.2.
 * Reproduced verbatim so the adapter behaves exactly like the SDK's own
 * in-memory adapter; see docs/senselab-amfs.md for what the numbers do.
 */
export const AMFS_OUTCOME_MULTIPLIERS: Record<string, number> = {
  success: 0.97,
  minor_failure: 1.08,
  failure: 1.1,
  critical_failure: 1.15,
  clean_deploy: 0.97,
  regression: 1.08,
  p2_incident: 1.1,
  p1_incident: 1.15,
};
