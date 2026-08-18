#!/usr/bin/env node
/**
 * agent-handoff-memory - an MCP server over a shared, versioned agent memory.
 *
 * Seven tools: remember, recall, history, handoff, resume, record_outcome,
 * memory_stats. Every MCP client (Claude Code, Claude Desktop, Cursor, or the
 * demo agents in ./demo) spawns its own copy of this process; they share state
 * through one SQLite file, which is why the store runs in WAL mode.
 *
 * Environment:
 *   MEMORY_DB   path to the database file (default ./agent-memory.db)
 *   AGENT_ID    who this server writes as (default "agent")
 *   SESSION_ID  session label for provenance (default random)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { OUTCOME_TYPES, type OutcomeType, type RecordRef } from "./models.js";
import { SqliteStore } from "./store.js";

const DB_PATH = process.env.MEMORY_DB ?? "./agent-memory.db";
const AGENT_ID = process.env.AGENT_ID ?? "agent";
const SESSION_ID = process.env.SESSION_ID ?? `sess-${randomUUID().slice(0, 8)}`;

/**
 * Which records this session has touched, newest last.
 * A handoff written without explicit refs is filled from here - the packet
 * then pins exactly what the agent actually read and wrote, not what it
 * remembered to mention.
 */
class SessionTracker {
  private readonly touched = new Map<string, RecordRef>();

  note(ref: RecordRef): void {
    this.touched.set(`${ref.scope}/${ref.key}`, ref);
  }

  refs(): RecordRef[] {
    return [...this.touched.values()];
  }

  clear(): void {
    this.touched.clear();
  }
}

const asJson = (payload: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
});

