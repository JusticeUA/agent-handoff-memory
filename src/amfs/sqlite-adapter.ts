/**
 * SqliteAmfsAdapter - a durable adapter for the SenseLab AMFS TypeScript SDK.
 *
 * Why it exists: `@senselab-ai/amfs` 0.3.2 ships two adapters - `InMemoryAdapter`
 * (everything is lost when the process exits; its own source note says a real
 * filesystem adapter "would require Node.js fs and chokidar") and `HttpAdapter`
 * (needs a hosted endpoint and an API key). A local agent that must survive a
 * restart has nothing in between. This is that middle: one SQLite file, no
 * native build step, `AmfsAdapter` semantics preserved.
 *
 * It also fills in two fields the in-memory adapter leaves empty - `contentHash`
 * and `integrityChain` - so a stored history can be checked for tampering, and
 * it implements the optional `listCommits`/`getCommit` so `commitLog()` on the
 * SDK returns something.
 *
 * Usage:
 *   const mem = new AgentMemory("scout", { adapter: new SqliteAmfsAdapter("memory.db") });
 */
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  AMFS_OUTCOME_MULTIPLIERS,
  type AmfsAdapterLike,
  type AmfsCommit,
  type AmfsMemoryEntry,
  type AmfsOutcomeRecord,
  type AmfsWatchHandle,
} from "./types.js";

interface EntryRow {
  entity_path: string;
  key: string;
  version: number;
  entry: string;
  confidence: number;
  superseded: number;
}

interface CommitRow {
  id: string;
  payload: string;
  created_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS amfs_entries (
  entity_path TEXT    NOT NULL,
  key         TEXT    NOT NULL,
  version     INTEGER NOT NULL,
  entry       TEXT    NOT NULL,
  confidence  REAL    NOT NULL,
  superseded  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entity_path, key, version)
);
CREATE INDEX IF NOT EXISTS amfs_entries_current
  ON amfs_entries (entity_path, key, superseded);

