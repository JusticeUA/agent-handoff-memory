/**
 * End-to-end over the MCP protocol itself: a real client and a real server
 * joined by an in-memory transport pair, so the tool schemas and the JSON that
 * crosses the wire are exercised, not just the store underneath.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { SqliteStore } from "../src/store.js";

interface Harness {
  client: Client;
  store: SqliteStore;
  call: <T>(tool: string, args?: Record<string, unknown>) => Promise<T>;
  close: () => Promise<void>;
}

async function harness(agentId: string, dbPath?: string): Promise<Harness> {
  const file = dbPath ?? path.join(mkdtempSync(path.join(tmpdir(), "ahm-")), "memory.db");
  const store = new SqliteStore(file);
  const server = createServer(store, agentId, `${agentId}-session`);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    store,
    async call<T>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await client.callTool({ name: tool, arguments: args });
      const content = result.content as Array<{ type: string; text?: string }>;
      assert.equal(result.isError ?? false, false, `tool ${tool} returned an error`);
      return JSON.parse(content[0]?.text ?? "null") as T;
    },
    async close() {
      await client.close();
      store.close();
    },
  };
}

test("the server exposes exactly the documented tool surface", async () => {
  const h = await harness("scout");
  const tools = (await h.client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(tools, [
    "handoff",
    "history",
    "memory_stats",
    "recall",
    "record_outcome",
    "remember",
    "resume",
  ]);
  await h.close();
});

test("remember then recall round-trips a value through MCP", async () => {
  const h = await harness("scout");
  const stored = await h.call<{ stored: { version: number } }>("remember", {
    scope: "listing/1",
    key: "assessment",
    value: { verdict: "pursue", score: 0.9 },
    tags: ["crawl"],
    confidence: 0.8,
  });
  assert.equal(stored.stored.version, 1);

  const recalled = await h.call<{ found: boolean; record: { value: unknown; agentId: string } }>(
    "recall",
    { scope: "listing/1", key: "assessment" },
  );
  assert.equal(recalled.found, true);
  assert.deepEqual(recalled.record.value, { verdict: "pursue", score: 0.9 });
  assert.equal(recalled.record.agentId, "scout");
  await h.close();
});

test("a handoff with no refs pins whatever the session touched", async () => {
  const h = await harness("scout");
  await h.call("remember", { scope: "listing/1", key: "assessment", value: { verdict: "pursue" } });
  await h.call("remember", { scope: "source/board", key: "rate-limit", value: { rpm: 40 } });

  const handoff = await h.call<{ pinned_records: number; packet: { refs: unknown[] } }>("handoff", {
    title: "session 1",
    summary: "two facts written",
  });
  assert.equal(handoff.pinned_records, 2);
  await h.close();
});

test("a second agent resumes the packet and gets the pinned records", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "ahm-")), "memory.db");
  const scout = await harness("scout-agent", file);
  await scout.call("remember", {
    scope: "listing/1",
    key: "assessment",
    value: { verdict: "pursue" },
  });
  const handoff = await scout.call<{ handoff_id: string }>("handoff", {
    title: "one listing",
    summary: "worth applying",
    next_steps: ["draft the application"],
  });
  await scout.close();

  const executor = await harness("executor-agent", file);
  const resumed = await executor.call<{
    found: boolean;
    packet: { id: string; fromAgent: string; nextSteps: string[] };
    records: Array<{ scope: string; version: number }>;
  }>("resume");
  assert.equal(resumed.found, true);
  assert.equal(resumed.packet.id, handoff.handoff_id);
  assert.equal(resumed.packet.fromAgent, "scout-agent");
  assert.deepEqual(resumed.packet.nextSteps, ["draft the application"]);
  assert.equal(resumed.records[0]?.scope, "listing/1");
  await executor.close();
});

test("record_outcome moves confidence and history shows the versions", async () => {
  const h = await harness("executor");
  await h.call("remember", {
    scope: "listing/1",
    key: "assessment",
    value: { verdict: "pursue" },
    confidence: 0.5,
  });
  await h.call("remember", {
    scope: "listing/1",
    key: "assessment",
    value: { verdict: "pursue", note: "second look" },
    confidence: 0.6,
  });

  const outcome = await h.call<{
    affected: Array<{ confidenceBefore: number; confidenceAfter: number }>;
  }>("record_outcome", {
    outcome_ref: "RUN-1",
    outcome: "failure",
    refs: [{ scope: "listing/1", key: "assessment", version: 2 }],
  });
  assert.equal(outcome.affected[0]?.confidenceBefore, 0.6);
  assert.ok(outcome.affected[0]!.confidenceAfter < 0.6);

  const history = await h.call<{ versions: Array<{ version: number; prevHash: string | null }> }>(
    "history",
    { scope: "listing/1", key: "assessment" },
  );
  assert.equal(history.versions.length, 2);
  assert.equal(history.versions[0]?.prevHash, null);
  assert.ok(history.versions[1]?.prevHash);
  await h.close();
});

test("resume with nothing waiting answers cleanly instead of throwing", async () => {
  const h = await harness("executor");
  const resumed = await h.call<{ found: boolean; reason: string }>("resume");
  assert.equal(resumed.found, false);
  assert.match(resumed.reason, /no open handoff/);
  await h.close();
});

test("memory_stats can verify the hash chain on request", async () => {
  const h = await harness("scout");
  await h.call("remember", { scope: "listing/1", key: "assessment", value: { verdict: "pursue" } });
  const stats = await h.call<{
    stats: { records: number };
    integrity: { checked: number; valid: number };
  }>("memory_stats", { verify: true });
  assert.equal(stats.stats.records, 1);
  assert.deepEqual([stats.integrity.checked, stats.integrity.valid], [1, 1]);
  await h.close();
});

test("invalid arguments are rejected by the tool schema", async () => {
  const h = await harness("scout");
  const result = await h.client.callTool({
    name: "remember",
    arguments: { scope: "listing/1", key: "assessment", value: {}, confidence: 5 },
  });
  assert.equal(result.isError, true);
  await h.close();
});
