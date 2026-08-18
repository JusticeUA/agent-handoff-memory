/**
 * SqliteStore - the durable half of the project.
 *
 * Design rules, chosen deliberately:
 *   - a value is never edited in place: writing an existing scope+key appends
 *     version N+1 and stamps the previous version as superseded;
 *   - every version carries sha256(body) and the hash of the version before it,
 *     so a hand-edited database is detectable (`verify()`);
 *   - confidence and outcomeCount DO move on the current version - they are
 *     opinions about a fact, not the fact itself - and every move is written to
 *     the `outcomes` table with before/after values, so the audit trail survives;
 *   - WAL mode, because the demo runs two agent processes against one file.
 *
 * Storage is `node:sqlite` (built into Node >= 22.5), so the whole server has
 * no native build step and no database to install.
 */
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  type HandoffPacket,
  type HandoffStatus,
  type IntegrityReport,
  type MemoryRecord,
  type MemoryStats,
  type OutcomeReport,
  type OutcomeType,
  type RecordRef,
  type ResumedHandoff,
  OUTCOME_EFFECT,
} from "./models.js";

interface EntryRow {
  scope: string;
  key: string;
  version: number;
  value: string;
  tags: string;
  confidence: number;
  agent_id: string;
  session_id: string;
  written_at: string;
  superseded_at: string | null;
  outcome_count: number;
  content_hash: string;
  prev_hash: string | null;
}

interface HandoffRow {
  id: string;
  from_agent: string;
  to_agent: string | null;
  title: string;
  summary: string;
  next_steps: string;
  open_questions: string;
  refs: string;
  status: string;
  created_at: string;
  claimed_by: string | null;
  claimed_at: string | null;
  closed_at: string | null;
}

export interface RememberInput {
  scope: string;
  key: string;
  value: unknown;
  agentId: string;
  sessionId: string;
  tags?: string[];
  confidence?: number;
}

export interface SearchInput {
  scope?: string;
  tag?: string;
  query?: string;
  agentId?: string;
  minConfidence?: number;
  limit?: number;
}

export interface HandoffInput {
  fromAgent: string;
  toAgent?: string | null;
  title: string;
  summary: string;
  nextSteps?: string[];
  openQuestions?: string[];
  refs?: RecordRef[];
}