CREATE TABLE IF NOT EXISTS amfs_commits (
  id         TEXT PRIMARY KEY,
  payload    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export interface SqliteAmfsAdapterOptions {
  /** Branch recorded on commits; matches the SDK's default. */
  branch?: string;
  namespace?: string;
}

export class SqliteAmfsAdapter implements AmfsAdapterLike {
  private readonly db: DatabaseSync;
  private readonly watchers = new Map<string, Set<(entry: AmfsMemoryEntry) => void>>();
  private readonly branch: string;
  private readonly namespace: string;

  constructor(path: string, options: SqliteAmfsAdapterOptions = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
    this.branch = options.branch ?? "main";
    this.namespace = options.namespace ?? "default";
  }

  close(): void {
    this.db.close();
  }

  read(
    entityPath: string,
    key: string,
    options?: { minConfidence?: number },
  ): AmfsMemoryEntry | null {
    const row = this.db
      .prepare(
        `SELECT * FROM amfs_entries
         WHERE entity_path = ? AND key = ? AND superseded = 0`,
      )
      .get(entityPath, key) as EntryRow | undefined;
    if (!row) return null;
    const entry = decode(row);
    if (options?.minConfidence && entry.confidence < options.minConfidence) return null;
    return entry;
  }

  /**
   * Append the next version. The SDK hands us an entry with its own idea of the
   * version number; like the in-memory adapter we overwrite it with `current + 1`
   * so two writers against one file cannot collide on a version.
   */
  write(entry: AmfsMemoryEntry): AmfsMemoryEntry {
    const current = this.read(entry.entityPath, entry.key);
    const version = (current?.version ?? 0) + 1;
    const prevHash = current?.contentHash ?? null;
    const written: AmfsMemoryEntry = {
      ...entry,
      version,
      contentHash: contentHash(entry, version),
      integrityChain: prevHash,
      commitId: entry.commitId ?? null,
      branch: entry.branch ?? this.branch,
    };

    this.db.exec("BEGIN");
    try {
      if (current) {
        this.db
          .prepare(
            `UPDATE amfs_entries SET superseded = 1
             WHERE entity_path = ? AND key = ? AND version = ?`,
          )
          .run(entry.entityPath, entry.key, current.version);
      }
      const commit = this.makeCommit(written);
      written.commitId = commit.id;
      this.db
        .prepare(
          `INSERT INTO amfs_entries (entity_path, key, version, entry, confidence, superseded)
           VALUES (?, ?, ?, ?, ?, 0)`,
        )
        .run(
          written.entityPath,
          written.key,
          version,
          JSON.stringify(written),
          written.confidence,
        );
      this.db
        .prepare("INSERT INTO amfs_commits (id, payload, created_at) VALUES (?, ?, ?)")
        .run(commit.id, JSON.stringify(commit), commit.createdAt);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.notify(written);
    return written;
  }

  list(
    entityPath?: string,
    options?: { includeSuperseded?: boolean },
  ): AmfsMemoryEntry[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (!options?.includeSuperseded) where.push("superseded = 0");
    if (entityPath) {
      where.push("(entity_path = ? OR entity_path LIKE ?)");
      params.push(entityPath, `${entityPath}/%`);
    }
    const sql =
      "SELECT * FROM amfs_entries" +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY entity_path, key, version";
    const rows = this.db.prepare(sql).all(...params) as unknown as EntryRow[];
    return rows.map(decode);
  }

  watch(
    entityPath: string,
    callback: (entry: AmfsMemoryEntry) => void,
  ): AmfsWatchHandle {
    let callbacks = this.watchers.get(entityPath);
    if (!callbacks) {
      callbacks = new Set();
      this.watchers.set(entityPath, callbacks);
    }
    callbacks.add(callback);
    let cancelled = false;
    return {
      cancel: () => {
        this.watchers.get(entityPath)?.delete(callback);
        cancelled = true;
      },
      get cancelled() {
        return cancelled;
      },
    };
  }

  /**
   * Apply an outcome to the entries that caused it, using the SDK's own
   * multiplier table, and append the result as a new version (the in-memory
   * adapter does the same, so histories stay comparable).
   */
  commitOutcome(record: AmfsOutcomeRecord): AmfsMemoryEntry[] {
    const multiplier = AMFS_OUTCOME_MULTIPLIERS[record.outcomeType] ?? 1;
    const updated: AmfsMemoryEntry[] = [];
    for (const spec of record.causalEntryKeys) {
      const cut = spec.lastIndexOf("/");
      if (cut === -1) continue;
      const entityPath = spec.slice(0, cut);
      const key = spec.slice(cut + 1);
      const current = this.read(entityPath, key);
      if (!current) continue;
      updated.push(
        this.write({
          ...current,
          confidence: current.confidence * multiplier * record.causalConfidence,
          outcomeCount: current.outcomeCount + 1,
        }),
      );
    }
    return updated;
  }

  listCommits(options?: { limit?: number }): AmfsCommit[] {
    const limit = Math.min(Math.max(options?.limit ?? 20, 1), 500);
    const rows = this.db
      .prepare("SELECT * FROM amfs_commits ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as unknown as CommitRow[];
    return rows.map((row) => JSON.parse(row.payload) as AmfsCommit);
  }

  getCommit(commitId: string): AmfsCommit | null {
    const row = this.db
      .prepare("SELECT * FROM amfs_commits WHERE id = ?")
      .get(commitId) as CommitRow | undefined;
    return row ? (JSON.parse(row.payload) as AmfsCommit) : null;
  }

  private makeCommit(entry: AmfsMemoryEntry): AmfsCommit {
    const parent = this.db
      .prepare("SELECT id FROM amfs_commits ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get() as { id: string } | undefined;
    return {
      id: `c_${randomUUID().slice(0, 8)}`,
      message: `write ${entry.entityPath}/${entry.key} v${entry.version}`,
      authorAgentId: entry.provenance.agentId,
      sessionId: entry.provenance.sessionId,
      entries: [
        {
          entityPath: entry.entityPath,
          key: entry.key,
          version: entry.version,
          contentHash: entry.contentHash,
        },
      ],
      treeHash: entry.contentHash,
      parentIds: parent ? [parent.id] : [],
      branch: entry.branch ?? this.branch,
      createdAt: new Date().toISOString(),
      namespace: this.namespace,
    };
  }

  private notify(entry: AmfsMemoryEntry): void {
    for (const [path, callbacks] of this.watchers) {
      if (entry.entityPath === path || entry.entityPath.startsWith(`${path}/`)) {
        for (const callback of callbacks) callback(entry);
      }
    }
  }
}

function contentHash(entry: AmfsMemoryEntry, version: number): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        entry.entityPath,
        entry.key,
        version,
        entry.value,
        entry.provenance.agentId,
        entry.provenance.writtenAt,
      ]),
    )
    .digest("hex");
}

function decode(row: EntryRow): AmfsMemoryEntry {
  const entry = JSON.parse(row.entry) as AmfsMemoryEntry;
  return { ...entry, confidence: row.confidence, version: row.version };
}
