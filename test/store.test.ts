import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteStore } from "../src/store.js";

const freshStore = (): SqliteStore =>
  new SqliteStore(path.join(mkdtempSync(path.join(tmpdir(), "ahm-")), "memory.db"));

const write = (store: SqliteStore, value: unknown, confidence?: number) =>
  store.remember({
    scope: "listing/1",
    key: "assessment",
    value,
    agentId: "scout",
    sessionId: "s1",
    confidence,
  });

test("writing an existing key appends a version and supersedes the old one", () => {
  const store = freshStore();
  const first = write(store, { verdict: "maybe" });
  const second = write(store, { verdict: "pursue" });

  assert.equal(first.version, 1);
  assert.equal(second.version, 2);
  assert.equal(store.recall("listing/1", "assessment")?.version, 2);
  assert.equal(store.recallVersion("listing/1", "assessment", 1)?.supersededAt !== null, true);
  assert.deepEqual(
    store.history("listing/1", "assessment").map((r) => r.version),
    [1, 2],
  );
  store.close();
});

test("each version chains to the hash of the one before it", () => {
  const store = freshStore();
  const first = write(store, { verdict: "maybe" });
  const second = write(store, { verdict: "pursue" });

  assert.equal(first.prevHash, null);
  assert.equal(second.prevHash, first.contentHash);
  assert.deepEqual(store.verify(), { checked: 2, valid: 2, corrupted: [], chainBreaks: [] });
  store.close();
});

test("verify() catches a value edited behind the API's back", () => {
  const dbPath = path.join(mkdtempSync(path.join(tmpdir(), "ahm-")), "memory.db");
  const store = new SqliteStore(dbPath);
  write(store, { verdict: "maybe" });
  store.close();

  const raw = new DatabaseSync(dbPath);
  raw.prepare("UPDATE entries SET value = ? WHERE scope = ? AND key = ?").run(
    JSON.stringify({ verdict: "pursue" }),
    "listing/1",
    "assessment",
  );
  raw.close();

  const reopened = new SqliteStore(dbPath);
  const report = reopened.verify();
  assert.equal(report.valid, 0);
  assert.deepEqual(report.corrupted, [{ scope: "listing/1", key: "assessment", version: 1 }]);
  reopened.close();
});

test("search filters by scope prefix, tag and confidence", () => {
  const store = freshStore();
  store.remember({
    scope: "listing/1",
    key: "assessment",
    value: { verdict: "pursue" },
    tags: ["crawl", "pursue"],
    confidence: 0.9,
    agentId: "scout",
    sessionId: "s1",
  });
  store.remember({
    scope: "listing/2",
    key: "assessment",
    value: { verdict: "skip" },
    tags: ["crawl", "skip"],
    confidence: 0.4,
    agentId: "scout",
    sessionId: "s1",
  });
  store.remember({
    scope: "source/board",
    key: "rate-limit",
    value: { rpm: 40 },
    tags: ["operational"],
    confidence: 0.6,
    agentId: "scout",
    sessionId: "s1",
  });

  assert.equal(store.search({ scope: "listing" }).length, 2);
  assert.equal(store.search({ tag: "pursue" }).length, 1);
  assert.equal(store.search({ minConfidence: 0.5 }).length, 2);
  assert.equal(store.search({ query: "rate" }).length, 1);
  store.close();
});

test("search only returns current versions", () => {
  const store = freshStore();
  write(store, { verdict: "maybe" });
  write(store, { verdict: "pursue" });
  const found = store.search({ scope: "listing/1" });
  assert.equal(found.length, 1);
  assert.equal(found[0]?.version, 2);
  store.close();
});

test("outcomes move confidence toward the evidence and record before/after", () => {
  const store = freshStore();
  const record = write(store, { verdict: "pursue" }, 0.5);

  const success = store.recordOutcome({
    outcomeRef: "RUN-1",
    outcomeType: "success",
    agentId: "executor",
    refs: [{ scope: record.scope, key: record.key, version: record.version }],
  });
  assert.equal(success.affected[0]?.confidenceBefore, 0.5);
  assert.equal(success.affected[0]?.confidenceAfter, 0.6);
  assert.equal(store.recall("listing/1", "assessment")?.outcomeCount, 1);

  const failure = store.recordOutcome({
    outcomeRef: "RUN-2",
    outcomeType: "failure",
    agentId: "executor",
    refs: [{ scope: record.scope, key: record.key, version: 1 }],
  });
  assert.ok(failure.affected[0]!.confidenceAfter < 0.6);
  assert.equal(store.recall("listing/1", "assessment")?.outcomeCount, 2);
  store.close();
});

test("confidence stays inside 0..1 however hard it is pushed", () => {
  const store = freshStore();
  const record = write(store, { verdict: "pursue" }, 0.99);
  const ref = { scope: record.scope, key: record.key, version: record.version };
  for (let i = 0; i < 20; i += 1) {
    store.recordOutcome({ outcomeRef: `S-${i}`, outcomeType: "success", agentId: "e", refs: [ref] });
  }
  assert.ok(store.recall("listing/1", "assessment")!.confidence <= 1);
  for (let i = 0; i < 40; i += 1) {
    store.recordOutcome({
      outcomeRef: `F-${i}`,
      outcomeType: "critical_failure",
      agentId: "e",
      refs: [ref],
    });
  }
  assert.ok(store.recall("listing/1", "assessment")!.confidence >= 0);
  store.close();
});

test("outcome on a value that no longer exists is a no-op, not a crash", () => {
  const store = freshStore();
  const report = store.recordOutcome({
    outcomeRef: "RUN-1",
    outcomeType: "success",
    agentId: "executor",
    refs: [{ scope: "listing/404", key: "assessment", version: 1 }],
  });
  assert.deepEqual(report.affected, []);
  store.close();
});

test("stats count current versions, agents and outcomes", () => {
  const store = freshStore();
  write(store, { verdict: "maybe" });
  write(store, { verdict: "pursue" });
  store.remember({
    scope: "source/board",
    key: "rate-limit",
    value: { rpm: 40 },
    agentId: "executor",
    sessionId: "s2",
    confidence: 0.6,
  });

  const stats = store.stats();
  assert.equal(stats.records, 3);
  assert.equal(stats.currentRecords, 2);
  assert.equal(stats.scopes, 2);
  assert.deepEqual(stats.agents, { scout: 1, executor: 1 });
  store.close();
});
