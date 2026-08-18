# Demo transcript

Captured by running `npm run demo` and `npm run demo:amfs` on a clean checkout
(Node 25.9.0, macOS). Nothing here is retyped by hand.

## Two agents, two processes, one memory file

```text
=== scout session ===
scout-agent connected  db=demo-memory.db
tools: remember, recall, history, handoff, resume, record_outcome, memory_stats

--- 1. write what the crawl found ---------------------------------
  . listing/482 v1  pursue score 0.9  confidence 80%  Scrape 40 supplier catalogues into one product feed
  . listing/517 v1  maybe  score 0.35  confidence 55%  Fix broken pagination in an existing crawler
  . listing/553 v1  pursue score 0.9  confidence 80%  Daily price monitor with alerting

--- 2. write an operational fact about the source itself ----------
  . source/boards-example rate-limit v1  confidence 60%

--- 3. correct an earlier assessment - append, never overwrite ----
  . listing/517 assessment now v2, supersedes v1

--- 4. what is worth acting on ------------------------------------
  . 2 listing(s) tagged pursue with confidence >= 70%

--- 5. hand over --------------------------------------------------
  . handoff h_1f4089bf created, 4 record versions pinned

--- 6. a late re-crawl, after the packet was already written ------
  . listing/553 assessment now v2 - the packet still points at v1, which is what the executor will be warned about

scout done - the executor can now start from the packet alone.

=== executor session (separate process, no shared context) ===
executor-agent connected  db=demo-memory.db

--- 1. pick up whatever is waiting --------------------------------
  . packet h_1f4089bf from scout-agent: Two listings worth an application, one source caveat
  . summary: Crawled 3 listings on boards-example. 482 and 553 look worth pursuing; 517 was re-checked and dropped. The board starts throwing 429 at roughly 40 requests/minute - that number is a guess from one run, not a measurement.
  . next: Draft an application for listing/482 (supplier catalogue scrape, $900)
  . next: Draft an application for listing/553 (price monitor, $600)
  . next: Re-measure the 429 threshold before the next crawl
  . open: Is the 60s backoff enough, or does the board keep a longer penalty window?
  . 4 pinned record versions arrived with the packet
  . stale: listing/553/assessment was pinned at v1, now at v2

--- 2. read the history behind a changed record -------------------
  . v1 by scout-agent  confidence 55%  verdict maybe
  . v2 by scout-agent  confidence 85%  verdict skip

--- 3. re-read anything the warning touched -----------------------
  . listing/553 v2 now says "maybe" (budget edited down to $400 and 17 more applicants arrived)
  . dropping listing/553 - acting on the pinned v1 would be wrong

--- 4. do the work and write the result back ----------------------
  . listing/482: outreach drafted from assessment v1

--- 5. report what actually happened ------------------------------
  . success on listing/482/assessment: confidence 80% -> 84%
  . failure on source/boards-example/rate-limit: confidence 60% -> 39%

--- 6. correct the shared fact, then hand back --------------------
  . source/boards-example rate-limit now v2 (measured, 90%)
  . handoff h_88071bd7 back to scout-agent, 5 records pinned

--- 7. state of the shared memory ---------------------------------
{
  "records": 8,
  "currentRecords": 5,
  "scopes": 4,
  "agents": {
    "executor-agent": 2,
    "scout-agent": 3
  },
  "avgConfidence": 0.858,
  "handoffs": {
    "open": 1,
    "claimed": 0,
    "closed": 1
  },
  "outcomes": 2
}
  . integrity: 8/8 versions verified, 0 corrupted, 0 chain breaks

database left at demo-memory.db
```

## The same idea driven by the SenseLab AMFS SDK

`npm run demo:amfs` - `AgentMemory` from `@senselab-ai/amfs` doing the thinking,
`SqliteAmfsAdapter` from this repo doing the remembering. This was the first run
against an empty `amfs-memory.db`.

```text
AMFS SDK -> SqliteAmfsAdapter (amfs-memory.db)
entries carried over from earlier runs: 0

--- 1. the scout writes through the SDK ---------------------------
  . v1 confidence 80% hash 00c84053bf
  . v2 confidence 88% hash ed8fc3b153 chained to 00c84053bf

--- 2. the handoff packet is just another memory entry ------------
  . handoff/h-001 packet written

--- 3. a second agent, a new process's worth of ignorance ---------
  . packet found: true; pinned assessment v2

--- 4. outcome feedback through the SDK ---------------------------
  . commitOutcome(SUCCESS) rewrote 2 entr(ies)
  . confidence 0.8800 -> 0.8536 (SDK multiplier for success is 0.97 - see docs/senselab-amfs.md)

--- 5. what durability buys you -----------------------------------
  . history: v1, v2, v3
  . commitLog: 5 commits (the in-memory adapter returns 0)

handoff (1)
  h-001 (1)
listing (1)
  482 (1)
Run this script twice: the second run opens the same file and the version
numbers keep climbing where the first run left off. Delete amfs-memory.db to reset.
```
