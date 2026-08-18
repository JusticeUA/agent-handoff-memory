/**
 * Scout agent - session 1.
 *
 * Crawls a (fixture) job board, writes what it learned into shared memory,
 * corrects one of its own assessments, and hands the work over.
 * It never talks to the executor; the packet is the only channel.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { bullet, connectAgent, DB_LABEL, heading, pct, say } from "./agent.js";

interface Listing {
  id: string;
  title: string;
  budget_usd: number;
  stack: string[];
  posted_hours_ago: number;
  applicants: number;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const listings = JSON.parse(
  readFileSync(path.resolve(here, "../../demo/fixtures/listings.json"), "utf8"),
) as Listing[];

/** Cheap heuristic standing in for whatever the real agent would reason about. */
function assess(listing: Listing): { verdict: string; score: number; confidence: number } {
  const crowded = listing.applicants > 25;
  const rich = listing.budget_usd >= 500;
  const score = Number(
    ((rich ? 0.5 : 0.25) + (crowded ? 0.1 : 0.3) + (listing.posted_hours_ago < 6 ? 0.1 : 0)).toFixed(2),
  );
  const verdict = score >= 0.7 ? "pursue" : score >= 0.3 ? "maybe" : "skip";
  return { verdict, score, confidence: crowded ? 0.55 : 0.8 };
}

async function main(): Promise<void> {
  const scout = await connectAgent("scout-agent", "scout-run-1");
  say(`scout-agent connected  db=${DB_LABEL}`);
  say(`tools: ${(await scout.tools()).join(", ")}`);

  heading("1. write what the crawl found");
  for (const listing of listings) {
    const { verdict, score, confidence } = assess(listing);
    const stored = await scout.call<{ stored: { version: number } }>("remember", {
      scope: `listing/${listing.id}`,
      key: "assessment",
      value: {
        title: listing.title,
        budget_usd: listing.budget_usd,
        stack: listing.stack,
        applicants: listing.applicants,
        verdict,
        score,
      },
      tags: ["crawl", verdict, ...listing.stack],
      confidence,
    });
    bullet(
      `listing/${listing.id} v${stored.stored.version}  ${verdict.padEnd(6)} ` +
        `score ${score}  confidence ${pct(confidence)}  ${listing.title}`,
    );
  }

  heading("2. write an operational fact about the source itself");
  const limit = await scout.call<{ stored: { version: number } }>("remember", {
    scope: "source/boards-example",
    key: "rate-limit",
    value: {
      observed: "HTTP 429 after roughly 40 requests per minute",
      backoff_seconds: 60,
      seen_at_page: 7,
    },
    tags: ["crawl", "operational"],
    confidence: 0.6,
  });
  bullet(`source/boards-example rate-limit v${limit.stored.version}  confidence 60%`);

  heading("3. correct an earlier assessment - append, never overwrite");
  const revised = await scout.call<{ stored: { version: number }; supersedes: number | null }>(
    "remember",
    {
      scope: "listing/517",
      key: "assessment",
      value: {
        title: "Fix broken pagination in an existing crawler",
        budget_usd: 150,
        stack: ["node", "cheerio"],
        applicants: 41,
        verdict: "skip",
        score: 0.25,
        reason: "client re-posted the same job twice this month",
      },
      tags: ["crawl", "skip", "re-checked"],
      confidence: 0.85,
    },
  );
  bullet(`listing/517 assessment now v${revised.stored.version}, supersedes v${revised.supersedes}`);

  heading("4. what is worth acting on");
  const shortlist = await scout.call<{ count: number; records: Array<Record<string, never>> }>(
    "recall",
    { scope: "listing", tag: "pursue", min_confidence: 0.7 },
  );
  bullet(`${shortlist.count} listing(s) tagged pursue with confidence >= 70%`);

  heading("5. hand over");
  const handoff = await scout.call<{ handoff_id: string; pinned_records: number }>("handoff", {
    title: "Two listings worth an application, one source caveat",
    summary:
      "Crawled 3 listings on boards-example. 482 and 553 look worth pursuing; " +
      "517 was re-checked and dropped. The board starts throwing 429 at roughly " +
      "40 requests/minute - that number is a guess from one run, not a measurement.",
    next_steps: [
      "Draft an application for listing/482 (supplier catalogue scrape, $900)",
      "Draft an application for listing/553 (price monitor, $600)",
      "Re-measure the 429 threshold before the next crawl",
    ],
    open_questions: [
      "Is the 60s backoff enough, or does the board keep a longer penalty window?",
    ],
  });
  bullet(`handoff ${handoff.handoff_id} created, ${handoff.pinned_records} record versions pinned`);

  heading("6. a late re-crawl, after the packet was already written");
  const late = await scout.call<{ stored: { version: number } }>("remember", {
    scope: "listing/553",
    key: "assessment",
    value: {
      title: "Daily price monitor with alerting",
      budget_usd: 400,
      stack: ["node", "sqlite", "cron"],
      applicants: 19,
      verdict: "maybe",
      score: 0.55,
      reason: "budget edited down to $400 and 17 more applicants arrived",
    },
    tags: ["crawl", "maybe", "re-checked"],
    confidence: 0.8,
  });
  bullet(
    `listing/553 assessment now v${late.stored.version} - the packet still points at v1, ` +
      `which is what the executor will be warned about`,
  );
  say();
  say("scout done - the executor can now start from the packet alone.");

  await scout.close();
}

main().catch((err: unknown) => {
  process.stderr.write(`scout failed: ${String(err)}\n`);
  process.exit(1);
});