export function createServer(store: SqliteStore, agentId = AGENT_ID, sessionId = SESSION_ID) {
  const server = new McpServer(
    { name: "agent-handoff-memory", version: "0.1.0" },
    {
      instructions:
        "Shared memory for several agents. Write facts with `remember`, read " +
        "them with `recall`/`history`, pass work to the next agent with " +
        "`handoff`, pick work up with `resume`, and report what happened with " +
        "`record_outcome` so confidence follows reality.",
    },
  );
  const tracker = new SessionTracker();

  server.registerTool(
    "remember",
    {
      title: "Remember a fact",
      description:
        "Store a fact under scope+key. Writing an existing key appends a new " +
        "version instead of overwriting, so nothing is ever silently lost.",
      inputSchema: {
        scope: z.string().min(1).describe('Namespace, e.g. "listing/482" or "source/boards-io"'),
        key: z.string().min(1).describe('Name inside the scope, e.g. "assessment"'),
        value: z.unknown().describe("Any JSON value"),
        tags: z.array(z.string()).optional().describe("Labels for later filtering"),
        confidence: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("How much you trust this, 0..1 (default 0.7)"),
      },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ scope, key, value, tags, confidence }) => {
      const record = store.remember({
        scope,
        key,
        value,
        tags,
        confidence,
        agentId,
        sessionId,
      });
      tracker.note({ scope: record.scope, key: record.key, version: record.version });
      return asJson({
        stored: { scope: record.scope, key: record.key, version: record.version },
        confidence: record.confidence,
        contentHash: record.contentHash,
        supersedes: record.version > 1 ? record.version - 1 : null,
      });
    },
  );

  server.registerTool(
    "recall",
    {
      title: "Recall facts",
      description:
        "Read the current version of a key (scope+key), or search current " +
        "records by scope prefix, tag, free text and minimum confidence.",
      inputSchema: {
        scope: z.string().optional().describe("Exact scope, or a prefix when searching"),
        key: z.string().optional().describe("Exact key - returns one record"),
        query: z.string().optional().describe("Free-text match on value, key or scope"),
        tag: z.string().optional(),
        min_confidence: z.number().min(0).max(1).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ scope, key, query, tag, min_confidence, limit }) => {
      if (scope && key) {
        const record = store.recall(scope, key);
        if (record) {
          tracker.note({ scope: record.scope, key: record.key, version: record.version });
        }
        return asJson({ found: Boolean(record), record });
      }
      const records = store.search({
        scope,
        query,
        tag,
        minConfidence: min_confidence,
        limit,
      });
      for (const record of records) {
        tracker.note({ scope: record.scope, key: record.key, version: record.version });
      }
      return asJson({ count: records.length, records });
    },
  );

  server.registerTool(
    "history",
    {
      title: "Version history",
      description:
        "Every version of one key, oldest first: who wrote it, when, with what " +
        "confidence, and the hash chain that ties the versions together.",
      inputSchema: { scope: z.string().min(1), key: z.string().min(1) },
      annotations: { readOnlyHint: true },
    },
    async ({ scope, key }) =>
      asJson({
        scope,
        key,
        versions: store.history(scope, key).map((record) => ({
          version: record.version,
          value: record.value,
          confidence: record.confidence,
          agentId: record.agentId,
          writtenAt: record.writtenAt,
          supersededAt: record.supersededAt,
          outcomeCount: record.outcomeCount,
          contentHash: record.contentHash.slice(0, 12),
          prevHash: record.prevHash ? record.prevHash.slice(0, 12) : null,
        })),
      }),
  );

  server.registerTool(
    "handoff",
    {
      title: "Hand work to the next agent",
      description:
        "Write a handoff packet: what was done, what is left, what is still " +
        "unclear, and which exact record versions the next agent must read. " +
        "With no refs given, everything this session touched is pinned.",
      inputSchema: {
        title: z.string().min(1),
        summary: z.string().min(1).describe("State of play in a few sentences"),
        next_steps: z.array(z.string()).optional(),
        open_questions: z.array(z.string()).optional(),
        to_agent: z.string().optional().describe("Leave empty for whoever picks it up"),
        refs: z
          .array(
            z.object({
              scope: z.string(),
              key: z.string(),
              version: z.number().int().min(1),
            }),
          )
          .optional(),
      },
    },
    async ({ title, summary, next_steps, open_questions, to_agent, refs }) => {
      const packet = store.createHandoff({
        fromAgent: agentId,
        toAgent: to_agent ?? null,
        title,
        summary,
        nextSteps: next_steps,
        openQuestions: open_questions,
        refs: refs ?? tracker.refs(),
      });
      tracker.clear();
      return asJson({
        handoff_id: packet.id,
        pinned_records: packet.refs.length,
        packet,
      });
    },
  );

  server.registerTool(
    "resume",
    {
      title: "Pick up a handoff",
      description:
        "Claim the oldest open packet addressed to this agent (or a specific " +
        "one by id) and get back the packet together with the pinned records. " +
        "Refs whose version has moved on are reported as stale rather than " +
        "silently swapped for the newer version.",
      inputSchema: { handoff_id: z.string().optional() },
    },
    async ({ handoff_id }) => {
      const resumed = store.resumeHandoff({ id: handoff_id, agentId });
      if (!resumed) return asJson({ found: false, reason: "no open handoff for this agent" });
      for (const record of resumed.records) {
        tracker.note({ scope: record.scope, key: record.key, version: record.version });
      }
      return asJson({ found: true, ...resumed });
    },
  );

  server.registerTool(
    "record_outcome",
    {
      title: "Report what actually happened",
      description:
        "Close the loop: report success or failure against the records that " +
        "drove the decision. Their confidence moves accordingly, and the " +
        "before/after values are kept as an audit trail. Pass handoff_id to " +
        "close the packet in the same call.",
      inputSchema: {
        outcome_ref: z.string().min(1).describe('External reference, e.g. "RUN-42"'),
        outcome: z.enum(OUTCOME_TYPES as unknown as [OutcomeType, ...OutcomeType[]]),
        note: z.string().optional(),
        handoff_id: z.string().optional(),
        refs: z
          .array(
            z.object({
              scope: z.string(),
              key: z.string(),
              version: z.number().int().min(1),
            }),
          )
          .optional()
          .describe("Defaults to every record this session touched"),
      },
    },
    async ({ outcome_ref, outcome, note, handoff_id, refs }) => {
      const report = store.recordOutcome({
        outcomeRef: outcome_ref,
        outcomeType: outcome,
        agentId,
        note: note ?? null,
        handoffId: handoff_id ?? null,
        refs: refs ?? tracker.refs(),
      });
      return asJson(report);
    },
  );

  server.registerTool(
    "memory_stats",
    {
      title: "Memory statistics",
      description:
        "Counts per agent and scope, average confidence, handoff states, and " +
        "an integrity check of the hash chain.",
      inputSchema: { verify: z.boolean().optional().describe("Also re-walk every hash") },
      annotations: { readOnlyHint: true },
    },
    async ({ verify }) =>
      asJson({
        database: DB_PATH,
        agent: agentId,
        session: sessionId,
        stats: store.stats(),
        integrity: verify ? store.verify() : undefined,
      }),
  );

  return server;
}

async function main(): Promise<void> {
  const store = new SqliteStore(DB_PATH);
  const server = createServer(store);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout belongs to the protocol; anything human-readable goes to stderr.
  process.stderr.write(
    `agent-handoff-memory ready - db=${DB_PATH} agent=${AGENT_ID} session=${SESSION_ID}\n`,
  );
}

// pathToFileURL, not string concatenation: a path containing spaces encodes to
// %20 in import.meta.url and the naive comparison silently never matches.
const entry = process.argv[1];
const isEntry = entry ? pathToFileURL(entry).href === import.meta.url : false;
if (isEntry) {
  main().catch((err: unknown) => {
    process.stderr.write(`fatal: ${String(err)}\n`);
    process.exit(1);
  });
}
