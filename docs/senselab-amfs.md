# Running this project on SenseLab AMFS

[AMFS](https://docs.sense-lab.ai/amfs/introduction) (Agent Memory File System)
is SenseLab's memory layer for agents: versioned entries, provenance, confidence
that moves with outcomes, and a Git-shaped model on top (branches, commits,
rollback). This repo was built with that model in mind, so the two fit together
without adapters full of glue.

There are two ways they meet:

1. **`SqliteAmfsAdapter`** (`src/amfs/sqlite-adapter.ts`) - a durable adapter for
   SenseLab's own TypeScript SDK. `AgentMemory` keeps doing the thinking; the
   entries land in a SQLite file instead of a `Map` that dies with the process.
2. **`demo/amfs-bridge.ts`** - the handoff walkthrough re-told with
   `@senselab-ai/amfs` in the driving seat, so the SDK's own API is what you see.

```bash
npm i @senselab-ai/amfs      # optional dependency, BSL-1.1
npm run demo:amfs            # local + durable, no account needed
AMFS_API_KEY=... npm run demo:amfs   # same script against a hosted endpoint
```

Everything below was measured against **`@senselab-ai/amfs` 0.3.2** (npm, May
2026) on Node 25.9. The Python distribution (`amfs` 0.5.7) is a different, larger
codebase and may not behave identically.

## What the TypeScript SDK ships

`AgentMemory` plus two adapters:

| Adapter | Persistence | Needs |
| --- | --- | --- |
| `InMemoryAdapter` | none - a `Map` in the process | nothing |
| `HttpAdapter` | remote | endpoint + API key |

The adapter contract itself is small - `read`, `write`, `list`, `watch`,
`commitOutcome`, and optional `listCommits` / `getCommit` - which is what makes a
third option cheap to write. The in-memory adapter's own source says a real
filesystem adapter "would require Node.js `fs` and `chokidar`"; SQLite needs
neither, since `node:sqlite` is in the runtime from Node 22.5 on.

## What `SqliteAmfsAdapter` adds

* **It survives the process.** `test/amfs-adapter.test.ts` writes with one
  adapter instance, closes it, opens another on the same file, and reads the
  entry back with its provenance intact.
* **It behaves identically otherwise.** The same scripted session runs against
  `InMemoryAdapter` and against SQLite, and the two result objects are compared
  with `assert.deepEqual` - versions, values, history, listing, outcome effect.
* **It fills in `contentHash` and `integrityChain`.** Through `InMemoryAdapter`
  both fields come back `null`: the TS SDK declares them but never computes them.
  The adapter hashes the entry body and chains each version to the hash of the
  one before it, so a history can be checked rather than trusted.
* **It answers `commitLog()`.** `listCommits`/`getCommit` are optional in the
  contract and absent from the in-memory adapter, so `memory.commitLog()` returns
  an empty array there. Here every write records a commit with a parent, giving
  the SDK's Git-shaped API something to walk.

## Findings worth knowing before you build on the TS SDK

These are observations from running it, not complaints - each one is reproducible
with a few lines.

**1. A success lowers confidence.** `OUTCOME_MULTIPLIERS` in 0.3.2 is
`{success: 0.97, minor_failure: 1.08, failure: 1.1, critical_failure: 1.15}` and
`commitOutcome` multiplies confidence by it. Measured through the SDK: an entry
at `0.88` came back `0.8536` after `OutcomeType.SUCCESS`. Read as "confidence",
that is backwards; read as "how much attention this entry still needs", it is
consistent. Worth pinning down before anyone tunes a policy on the number.

This repo's own store deliberately does the opposite - `success` moves confidence
toward 1, failure scales it down (`OUTCOME_EFFECT` in `src/models.ts`) - while
the AMFS adapter reproduces SenseLab's table exactly, so behaviour through the
SDK stays true to the SDK.

**2. Causal keys are `entityPath/key`, split on the last slash.** Passing
`"listing/123:assessment"` to `commitOutcome` silently updates nothing (returns
`[]`); `"listing/123/assessment"` works. It also means a key containing a slash
cannot be addressed unambiguously.

**3. `commitOutcome()` without explicit keys uses everything the session read.**
The `ReadTracker` records every `read`, so an outcome sweeps in incidental reads
too. In `demo/amfs-bridge.ts` the executor reads both the handoff packet and the
assessment, and the outcome rewrites both entries. Call `clearReadLog()` between
sub-tasks, or pass the causal keys explicitly.

**4. Outcomes append versions.** Confidence changes are new versions, so
`history()` mixes "the value changed" with "an outcome landed". This repo's own
store splits the two: values are immutable versions, confidence moves on the
current version and the before/after pair goes to an `outcomes` table.

**5. `write()` decides the version number, not the caller.** Both adapters
overwrite whatever version the SDK passes with `current + 1`, which is what keeps
two writers on one file from colliding.

## Hosted AMFS

`demo/amfs-bridge.ts` switches to the SDK's `HttpAdapter` when `AMFS_API_KEY` is
set - the agent code above it does not change, only which adapter is constructed.
That path is written but **not verified here**: it needs a SenseLab account, and
this repo was built without one. The local path (SDK + SQLite adapter) is what
the tests and the transcript cover.
