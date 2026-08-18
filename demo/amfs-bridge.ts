/**
 * The same handoff idea, driven by SenseLab's own AMFS TypeScript SDK.
 *
 * `AgentMemory` from `@senselab-ai/amfs` does the reasoning about versions,
 * provenance and outcomes; persistence comes from `SqliteAmfsAdapter` in this
 * repo, so the memory survives the process. With AMFS_API_KEY set, the same
 * script runs against a hosted AMFS endpoint through the SDK's own HttpAdapter
 * instead - the agent code does not change, only the adapter.
 *
 *   node dist/demo/amfs-bridge.js                # local, durable, no account
 *   AMFS_API_KEY=... node dist/demo/amfs-bridge.js   # hosted endpoint
 *
 * The SDK is an optional dependency: if it is missing, this script explains
 * how to install it and exits without failing the rest of the project.
 */
import path from "node:path";
import { SqliteAmfsAdapter } from "../src/amfs/sqlite-adapter.js";
import { bullet, heading, pct, say } from "./agent.js";

const DB = process.env.AMFS_DB ?? path.resolve(process.cwd(), "amfs-memory.db");
const API_KEY = process.env.AMFS_API_KEY;
const API_URL = process.env.AMFS_HTTP_URL ?? "https://amfs-login.sense-lab.ai";

type AmfsModule = typeof import("@senselab-ai/amfs");

async function loadSdk(): Promise<AmfsModule | null> {
  try {
    return (await import("@senselab-ai/amfs")) as AmfsModule;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const sdk = await loadSdk();
  if (!sdk) {
    say("@senselab-ai/amfs is not installed - run `npm i @senselab-ai/amfs` to try this bridge.");
    return;
  }

  const adapter = API_KEY
    ? new sdk.HttpAdapter({ url: API_URL, apiKey: API_KEY })
    : new SqliteAmfsAdapter(DB);
  say(
    API_KEY
      ? `AMFS SDK -> HttpAdapter (${API_URL})`
      : `AMFS SDK -> SqliteAmfsAdapter (${path.relative(process.cwd(), DB) || DB})`,
  );

  if (adapter instanceof SqliteAmfsAdapter) {
    const carried = adapter.list(undefined, { includeSuperseded: true }).length;
    say(`entries carried over from earlier runs: ${carried}`);
  }

  const scout = new sdk.AgentMemory("scout-agent", { adapter, sessionId: "amfs-scout-1" });

  heading("1. the scout writes through the SDK");
  const first = scout.write(
    "listing/482",
    "assessment",
    { verdict: "pursue", score: 0.9, budget_usd: 900 },
    { confidence: 0.8 },
  );
  bullet(`v${first.version} confidence ${pct(first.confidence)} hash ${short(first.contentHash)}`);

  const second = scout.write(
    "listing/482",
    "assessment",
    { verdict: "pursue", score: 0.95, budget_usd: 900, note: "client answered pre-sales question" },
    { confidence: 0.88 },
  );
  bullet(
    `v${second.version} confidence ${pct(second.confidence)} hash ${short(second.contentHash)} ` +
      `chained to ${short(second.integrityChain)}`,
  );

  heading("2. the handoff packet is just another memory entry");
  scout.write(
    "handoff/h-001",
    "packet",
    {
      title: "Two listings worth an application",
      nextSteps: ["Draft an application for listing/482"],
      refs: [{ entityPath: "listing/482", key: "assessment", version: second.version }],
    },
    { confidence: 1, shared: true },
  );
  bullet("handoff/h-001 packet written");

  heading("3. a second agent, a new process's worth of ignorance");
  const executor = new sdk.AgentMemory("executor-agent", { adapter, sessionId: "amfs-exec-1" });
  const packet = executor.read("handoff/h-001", "packet");
  const pinned = executor.readFrom("scout-agent", "listing/482", "assessment");
  bullet(`packet found: ${Boolean(packet)}; pinned assessment v${pinned?.version ?? "-"}`);

  heading("4. outcome feedback through the SDK");
  const before = executor.read("listing/482", "assessment");
  const updated = executor.commitOutcome("RUN-42", sdk.OutcomeType.SUCCESS);
  const after = executor.read("listing/482", "assessment");
  bullet(`commitOutcome(SUCCESS) rewrote ${updated.length} entr(ies)`);
  bullet(
    `confidence ${before?.confidence.toFixed(4)} -> ${after?.confidence.toFixed(4)} ` +
      `(SDK multiplier for success is 0.97 - see docs/senselab-amfs.md)`,
  );

  heading("5. what durability buys you");
  const history = executor.history("listing/482", "assessment");
  bullet(`history: ${history.map((entry) => `v${entry.version}`).join(", ")}`);
  bullet(`commitLog: ${executor.commitLog(10).length} commits (the in-memory adapter returns 0)`);
  say();
  say(executor.tree());
  say("Run this script twice: the second run opens the same file and the version");
  say("numbers keep climbing where the first run left off. Delete amfs-memory.db to reset.");

  if (adapter instanceof SqliteAmfsAdapter) adapter.close();
}

const short = (hash: string | null | undefined): string =>
  hash ? hash.slice(0, 10) : "none";

main().catch((err: unknown) => {
  process.stderr.write(`amfs bridge failed: ${String(err)}\n`);
  process.exit(1);
});
