/**
 * Contract parity: the SQLite adapter must behave like the SDK's own in-memory
 * adapter, then add what the in-memory one cannot do - survive a restart.
 *
 * Skipped automatically when the optional `@senselab-ai/amfs` dependency is
 * not installed, so the suite stays green in a bare checkout.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteAmfsAdapter } from "../src/amfs/sqlite-adapter.js";
import type { AmfsAdapterLike, AmfsMemoryEntry } from "../src/amfs/types.js";

type Sdk = typeof import("@senselab-ai/amfs");

const sdk: Sdk | null = await import("@senselab-ai/amfs").catch(() => null);
const skip = sdk ? false : "@senselab-ai/amfs is not installed";

const dbFile = (): string => path.join(mkdtempSync(path.join(tmpdir(), "amfs-")), "amfs.db");

/** One scripted agent session, run against whichever adapter is passed in. */
function session(adapter: AmfsAdapterLike): Record<string, unknown> {
  const memory = new sdk!.AgentMemory("scout-agent", {
    adapter: adapter as never,
    sessionId: "fixed-session",
  });
  memory.write("listing/482", "assessment", { verdict: "maybe" }, { confidence: 0.6 });
  memory.write("listing/482", "assessment", { verdict: "pursue" }, { confidence: 0.8 });
  memory.write("source/board", "rate-limit", { rpm: 40 }, { confidence: 0.5 });
  const current = memory.read("listing/482", "assessment");
  const updated = memory.commitOutcome("RUN-1", sdk!.OutcomeType.SUCCESS, [
    "listing/482/assessment",
  ]);
  return {
    currentVersion: current?.version,
    currentValue: current?.value,
    historyVersions: memory.history("listing/482", "assessment").map((e) => e.version),
    listedKeys: memory
      .list()
      .map((e: AmfsMemoryEntry) => `${e.entityPath}/${e.key}`)
      .sort(),
    outcomeUpdated: updated.length,
    confidenceAfterOutcome: Number(updated[0]?.confidence.toFixed(6)),
    scopedListing: memory.list("listing").length,
  };
}

test("SQLite adapter matches the in-memory adapter step for step", { skip }, () => {
  const inMemory = session(new sdk!.InMemoryAdapter() as unknown as AmfsAdapterLike);
  const onDisk = session(new SqliteAmfsAdapter(dbFile()));
  assert.deepEqual(onDisk, inMemory);
});

test("entries survive the process that wrote them", { skip }, () => {
  const file = dbFile();
  const first = new SqliteAmfsAdapter(file);
  const writer = new sdk!.AgentMemory("scout-agent", { adapter: first as never });
  writer.write("listing/482", "assessment", { verdict: "pursue" }, { confidence: 0.8 });
  first.close();

  const second = new SqliteAmfsAdapter(file);
  const reader = new sdk!.AgentMemory("executor-agent", { adapter: second as never });
  const entry = reader.read("listing/482", "assessment");
  assert.deepEqual(entry?.value, { verdict: "pursue" });
  assert.equal(entry?.provenance.agentId, "scout-agent", "provenance survives the restart");
  second.close();
});

test("the adapter fills in the integrity fields the SDK leaves empty", { skip }, () => {
  const adapter = new SqliteAmfsAdapter(dbFile());
  const memory = new sdk!.AgentMemory("scout-agent", { adapter: adapter as never });
  const first = memory.write("listing/482", "assessment", { verdict: "maybe" });
  const second = memory.write("listing/482", "assessment", { verdict: "pursue" });

  assert.ok(first.contentHash, "content hash is written");
  assert.equal(first.integrityChain, null, "first version has nothing to chain to");
  assert.equal(second.integrityChain, first.contentHash, "second version chains to the first");

  const viaInMemory = new sdk!.AgentMemory("scout-agent", { adapter: new sdk!.InMemoryAdapter() });
  assert.equal(
    viaInMemory.write("listing/482", "assessment", { verdict: "maybe" }).contentHash,
    null,
    "the in-memory adapter leaves contentHash null - this is the gap being filled",
  );
  adapter.close();
});

test("commitLog() returns commits instead of nothing", { skip }, () => {
  const adapter = new SqliteAmfsAdapter(dbFile());
  const memory = new sdk!.AgentMemory("scout-agent", { adapter: adapter as never });
  memory.write("listing/482", "assessment", { verdict: "maybe" });
  memory.write("listing/482", "assessment", { verdict: "pursue" });

  const commits = memory.commitLog(10);
  assert.equal(commits.length, 2);
  assert.match(commits[0]!.message, /listing\/482\/assessment/);
  assert.equal(commits[0]!.parentIds.length, 1, "commits form a chain");
  assert.equal(
    new sdk!.AgentMemory("scout-agent", { adapter: new sdk!.InMemoryAdapter() }).commitLog(10).length,
    0,
    "the in-memory adapter has no commit log - this is the gap being filled",
  );
  adapter.close();
});

test("watch() fires on writes below the watched path", { skip }, () => {
  const adapter = new SqliteAmfsAdapter(dbFile());
  const seen: string[] = [];
  const handle = adapter.watch("listing", (entry) => seen.push(`${entry.entityPath}/${entry.key}`));
  const memory = new sdk!.AgentMemory("scout-agent", { adapter: adapter as never });
  memory.write("listing/482", "assessment", { verdict: "pursue" });
  memory.write("source/board", "rate-limit", { rpm: 40 });
  handle.cancel();
  memory.write("listing/553", "assessment", { verdict: "pursue" });

  assert.deepEqual(seen, ["listing/482/assessment"]);
  assert.equal(handle.cancelled, true);
  adapter.close();
});