export interface OutcomeInput {
  outcomeRef: string;
  outcomeType: OutcomeType;
  agentId: string;
  refs: RecordRef[];
  note?: string | null;
  handoffId?: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS entries (
  scope         TEXT    NOT NULL,
  key           TEXT    NOT NULL,
  version       INTEGER NOT NULL,
  value         TEXT    NOT NULL,
  tags          TEXT    NOT NULL DEFAULT '[]',
  confidence    REAL    NOT NULL DEFAULT 0.7,
  agent_id      TEXT    NOT NULL,
  session_id    TEXT    NOT NULL,
  written_at    TEXT    NOT NULL,
  superseded_at TEXT,
  outcome_count INTEGER NOT NULL DEFAULT 0,
  content_hash  TEXT    NOT NULL,
  prev_hash     TEXT,
  PRIMARY KEY (scope, key, version)
);
CREATE INDEX IF NOT EXISTS entries_current ON entries (scope, key, superseded_at);
CREATE INDEX IF NOT EXISTS entries_agent   ON entries (agent_id);

CREATE TABLE IF NOT EXISTS handoffs (
  id             TEXT PRIMARY KEY,
  from_agent     TEXT NOT NULL,
  to_agent       TEXT,
  title          TEXT NOT NULL,
  summary        TEXT NOT NULL,
  next_steps     TEXT NOT NULL DEFAULT '[]',
  open_questions TEXT NOT NULL DEFAULT '[]',
  refs           TEXT NOT NULL DEFAULT '[]',
  status         TEXT NOT NULL DEFAULT 'open',
  created_at     TEXT NOT NULL,
  claimed_by     TEXT,
  claimed_at     TEXT,
  closed_at      TEXT
);
CREATE INDEX IF NOT EXISTS handoffs_status ON handoffs (status, created_at);

CREATE TABLE IF NOT EXISTS outcomes (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  outcome_ref  TEXT NOT NULL,
  outcome_type TEXT NOT NULL,
  agent_id     TEXT NOT NULL,
  note         TEXT,
  handoff_id   TEXT,
  created_at   TEXT NOT NULL,
  affected     TEXT NOT NULL DEFAULT '[]'
);
`;

const nowIso = (): string => new Date().toISOString();
const clamp = (n: number): number => Math.min(1, Math.max(0, n));

/** Hash covers the immutable body only - confidence is an opinion, not a fact. */
export function hashBody(input: {
  scope: string;
  key: string;
  version: number;
  value: unknown;
  tags: string[];
  agentId: string;
  writtenAt: string;
  prevHash: string | null;
}): string {
  const body = JSON.stringify([
    input.scope,
    input.key,
    input.version,
    input.value,
    input.tags,
    input.agentId,
    input.writtenAt,
    input.prevHash,
  ]);
  return createHash("sha256").update(body).digest("hex");
}

export class SqliteStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- memory

  /** Append a new version of scope+key. Returns the version just written. */
  remember(input: RememberInput): MemoryRecord {
    const tags = input.tags ?? [];
    const confidence = clamp(input.confidence ?? 0.7);
    const writtenAt = nowIso();
    const current = this.recall(input.scope, input.key);
    const version = current ? current.version + 1 : 1;
    const prevHash = current ? current.contentHash : null;
    const contentHash = hashBody({
      scope: input.scope,
      key: input.key,
      version,
      value: input.value,
      tags,
      agentId: input.agentId,
      writtenAt,
      prevHash,
    });

    this.db.exec("BEGIN");
    try {
      if (current) {
        this.db
          .prepare(
            "UPDATE entries SET superseded_at = ? WHERE scope = ? AND key = ? AND version = ?",
          )
          .run(writtenAt, input.scope, input.key, current.version);
      }
      this.db
        .prepare(
          `INSERT INTO entries
             (scope, key, version, value, tags, confidence, agent_id, session_id,
              written_at, superseded_at, outcome_count, content_hash, prev_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
        )
        .run(
          input.scope,
          input.key,
          version,
          JSON.stringify(input.value ?? null),
          JSON.stringify(tags),
          confidence,
          input.agentId,
          input.sessionId,
          writtenAt,
          contentHash,
          prevHash,
        );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const written = this.recallVersion(input.scope, input.key, version);
    if (!written) throw new Error("remember: record vanished after write");
    return written;
  }

  /** Current version of a key, or null. */
  recall(scope: string, key: string): MemoryRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM entries WHERE scope = ? AND key = ? AND superseded_at IS NULL",
      )
      .get(scope, key) as EntryRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** One exact version, superseded or not. */
  recallVersion(scope: string, key: string, version: number): MemoryRecord | null {
    const row = this.db
      .prepare("SELECT * FROM entries WHERE scope = ? AND key = ? AND version = ?")
      .get(scope, key, version) as EntryRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** Every version of a key, oldest first. */
  history(scope: string, key: string): MemoryRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM entries WHERE scope = ? AND key = ? ORDER BY version ASC",
      )
      .all(scope, key) as unknown as EntryRow[];
    return rows.map(toRecord);
  }

  /** Current records filtered by scope prefix, tag, free text, agent, confidence. */
  search(input: SearchInput = {}): MemoryRecord[] {
    const where: string[] = ["superseded_at IS NULL"];
    const params: Array<string | number> = [];

    if (input.scope) {
      where.push("(scope = ? OR scope LIKE ?)");
      params.push(input.scope, `${input.scope}/%`);
    }
    if (input.agentId) {
      where.push("agent_id = ?");
      params.push(input.agentId);
    }
    if (typeof input.minConfidence === "number") {
      where.push("confidence >= ?");
      params.push(input.minConfidence);
    }
    if (input.tag) {
      where.push("tags LIKE ?");
      params.push(`%"${input.tag}"%`);
    }
    if (input.query) {
      where.push("(value LIKE ? OR key LIKE ? OR scope LIKE ?)");
      const like = `%${input.query}%`;
      params.push(like, like, like);
    }

    const limit = Math.min(Math.max(input.limit ?? 20, 1), 200);
    const rows = this.db
      .prepare(
        `SELECT * FROM entries WHERE ${where.join(" AND ")}
         ORDER BY confidence DESC, written_at DESC LIMIT ?`,
      )
      .all(...params, limit) as unknown as EntryRow[];
    return rows.map(toRecord);
  }

  // --------------------------------------------------------------- handoff

  createHandoff(input: HandoffInput): HandoffPacket {
    const id = `h_${randomUUID().slice(0, 8)}`;
    const createdAt = nowIso();
    const refs = (input.refs ?? []).map((ref) => ({
      scope: ref.scope,
      key: ref.key,
      version: ref.version,
    }));

    this.db
      .prepare(
        `INSERT INTO handoffs
           (id, from_agent, to_agent, title, summary, next_steps, open_questions,
            refs, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run(
        id,
        input.fromAgent,
        input.toAgent ?? null,
        input.title,
        input.summary,
        JSON.stringify(input.nextSteps ?? []),
        JSON.stringify(input.openQuestions ?? []),
        JSON.stringify(refs),
        createdAt,
      );

    const packet = this.getHandoff(id);
    if (!packet) throw new Error("createHandoff: packet vanished after write");
    return packet;
  }

  getHandoff(id: string): HandoffPacket | null {
    const row = this.db.prepare("SELECT * FROM handoffs WHERE id = ?").get(id) as
      | HandoffRow
      | undefined;
    return row ? toPacket(row) : null;
  }

  listHandoffs(status?: HandoffStatus): HandoffPacket[] {
    const rows = (
      status
        ? this.db
            .prepare("SELECT * FROM handoffs WHERE status = ? ORDER BY created_at DESC")
            .all(status)
        : this.db.prepare("SELECT * FROM handoffs ORDER BY created_at DESC").all()
    ) as unknown as HandoffRow[];
    return rows.map(toPacket);
  }

  /** Oldest open packet addressed to this agent (or to nobody in particular). */
  private nextOpenHandoff(agentId: string): HandoffPacket | null {
    const row = this.db
      .prepare(
        `SELECT * FROM handoffs
         WHERE status = 'open' AND (to_agent IS NULL OR to_agent = ?)
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(agentId) as HandoffRow | undefined;
    return row ? toPacket(row) : null;
  }

  /**
   * Claim a handoff and resolve its refs in the same call, so the receiving
   * agent needs exactly one round trip to be up to speed.
   *
   * A ref whose version is no longer current is reported in `staleRefs`
   * instead of being silently swapped - the next agent must be told that the
   * ground moved under the packet.
   */
  resumeHandoff(opts: { id?: string; agentId: string }): ResumedHandoff | null {
    const packet = opts.id ? this.getHandoff(opts.id) : this.nextOpenHandoff(opts.agentId);
    if (!packet) return null;

    if (packet.status === "open") {
      const claimedAt = nowIso();
      this.db
        .prepare(
          "UPDATE handoffs SET status = 'claimed', claimed_by = ?, claimed_at = ? WHERE id = ?",
        )
        .run(opts.agentId, claimedAt, packet.id);
      packet.status = "claimed";
      packet.claimedBy = opts.agentId;
      packet.claimedAt = claimedAt;
    }

    const records: MemoryRecord[] = [];
    const staleRefs: Array<RecordRef & { currentVersion: number }> = [];
    for (const ref of packet.refs) {
      const pinned = this.recallVersion(ref.scope, ref.key, ref.version);
      if (pinned) records.push(pinned);
      const current = this.recall(ref.scope, ref.key);
      if (current && current.version !== ref.version) {
        staleRefs.push({ ...ref, currentVersion: current.version });
      }
    }
    return { packet, records, staleRefs };
  }

  closeHandoff(id: string): HandoffPacket | null {
    const packet = this.getHandoff(id);
    if (!packet) return null;
    const closedAt = nowIso();
    this.db
      .prepare("UPDATE handoffs SET status = 'closed', closed_at = ? WHERE id = ?")
      .run(closedAt, id);
    return { ...packet, status: "closed", closedAt };
  }

  // --------------------------------------------------------------- outcome

  /**
   * Move the confidence of the records that led to an outcome.
   * Positive outcomes close part of the gap to 1, negative ones scale down -
   * so confidence can approach the edges but never pins itself there.
   */
  recordOutcome(input: OutcomeInput): OutcomeReport {
    const effect = OUTCOME_EFFECT[input.outcomeType];
    const createdAt = nowIso();
    const affected: OutcomeReport["affected"] = [];

    for (const ref of input.refs) {
      const current = this.recall(ref.scope, ref.key);
      if (!current) continue;
      const before = current.confidence;
      const after = clamp(
        effect >= 0 ? before + effect * (1 - before) : before + effect * before,
      );
      this.db
        .prepare(
          `UPDATE entries SET confidence = ?, outcome_count = outcome_count + 1
           WHERE scope = ? AND key = ? AND version = ?`,
        )
        .run(after, current.scope, current.key, current.version);
      affected.push({
        scope: current.scope,
        key: current.key,
        version: current.version,
        confidenceBefore: before,
        confidenceAfter: after,
      });
    }

    this.db
      .prepare(
        `INSERT INTO outcomes
           (outcome_ref, outcome_type, agent_id, note, handoff_id, created_at, affected)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.outcomeRef,
        input.outcomeType,
        input.agentId,
        input.note ?? null,
        input.handoffId ?? null,
        createdAt,
        JSON.stringify(affected),
      );

    if (input.handoffId) this.closeHandoff(input.handoffId);

    return {
      outcomeRef: input.outcomeRef,
      outcomeType: input.outcomeType,
      agentId: input.agentId,
      note: input.note ?? null,
      handoffId: input.handoffId ?? null,
      createdAt,
      affected,
    };
  }

  // ----------------------------------------------------------- diagnostics

  stats(): MemoryStats {
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS records,
                SUM(CASE WHEN superseded_at IS NULL THEN 1 ELSE 0 END) AS current,
                COUNT(DISTINCT scope) AS scopes,
                AVG(CASE WHEN superseded_at IS NULL THEN confidence END) AS avg
         FROM entries`,
      )
      .get() as { records: number; current: number | null; scopes: number; avg: number | null };

    const agentRows = this.db
      .prepare(
        `SELECT agent_id AS agent, COUNT(*) AS n FROM entries
         WHERE superseded_at IS NULL GROUP BY agent_id`,
      )
      .all() as unknown as Array<{ agent: string; n: number }>;
    const handoffRows = this.db
      .prepare("SELECT status, COUNT(*) AS n FROM handoffs GROUP BY status")
      .all() as unknown as Array<{ status: HandoffStatus; n: number }>;
    const outcomes = (
      this.db.prepare("SELECT COUNT(*) AS n FROM outcomes").get() as { n: number }
    ).n;

    const agents: Record<string, number> = {};
    for (const row of agentRows) agents[row.agent] = row.n;
    const handoffs: Record<HandoffStatus, number> = { open: 0, claimed: 0, closed: 0 };
    for (const row of handoffRows) handoffs[row.status] = row.n;

    return {
      records: totals.records,
      currentRecords: totals.current ?? 0,
      scopes: totals.scopes,
      agents,
      avgConfidence: Number((totals.avg ?? 0).toFixed(4)),
      handoffs,
      outcomes,
    };
  }

  /** Recompute every hash and re-walk the chain. Catches edits made outside the API. */
  verify(): IntegrityReport {
    const rows = this.db
      .prepare("SELECT * FROM entries ORDER BY scope, key, version")
      .all() as unknown as EntryRow[];
    const report: IntegrityReport = { checked: 0, valid: 0, corrupted: [], chainBreaks: [] };
    const lastHash = new Map<string, string>();

    for (const row of rows) {
      const record = toRecord(row);
      report.checked += 1;
      const ref: RecordRef = {
        scope: record.scope,
        key: record.key,
        version: record.version,
      };
      const expected = hashBody({
        scope: record.scope,
        key: record.key,
        version: record.version,
        value: record.value,
        tags: record.tags,
        agentId: record.agentId,
        writtenAt: record.writtenAt,
        prevHash: record.prevHash,
      });
      if (expected !== record.contentHash) {
        report.corrupted.push(ref);
        continue;
      }
      const chainKey = `${record.scope} ${record.key}`;
      const previous = lastHash.get(chainKey) ?? null;
      if (record.prevHash !== previous) report.chainBreaks.push(ref);
      lastHash.set(chainKey, record.contentHash);
      report.valid += 1;
    }
    return report;
  }
}

function toRecord(row: EntryRow): MemoryRecord {
  return {
    scope: row.scope,
    key: row.key,
    version: row.version,
    value: JSON.parse(row.value) as unknown,
    tags: JSON.parse(row.tags) as string[],
    confidence: row.confidence,
    agentId: row.agent_id,
    sessionId: row.session_id,
    writtenAt: row.written_at,
    supersededAt: row.superseded_at,
    outcomeCount: row.outcome_count,
    contentHash: row.content_hash,
    prevHash: row.prev_hash,
  };
}

function toPacket(row: HandoffRow): HandoffPacket {
  return {
    id: row.id,
    fromAgent: row.from_agent,
    toAgent: row.to_agent,
    title: row.title,
    summary: row.summary,
    nextSteps: JSON.parse(row.next_steps) as string[],
    openQuestions: JSON.parse(row.open_questions) as string[],
    refs: JSON.parse(row.refs) as RecordRef[],
    status: row.status as HandoffStatus,
    createdAt: row.created_at,
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at,
    closedAt: row.closed_at,
  };
}
