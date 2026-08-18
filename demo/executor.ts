/**
 * Executor agent - session 2, a different process with no shared context.
 *
 * It knows nothing about the scout run. Everything it needs arrives through
 * `resume`: the packet, the exact record versions the scout pinned, and a
 * warning about any of those versions that have since moved on.
 */
import { bullet, connectAgent, DB_LABEL, heading, pct, say } from "./agent.js";

interface MemoryRecord {
  scope: string;
  key: string;
  version: number;
  value: Record<string, unknown>;
  confidence: number;
  agentId: string;
}

interface Resumed {
  found: boolean;
  packet: {
    id: string;
    fromAgent: string;
    title: string;
    summary: string;
    nextSteps: string[];
    openQuestions: string[];
  };
  records: MemoryRecord[];
  staleRefs: Array<{ scope: string; key: string; version: number; currentVersion: number }>;
}

async function main(): Promise<void> {
  const executor = await connectAgent("executor-agent", "executor-run-1");
  say(`executor-agent connected  db=${DB_LABEL}`);

  heading("1. pick up whatever is waiting");
  const resumed = await executor.call<Resumed>("resume");
  if (!resumed.found) {
    say("nothing to resume - run the scout first");
    await executor.close();
    return;
  }
  const { packet, records, staleRefs } = resumed;
  bullet(`packet ${packet.id} from ${packet.fromAgent}: ${packet.title}`);
  bullet(`summary: ${packet.summary}`);
  for (const step of packet.nextSteps) bullet(`next: ${step}`);
  for (const question of packet.openQuestions) bullet(`open: ${question}`);
  bullet(`${records.length} pinned record versions arrived with the packet`);
  for (const stale of staleRefs) {
    bullet(
      `stale: ${stale.scope}/${stale.key} was pinned at v${stale.version}, ` +
        `now at v${stale.currentVersion}`,
    );
  }

  heading("2. read the history behind a changed record");
  const history = await executor.call<{
    versions: Array<{ version: number; confidence: number; agentId: string; value: Record<string, unknown> }>;
  }>("history", { scope: "listing/517", key: "assessment" });
  for (const version of history.versions) {
    bullet(
      `v${version.version} by ${version.agentId}  confidence ${pct(version.confidence)}  ` +
        `verdict ${String(version.value.verdict)}`,
    );
  }

  heading("3. re-read anything the warning touched");
  const dropped = new Set<string>();
  for (const stale of staleRefs) {
    const current = await executor.call<{ record: MemoryRecord }>("recall", {
      scope: stale.scope,
      key: stale.key,
    });
    const verdict = String(current.record.value.verdict);
    bullet(
      `${stale.scope} v${current.record.version} now says "${verdict}" ` +
        `(${String(current.record.value.reason ?? "no reason given")})`,
    );
    if (verdict !== "pursue") {
      dropped.add(stale.scope);
      bullet(`dropping ${stale.scope} - acting on the pinned v${stale.version} would be wrong`);
    }
  }

  heading("4. do the work and write the result back");
  const pursue = records.filter(
    (record) =>
      record.key === "assessment" &&
      record.value.verdict === "pursue" &&
      !dropped.has(record.scope),
  );
  for (const record of pursue) {
    await executor.call("remember", {
      scope: record.scope,
      key: "outreach",
      value: {
        status: "draft-sent",
        angle: `matched to stack ${(record.value.stack as string[]).join("+")}`,
        based_on_version: record.version,
      },
      tags: ["outreach"],
      confidence: 0.9,
    });
    bullet(`${record.scope}: outreach drafted from assessment v${record.version}`);
  }

  heading("5. report what actually happened");
  const good = pursue[0];
  if (good) {
    const success = await executor.call<{
      affected: Array<{ scope: string; key: string; confidenceBefore: number; confidenceAfter: number }>;
    }>("record_outcome", {
      outcome_ref: "RUN-42",
      outcome: "success",
      note: "client replied within the hour",
      refs: [{ scope: good.scope, key: good.key, version: good.version }],
    });
    for (const item of success.affected) {
      bullet(
        `success on ${item.scope}/${item.key}: confidence ${pct(item.confidenceBefore)} -> ${pct(item.confidenceAfter)}`,
      );
    }
  }

  const failure = await executor.call<{
    affected: Array<{ scope: string; key: string; confidenceBefore: number; confidenceAfter: number }>;
  }>("record_outcome", {
    outcome_ref: "RUN-42",
    outcome: "failure",
    note: "hit 429 at 22 requests/minute, not 40 - the pinned figure was wrong",
    refs: [{ scope: "source/boards-example", key: "rate-limit", version: 1 }],
    handoff_id: packet.id,
  });
  for (const item of failure.affected) {
    bullet(
      `failure on ${item.scope}/${item.key}: confidence ${pct(item.confidenceBefore)} -> ${pct(item.confidenceAfter)}`,
    );
  }

  heading("6. correct the shared fact, then hand back");
  const corrected = await executor.call<{ stored: { version: number } }>("remember", {
    scope: "source/boards-example",
    key: "rate-limit",
    value: {
      observed: "HTTP 429 at 22 requests per minute, measured over 3 runs",
      backoff_seconds: 90,
      measured: true,
    },
    tags: ["crawl", "operational", "measured"],
    confidence: 0.9,
  });
  bullet(`source/boards-example rate-limit now v${corrected.stored.version} (measured, 90%)`);

  const back = await executor.call<{ handoff_id: string; pinned_records: number }>("handoff", {
    title: "One application out, one listing dropped, rate limit corrected",
    summary:
      "Draft sent for listing/482. listing/553 was dropped: the packet pinned v1, " +
      "but v2 arrived with a smaller budget and a worse verdict. The board's real " +
      "limit is 22 req/min, not 40 - the old figure is superseded and its " +
      "confidence was knocked down by the failed run.",
    next_steps: [
      "Re-crawl with 90s backoff and confirm the new limit holds",
      "Follow up on listing/482 if no reply within 48h",
      "Re-check listing/553 - the late edit dropped it out of the shortlist",
    ],
    to_agent: "scout-agent",
  });
  bullet(`handoff ${back.handoff_id} back to scout-agent, ${back.pinned_records} records pinned`);

  heading("7. state of the shared memory");
  const stats = await executor.call<{
    stats: Record<string, unknown>;
    integrity: { checked: number; valid: number; corrupted: unknown[]; chainBreaks: unknown[] };
  }>("memory_stats", { verify: true });
  say(JSON.stringify(stats.stats, null, 2));
  bullet(
    `integrity: ${stats.integrity.valid}/${stats.integrity.checked} versions verified, ` +
      `${stats.integrity.corrupted.length} corrupted, ${stats.integrity.chainBreaks.length} chain breaks`,
  );

  await executor.close();
}

main().catch((err: unknown) => {
  process.stderr.write(`executor failed: ${String(err)}\n`);
  process.exit(1);
});
