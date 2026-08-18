import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteStore } from "../src/store.js";

const freshStore = (): SqliteStore =>
  new SqliteStore(path.join(mkdtempSync(path.join(tmpdir(), "ahm-")), "memory.db"));

const seed = (store: SqliteStore) =>
  store.remember({
    scope: "listing/1",
    key: "assessment",
    value: { verdict: "pursue" },
    agentId: "scout",
    sessionId: "s1",
    confidence: 0.8,
  });

test("resume claims the oldest open packet and resolves its refs", () => {
  const store = freshStore();
  const record = seed(store);
  const packet = store.createHandoff({
    fromAgent: "scout",
    title: "one listing",
    summary: "worth applying",
    nextSteps: ["draft the application"],
    refs: [{ scope: record.scope, key: record.key, version: record.version }],
  });

  const resumed = store.resumeHandoff({ agentId: "executor" });
  assert.equal(resumed?.packet.id, packet.id);
  assert.equal(resumed?.packet.status, "claimed");
  assert.equal(resumed?.packet.claimedBy, "executor");
  assert.equal(resumed?.records.length, 1);
  assert.deepEqual(resumed?.records[0]?.value, { verdict: "pursue" });
  assert.deepEqual(resumed?.staleRefs, []);
  store.close();
});

test("a claimed packet is not handed out twice", () => {
  const store = freshStore();
  store.createHandoff({ fromAgent: "scout", title: "t", summary: "s" });
  store.resumeHandoff({ agentId: "executor" });
  assert.equal(store.resumeHandoff({ agentId: "executor-2" }), null);
  store.close();
});

test("a packet addressed to someone else is not picked up", () => {
  const store = freshStore();
  store.createHandoff({ fromAgent: "scout", title: "t", summary: "s", toAgent: "reviewer" });
  assert.equal(store.resumeHandoff({ agentId: "executor" }), null);
  assert.equal(store.resumeHandoff({ agentId: "reviewer" })?.packet.status, "claimed");
  store.close();
});

test("a ref whose version moved on is reported as stale, not silently updated", () => {
  const store = freshStore();
  const record = seed(store);
  store.createHandoff({
    fromAgent: "scout",
    title: "one listing",
    summary: "worth applying",
    refs: [{ scope: record.scope, key: record.key, version: record.version }],
  });
  store.remember({
    scope: "listing/1",
    key: "assessment",
    value: { verdict: "skip", reason: "re-posted job" },
    agentId: "scout",
    sessionId: "s2",
    confidence: 0.85,
  });

  const resumed = store.resumeHandoff({ agentId: "executor" });
  assert.deepEqual(resumed?.records[0]?.value, { verdict: "pursue" }, "pinned version is served");
  assert.deepEqual(resumed?.staleRefs, [
    { scope: "listing/1", key: "assessment", version: 1, currentVersion: 2 },
  ]);
  store.close();
});

test("an outcome carrying a handoff_id closes that packet", () => {
  const store = freshStore();
  const record = seed(store);
  const packet = store.createHandoff({ fromAgent: "scout", title: "t", summary: "s" });
  store.resumeHandoff({ agentId: "executor" });

  store.recordOutcome({
    outcomeRef: "RUN-1",
    outcomeType: "success",
    agentId: "executor",
    handoffId: packet.id,
    refs: [{ scope: record.scope, key: record.key, version: record.version }],
  });

  assert.equal(store.getHandoff(packet.id)?.status, "closed");
  assert.equal(store.stats().handoffs.closed, 1);
  store.close();
});

test("resume by id works even after the packet was claimed", () => {
  const store = freshStore();
  const packet = store.createHandoff({ fromAgent: "scout", title: "t", summary: "s" });
  store.resumeHandoff({ agentId: "executor" });
  const again = store.resumeHandoff({ id: packet.id, agentId: "executor" });
  assert.equal(again?.packet.id, packet.id);
  assert.equal(again?.packet.claimedBy, "executor");
  store.close();
});

test("two stores on the same file see each other's work", () => {
  const dbPath = path.join(mkdtempSync(path.join(tmpdir(), "ahm-")), "memory.db");
  const scout = new SqliteStore(dbPath);
  const record = seed(scout);
  scout.createHandoff({
    fromAgent: "scout",
    title: "cross-process",
    summary: "the point of the whole project",
    refs: [{ scope: record.scope, key: record.key, version: record.version }],
  });
  scout.close();

  const executor = new SqliteStore(dbPath);
  const resumed = executor.resumeHandoff({ agentId: "executor" });
  assert.equal(resumed?.packet.title, "cross-process");
  assert.equal(resumed?.records.length, 1);
  executor.close();
});
