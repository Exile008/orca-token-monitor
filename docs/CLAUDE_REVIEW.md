# Token-Monitor — Principal Systems & Product Review

**Reviewed**: `docs/PROPOSAL.md` v1.0
**Against**: Orca 1.4.298 (Host API 1.10, UI catalog 4), the eight SDK typing files, Orca's shipped runtime code, and the real telemetry files on this machine
**Date**: 2026-12-08
**Verdict**: **Approve the direction, reject the spec as written.** The architecture is sound in outline. Sixteen P0 items must change before `PRODUCT_SPEC.md` is final; several of them are places where the proposal is wrong about how Orca behaves, and four make the plugin lighter than the proposal dared.

---

## 0. How this was verified

Everything marked **[V]** was checked on this machine, not inferred. Items marked **[?]** I could not check and the spec must settle with a test.

| # | Fact | Evidence |
| :-- | :-- | :-- |
| V1 | An event listed in a worker's `contributes.events` **cold-starts the worker** on every delivery | Orca main: `(await ensureWorker(plugin)).deliverEvent(event, payload)` |
| V2 | A worker with `statusBarItems` or `hooks` is `keepWarm`; all other workers are reaped after **5 min** with no host traffic and no in-flight request | `keepWarm` set from `main && (hooks.length || statusBarItems.length)`; `idleReapMs ?? 3e5`; reap needs `inFlightCount() === 0` |
| V3 | At most **5** plugin workers are active at once | `maxActive ?? 5` |
| V4 | The worker is `child_process.fork` of Orca's Electron helper with `ELECTRON_RUN_AS_NODE=1`: **Node v24.23.0**, Electron 45.6.1 | Ran `Orca Helper (Plugin)` directly |
| V5 | A bare worker process costs **63.4 MB RSS** and **~70 ms** to start | Same binary, `process.memoryUsage()`, `time` × 3 |
| V6 | `node:sqlite` (`DatabaseSync`) loads in the worker runtime | `require('node:sqlite')` in that binary |
| V7 | An uncaught exception or unhandled rejection in the worker calls `process.exit(1)` | `plugin-host-entry.js` |
| V8 | Worker env is an allowlist: `HOME` and `ORCA_USER_DATA_PATH` are passed; `CLAUDE_CONFIG_DIR` and `CODEX_HOME` are not | Env allowlist in Orca main |
| V9 | A components panel **closes when hidden** and its page is "a hidden module runner"; it posts serialized trees over a `ui.render` lane capped at **200 messages / 10 s, 640 KiB** | `plugin-panel-when-hidden.js`, `plugin-declarative-limits.js`, guest preload lanes |
| V10 | `panels.post`: 256 KiB, 200 / 10 s **per plugin across all its panels**; a request result may be 1 MiB | `plugin-panel-bridge-protocol.js` |
| V11 | Table `hideBelow: 'sm'` hides a column below **360 px** | `orca-components-data.d.ts` |
| V12 | Largest Claude transcript here: **97 MB**, 5,411 lines, longest line **1.33 MB**, **89 % of bytes sit in lines longer than 64 KiB** | Scan of `~/.claude/projects` |
| V13 | Usage-bearing Claude lines reach **214 KB**; 9 of 15,088 exceed 64 KiB | 40 most recent transcripts |
| V14 | **68 % of Claude `message.id`s appear on 2–5 lines** with identical usage. Summing naively gives 1,546,870 output tokens; the true figure is 618,644 (**2.5× over**) | Same 97 MB file |
| V15 | The bare needle `"usage"` matches non-assistant lines (13 of 15,101 hits) | Same 40 files |
| V16 | Claude Code 2.1.316 writes a ~1.5 KB `{"type":"api-request", …, "timestamp"}` line before 82 % of assistant messages | 25 most recent transcripts |
| V17 | Line timestamps are not monotonic in file order; an `attachment` line stamped 1 ms later can precede the assistant line | Same |
| V18 | Subagent transcripts are separate files (`<session>/subagents/agent-*.jsonl`, `isSidechain: true`); the parent file holds none of their usage lines | 91 subagent files |
| V19 | The Claude project slug replaces each non-ASCII character with `-`, so different folders collide: `-Volumes-work------` is every 5-character CJK folder under `/Volumes/work` | Directory listing |
| V20 | `orca-claude-usage.json` is 1.04 MB, schema version 7, carries a `usageIntegrity` field, and was **6 hours stale** while agents were running | File mtime 14:53 vs inspection at 21:09 |
| V21 | Naive `JSON.parse(readFileSync(orca-claude-usage.json))` costs **4.5 ms, +2.6 MB heap, +5.3 MB RSS** | Measured in the worker binary |
| V22 | Codex `token_count`: `input_tokens` **includes** `cached_input_tokens`; `last_usage_includes_reasoning: true`; the event also carries `model_context_window` and `rate_limits` | `~/.codex/sessions` |
| V23 | Antigravity `created_at` has **1-second resolution**; `transcript.jsonl` and `transcript_full.jsonl` report identical token totals; one session directory has `-wal`/`-shm` files beside `conversation_summaries.db`, the other does not | `agy-sessions/*` |
| V24 | Scanning the 97 MB file in the worker binary (warm page cache): needle-first **37 ms (2.6 GB/s)**; line-split with a 64 KiB buffer and carry-concat **98 ms**, with RSS rising from 63 MB to 166 MB | Benchmark below |

Benchmark for V24, same file, same binary, 1,297 usage lines found by every variant:

| Strategy | Buffer | Time | Throughput |
| :-- | :-- | --: | --: |
| Split into lines, test each line, concat carry (the proposal) | 64 KiB | 98 ms | 1.0 GB/s |
| Same | 1 MiB | 40 ms | 2.5 GB/s |
| Needle-first: one `indexOf` per chunk, resolve line bounds only on a hit | 64 KiB | 37 ms | 2.6 GB/s |
| Needle-first | 256 KiB | 38 ms | 2.6 GB/s |

Not verified, and called out where it matters: **[?1]** whether `agents.list` reports an Antigravity pane's `sessionId` as the conversation id; **[?2]** whether `workspace.readContext().workspaceId` is the `<repoId>::<path>` string Orca's usage files use, and which id `agents.list` / `agent.listSessions` expect (`workspaceId` vs `workspaceListId`); **[?3]** how fresh `agent.listSessions().totalTokens` is while a session runs; **[?4]** whether Codex subagents write separate rollout files; **[?5]** rate limits on `statusBar.update`.

---

## 1. Executive Verdict & Bold Improvements

### 1.1 Where the proposal is strong

- **Trusted worker + components panel** is the right pair. No build step, no npm dependencies, typed bridge.
- **Tailing by byte offset with a raw-byte pre-filter** is the right core. V24 shows it runs above 1 GB/s on real data.
- **Codex delta from `total_token_usage`** is correct and robust to duplicate events.
- **Antigravity via `transcript.jsonl`** is correct; the smaller file carries the same token fields (V23).
- **Refusing to divide a burst by the poll interval** is the right instinct. Section 2.3 takes it further.
- **Dirty-check before posting** and a bounded store are right.

### 1.2 Where it is wrong about Orca

1. **"0.0 % idle CPU, worker wakes from Host events."** Declaring `agent.status.changed` in the worker's `contributes.events` makes Orca start the worker for every status change of every agent (V1). On a machine with agents running, the worker never sees five quiet minutes and never gets reaped (V2). The proposal's event wiring turns an on-demand worker into a resident one, with the panel closed.
2. **"~18 MB idle Node worker."** It is 63 MB before the plugin loads a line of its own code (V5).
3. **"Zero iframe / Chromium sub-document."** A components panel runs the entry as a hidden page that posts trees to the host (V9). It is lighter than an HTML panel, and it is the right choice, but it is not free and it has a render rate limit.
4. **"Sub-millisecond session and workspace switching."** A switch crosses host → worker → host → panel page → host render. The worker's share can be under 0.2 ms; the whole path cannot be under 1 ms. And a components panel is destroyed on every sidebar hide, so reopening is a full mount.
5. **`telemetry.subscribe` / `telemetry.unsubscribe` and `ctx.visible`.** The panel closes when hidden, so `visible` almost never reads `false` for long, and an unsubscribe request sent from an aborting panel is not guaranteed to arrive. A worker restart silently loses the subscriber list.
6. **`hideBelow="sm"` for a 280 px sidebar.** `sm` is 360 px. Those columns are hidden at every width in the 260–340 px range (V11).
7. **64 KiB buffer and line splitting.** Most transcript bytes are in lines far larger than the buffer (V12). The line-carry approach is the slowest variant measured and the one that inflated RSS (V24).

### 1.3 Where it is too conservative

- **Tailer target of 200 MB/s.** Real throughput is five to thirteen times that. Set the target at 1 GB/s warm.
- **Seeding from `orca-claude-usage.json` to avoid a cold scan.** A full scan of the largest file on this machine costs 37 ms. The seed file is stale (V20) and private. The scan is cheaper and exact.
- **A `Float64Array` ring for "zero allocation."** At one usage event per second, allocation is irrelevant. The costs that matter are process RSS, IPC serialization and tree validation.
- **A status bar pill held behind an open question.** It should be decided now: out of v1 (Q2).

### 1.4 Bold improvements

**B1. The worker exists only while the panel is open.** Remove `contributes.events` and `statusBarItems` from the manifest. The panel subscribes to `workspace.changed` and `agent.status.changed` with `orca.on` and forwards them. With the panel closed the plugin costs zero processes, zero timers, zero file descriptors.

**B2. One long-lived request is the lease, the keep-alive and the recovery path.** The panel opens `plugin.request('attach', { ws, session }, { timeoutMs: 120000 })`. The worker holds it and resolves at 100 s; the panel reissues at once. Three things follow from Orca's own rules:

- `PanelRequestContext.signal` aborts when the panel closes, so the worker learns of a close without an unsubscribe call.
- A pending request counts as in-flight, so the idle reaper leaves the worker alone exactly while a panel is open, and reaps it five minutes after the last one closes.
- If the worker dies, the request rejects with `unavailable`; the panel reissues, which starts a new worker.

No subscriber registry, no heartbeat timer in the panel, no orphaned state.

**B3. Needle-first scanning, complete lines only.** Search the raw chunk for a structural needle and touch line boundaries only on a hit. Decode nothing except a complete matched line. This removes the UTF-8 split problem by construction (§2.1) and is the fastest variant measured.

**B4. Rate from event time, not arrival time.** Every usage event carries its own timestamps. Compute rates from those and from Claude's `api-request` start marker (V16). The math becomes replayable from a file, immune to poll jitter, and a cold attach cannot produce a spike because history never lands in the live window (§2.3).

**B5. Exact totals without waiting.** On first view of a session: attach at EOF so the live rate works at once, then backfill `[checkpoint, attachOffset)` in 8 MiB slices between `setImmediate` yields. Totals show a `≈` mark until the backfill meets the attach point. The largest file here finishes in under 100 ms of CPU.

**B6. First paint before the worker answers.** Keep the last snapshot per workspace in a `persist: 'workspace'` atom. Persisted atoms load before the first render, so a reopened panel draws real numbers with a "stale" mark while the worker starts.

**B7. Replace "In+Cache tok/s" with context occupancy.** Input and cache tokens are re-read on each request; a rate for them means nothing. The last request's `input + cache_read + cache_write` is the current context size, and Codex reports `model_context_window` (V22), so this becomes a real progress bar. Codex also reports `rate_limits.primary.used_percent`, which is worth one line.

---

## 2. Hard Technical Audit

### 2.1 File I/O

**UTF-8 across chunk boundaries.** The proposal reads 64 KiB chunks and filters lines. If any code path calls `toString()` on a chunk, or on a line reassembled from string pieces, a multibyte character cut at the boundary becomes U+FFFD and the line may fail `JSON.parse` or parse to different text. The fix is a rule, not a decoder:

1. Search and split on raw bytes only. `0x0A` never occurs inside a UTF-8 multibyte sequence, and the needle is ASCII.
2. Decode a line only when both of its `\n` boundaries are known, from one contiguous `Buffer`.
3. The committed offset always sits one byte past a `\n`. Bytes after the last newline are left unread and picked up next tick.

With those three rules there is no partial character to handle and `StringDecoder` is not needed. The spec should ban `toString` on anything but a complete line and test it with a fixture that puts a 4-byte character across every chunk boundary.

**Lines larger than the buffer.** V12 and V13 make this the common case, not an edge case. Requirements:

- Needle search carries the last `needle.length − 1` bytes into the next chunk so a needle split across chunks is found.
- On a hit, find the line start and end with bounded `pread` calls and read that one line into a right-sized buffer. Cap a parsed line at 4 MiB; above that, count it as `skippedOversize` and surface a degraded mark.
- Never accumulate a carry by concatenation. That is the 98 ms / 166 MB variant.
- A trailing line with no newline yet: do not consume it. Remember how far it has been searched so a slow writer does not cause quadratic rescans.

**The needle.** Use `"usage":{"input_tokens":` for Claude, not `"usage"`. Inside a JSON string every quote is escaped, so a needle containing unescaped quotes can only match structural JSON; transcript text that discusses usage cannot trigger it. After parsing, still require `type === 'assistant'` and `message.usage`; the Agent tool's `toolUseResult.usage` sits in a `user` line and is a second copy of the subagent's total (V15, V18). Codex needle: `"type":"token_count"`. Antigravity: `"type":"PLANNER_RESPONSE"`. Claude request start: `{"type":"api-request"` anchored at line start.

**File descriptors.** Keep one read-only fd per live-tailed file, at most 16, least-recently-grown evicted. Per tick: `fstatSync(fd)`; if `size === lastSize`, stop. Synchronous calls are the right choice for these reads: a few microseconds each, no thread-pool hop, no promise. Close fds when the lease ends, when a session has not grown for 60 s, and in `deactivate()`.

**Rotation, truncation, replacement.** `size < committedOffset` means truncation: reset and rescan. Every 10 s, and whenever a working agent's file has not grown for 5 s, compare `statSync(path).ino` with the fd's inode; if different, reopen. Store a 64-byte head digest in the checkpoint, as Orca's own scanner does (`headDigest`, `boundaryDigest` in its sources file), and discard the checkpoint if it differs.

**Cold open of a large existing transcript.** Three options were asked about:

| Option | Verdict |
| :-- | :-- |
| Tail only | Rate is right, totals are wrong until something is written. Not acceptable alone. |
| Seed from `orca-*-usage.json` | Stale by hours (V20), private schema with an integrity field, no subagent split in the session rows, nothing for Antigravity. Reject for the focused workspace. |
| Stream-scan | 37–98 ms for 97 MB warm (V24). Exact. **Use this, time-sliced, with a checkpoint.** |

Final design: attach at EOF first, then backfill in slices as in B5. Persist a checkpoint per file `{ path, ino, headDigest, offset, totals by bucket, last 8 message ids, lastEventTs }`, about 300 bytes, to `orca.storage`, debounced to once per 30 s while changing and once on `deactivate()`. A later cold start reads only `[offset, size)`. `deactivate()` has a 2-second budget and is skipped on `SIGKILL`, hence the debounced write.

`orca-*-usage.json` is acceptable in one place only: optional bucket breakdowns for old sessions in the collapsed sessions table, read once per mtime change, marked stale when its `lastTimestamp` is older than the transcript's mtime. I recommend leaving it out of v1; `agent.listSessions().totalTokens` already fills that column.

**Session file resolution.** Do not derive the Claude slug from the workspace path. Slugs collide for non-ASCII paths (V19), and a session started in a subdirectory lands under a different slug. Resolve by session id: try the derived slug as a fast path, then probe `projects/*/<sessionId>.jsonl` (45 directories here, well under a millisecond), cache hits, and check the first line's `cwd` when attributing a file found by scan. Subagents: stat `<sessionId>/subagents/` each tick and `readdir` only when its mtime changes.

**Roots.** Take Orca's data directory from `process.env.ORCA_USER_DATA_PATH`, not a hard-coded `~/Library/…` path. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` do not reach the worker (V8); a user who set them needs a plugin setting or the plugin finds nothing. State this in the README.

### 2.2 Orca runtime constraints

**Worker cold start and state recovery.** A reaped or crashed worker loses the in-memory LRU. Recovery order: persisted checkpoints (offsets and totals), then catch-up reads, then rate state rebuilt from the last 256 KiB of each live file using event timestamps. The panel must treat `unavailable` on the lease as "reissue with backoff" (250 ms, 1 s, 4 s), since Orca marks a plugin `errored` after repeated failures.

**Crash safety.** One throw kills the process (V7). Every timer callback, request handler and parse must sit inside `try/catch`. A malformed line increments a counter; it never propagates. Request handlers must return fast: hold the lease, but never `await` file I/O inside a handler that other requests queue behind.

**`orca-claude-usage.json` parse spike.** Measured at 4.5 ms and about 5 MB transient (V21). It is not the hazard the proposal feared; staleness and schema privacy are. If the file is used at all: read on mtime change only, extract the compact map, drop the parsed object in the same function, and tolerate any `schemaVersion` other than 7 by ignoring the file.

**`orca.panels.post` limits.** 200 per 10 s is per plugin across panels, 256 KiB each, fire and forget (V10). Spec: a token bucket of 20 posts per 10 s in the worker, a single latest-wins slot (never a queue), and a monotonic integer `rev` instead of a content hash. A snapshot is 1–3 KB. Posting to a named panel (`{ panel: id }` from the lease context) avoids waking other panels.

**`ui.render` limits.** Every atom change re-serializes the tree; the lane allows 200 per 10 s (V9). Rules: one `set` per incoming snapshot, never a render timer in the panel, use `RelativeTime` for anything that ticks, keep the tree under about 200 nodes, and keep closed `Collapsible`s closed by default since their content is not drawn.

**Panel mount and unmount.** Toggling the right sidebar or picking another sidebar tab closes the panel: `ctx.signal` aborts, all non-persisted atoms reset. Consequences for the spec:

- Session selection lives in `atom('sel', 'all', { persist: 'workspace' })`.
- The last snapshot lives in a second `persist: 'workspace'` atom, written at most on working→idle transitions and every 15 s, since persisting rides the render lane.
- The worker frees fds and timers when the lease signal aborts, and keeps its store for the five-minute reap window so a quick reopen is warm.

**Remote workspaces.** `workspace.list` rows carry `hostId`. For anything but `local`, transcripts are not on this disk. Show Host-API totals only and say so in the panel.

### 2.3 Throughput math

**The quantization problem is worse than stated.** Tokens appear in a transcript only when a step finishes. During a 60-second generation the transcript says nothing; then the whole count lands. The proposal's decay `v₀·exp(−Δ/τ)` therefore shows speed falling toward zero during exactly the longest, fastest generations. No estimator fixes this from transcripts alone, so the UI must not pretend. Show the rate of completed steps, hold it while the agent is working, and show "generating" with a `RelativeTime` since the last event.

**Event model.** Each adapter emits `UsageEvent { stream, model, tStart, tEnd, buckets, coarse }`:

| Agent | `tEnd` | `tStart` | Notes |
| :-- | :-- | :-- | :-- |
| Claude | timestamp of the last line seen for that `message.id` | timestamp of the preceding `api-request` line | If no `api-request` line (older Claude Code), fall back to the previous event's `tEnd` and set `coarse` |
| Codex | `token_count` timestamp | previous `token_count` or turn start in the same file | Millisecond resolution |
| Antigravity | `created_at` | previous step's `created_at` | 1-second resolution (V23): floor `Δt` at 1 s, always `coarse` |

Do not use "timestamp of the previous line" as `tStart`. I tested it on 2,655 real Claude messages: median 94 tok/s is plausible, but the 99th percentile is 9,020 tok/s and the maximum 425,441, because an unrelated line stamped at nearly the same instant often sits just before the assistant line (V17). The "previous assistant event" baseline is wrong the other way: it folds tool run time into the denominator and reports a token-weighted 6.5 tok/s against 107 tok/s for the same data.

**Estimators.** Use ratio of sums, never a mean or EMA of per-step rates; an EMA of rates lets a 20-token step with a clamped 0.25 s denominator outvote a 2,000-token step.

- **Stream speed** (per agent, per subagent): `Σ out / Σ (tEnd − tStart)` over that stream's events with `tEnd` in the last 30 s. This is end-to-end speed including time to first token; label it `tok/s`, and explain in a tooltip.
- **Workspace throughput** (hero number): `Σ out` over all streams' events with `tEnd` in the last `W = 10 s`, divided by `W`. Wall-clock window, so two subagents generating at once add. This is the answer to "parallel subagents": per-stream speed must never be averaged into the aggregate, and aggregate throughput must never be attributed to one stream.
- **Last turn**: `Σ out / Σ (tEnd − tStart)` over the turn's events. Frozen when the agent leaves `working`. This replaces "active-work average", whose denominator (`working` seconds) includes every tool run and so understates model speed.
- **Peak**: maximum single-step rate among steps with `out ≥ 200` and `tEnd − tStart ≥ 2 s` and not `coarse`. Without those floors the peak is noise.

**Cold attach.** Arrival time is used for one thing only: liveness. All rate math uses event time. A backfilled event from an hour ago has a `tEnd` outside every live window, so it adds to totals and nothing else. Add a test: attach to a fixture holding 2 M historical tokens and assert the live rate is exactly 0 and the peak is unset until a new event arrives. The same rule covers catch-up after a workspace switch.

**Guards.** Drop from rate math, but keep in totals, any event with `tEnd < tStart`, `tEnd > now + 2 s`, or `tEnd − tStart > 600 s`. Lines are not in timestamp order (V17), so never assume monotonic time within a file.

**Output vs input and cache.** Only output has a meaningful rate. Remove `In+Cache tok/s` and `Total (In+Out) tok/s` from the UI and the snapshot. Keep the input-side buckets as totals and show context occupancy (B7).

**Claude dedup.** The same `message.id` is written once per content block (V14). Rule: keep `Map<message.id, countedUsage>` for the last 64 ids per file; on each line add `max(0, new − counted)` per bucket and extend `tEnd`. A 128-entry ring as proposed works within a file but breaks at the attach boundary, where the first tailed line may be the second line of an id already counted by the checkpoint; storing the last 8 ids in the checkpoint closes that. Resumed or forked sessions can repeat ids across files; Orca's scanner keeps per-source dedupe keys for this reason. For the workspace aggregate, keep one set of id hashes per workspace (P1).

**Canonical buckets.** The agents disagree on what "input" means, and the cache ratio is wrong for Codex unless normalized at the adapter:

| Canonical | Claude | Codex | Antigravity |
| :-- | :-- | :-- | :-- |
| `inFresh` | `input_tokens` | `input_tokens − cached_input_tokens` | `input_tokens − cache_read_tokens` **[?]** verify |
| `cacheRead` | `cache_read_input_tokens` | `cached_input_tokens` | `cache_read_tokens` |
| `cacheWrite` | `cache_creation_input_tokens` | `cache_write_input_tokens` | not reported |
| `out` | `output_tokens` | `output_tokens` | `output_tokens` |
| `think` (subset of `out`, never added to it) | `output_tokens_details.thinking_tokens` | `reasoning_output_tokens` | not reported |

Cache hit ratio is then `cacheRead / (inFresh + cacheRead + cacheWrite)` for every agent.

**Codex specifics.** Take per-bucket deltas from `total_token_usage`, not only `total_tokens`. Skip events with `info: null`. If any cumulative counter decreases, treat it as a reset: rebase and use `last_token_usage` for that event. Attribute each delta to the model from the most recent `turn_context`.

**Tier 4 honesty.** `agent.listSessions().totalTokens` is one number from Orca's history scanner, with unknown freshness **[?3]**. A delta of it over time is not a rate. For agents without an adapter, show total tokens and state; show `—` for speed.

---

## 3. Decisive Answers to Q1–Q5

### Q1 — Capabilities: read-only, four of them

Declare `workspace:read`, `agent:read`, `history:read`, `storage:own`. Do not request `workspace:write`. Its consent text reads "Open and rename your workspaces, hide projects from the sidebar or show them again, focus their terminals, open their files in Orca, and run its built-in commands", which is a large grant for one convenience button on a monitor. Drop `settings:own` too unless v1 ships a setting.

Be honest about what the list means. A trusted worker is unsandboxed Node with full file access; the capability list governs Host API calls only. So the spec should add a self-imposed policy and test it: files opened read-only, only under the Claude, Codex and Orca data roots; no `node:net`, `node:http`, `node:child_process` or `node:worker_threads` imports; no transcript text in snapshots, storage or logs. Put that policy in the README where the person approving the plugin will read it.

### Q2 — No `statusBarItems` in v1

Declaring it makes the worker `keepWarm` (V2): 63 MB resident for as long as the plugin is enabled (V5), and one of Orca's five worker slots held permanently (V3). That contradicts the first requirement. A setting cannot soften it, because `keepWarm` is read from the manifest, not from runtime state.

The same reasoning removes `contributes.events` (V1). With both gone, the lifecycle is: no process until the panel opens; alive while the lease is held; reaped five minutes after it closes.

If the pill is wanted later, ship it as a separate opt-in companion plugin so the cost is a choice the user makes.

### Q3 — Antigravity discovery: directory join first, short read-only SQLite second, never `immutable`

`node:sqlite` is available (V6), so native addons are not the issue. Locking and correctness are:

- `immutable=1` tells SQLite the file cannot change, so it ignores the WAL and takes no locks. On a live database that returns stale rows or torn pages. One session directory here has `-wal` and `-shm` files (V23). **Do not use it.**
- A normal read-only connection is safe in WAL mode. In rollback mode its shared lock can make a concurrent commit fail if the writer has no busy timeout. The window is under a millisecond, but it is another product's database.

Order of discovery:

1. **Lock-free.** `readdir` of `agy-sessions/*/brain/` gives conversation ids (one live conversation per directory here). Join with `agents.list` session ids for Antigravity panes **[?1]**. If Orca reports the conversation id, the database is never opened.
2. **Fallback.** `new DatabaseSync(path, { readOnly: true })`, `PRAGMA busy_timeout = 0`, one `SELECT conversation_id, parent_conversation_id, workspace_uris FROM conversation_summaries WHERE app_data_dir = ?`, close. Run it only when the database mtime changes, at most once per 10 s, inside `try/catch`; on `SQLITE_BUSY` keep the previous mapping.
3. `workspace_uris` is a JSON array and may list several roots, including `/private/tmp/…`. Match if any URI, after `realpath` normalization, equals the workspace path.

Tail `transcript.jsonl`, deduplicate by `step_index`, and watch for a `chunks/` rotation on long conversations **[?]**.

### Q4 — Throughput edge cases

Answered in full in §2.3. The failure modes in the proposal's math, in order of damage:

1. Decay during long generations shows the opposite of the truth.
2. EMA of per-step rates overweights tiny steps; the `[0.25 s, 30 s]` clamp manufactures peaks.
3. `Δt` from `stateStartedAt` or the previous step includes tool run time, or with the previous-line variant collapses to near zero.
4. Claude multi-line messages count 2.5× without dedup, and the dedup ring leaks at the attach boundary.
5. Averaging parallel subagent streams instead of summing them.
6. Codex cache ratio computed with the Claude formula.
7. Antigravity's one-second timestamps make any sub-second clamp meaningless.
8. `activeAvg` over `working` seconds measures the agent's wall time, not model speed.
9. Clock skew is a non-issue locally (one clock writes every timestamp) and unsolvable remotely (no local file); guard against future-dated events anyway.

Mid-turn panel open: start at EOF for rate, backfill for totals; neither `0` nor `EOF` alone.

### Q5 — Information hierarchy at 260–340 px

One memorable number, everything else quiet. A single scrolling column; no `Tabs` (they hide two thirds of a small panel behind a click) and no 2×2 bento (at 260 px each cell is about 118 px, too narrow for a number with a label and a secondary line).

| Order | Content | Component | Why |
| :-- | :-- | :-- | :-- |
| 1 | Session picker, `All sessions` default; working count | `Select` with `labelHidden`, `Badge` | Orca already shows the workspace name; do not repeat it |
| 2 | **Output tok/s**, large; `LIVE` or `LAST TURN` badge; sparkline; "generating 12s" | `Heading`, `Badge`, `Code`, `RelativeTime` | The one number. No refresh button: a live panel that needs one is admitting a bug |
| 3 | Out, Fresh in, Cache read, Cache write, Thinking (of out), Cache hit %, Context % | `KeyValue`, one `Progress` for context | Densest component that never truncates a value |
| 4 | One row per agent: badge, model (truncated), speed; share bar; breakdown inside | `Row justify="between"`, `Progress`, `Collapsible` closed by default | Closed content is not drawn, so the tree stays small. Subagents appear as `+3 subagents · 118k` and expand in place |
| 5 | Sessions in workspace, collapsed | `Collapsible` + `Table`, `maxHeight="sm"` | Three columns only: Session (`auto`), tok/s (`xs`, end), Total (`xs`, end). `Updated` as a relative cell with `hideBelow: 'sm'`, appearing only if the sidebar is widened past 360 px. `onRowAction` selects the session |

Notes:

- `Progress` requires `label`; use `labelHidden`.
- The block-glyph sparkline depends on the monospace font having U+2581–U+2588 at consistent heights. Check it with `orca plugin shot` at 260, 300 and 340 px in both themes before committing to it. 24 glyphs fit at 260 px.
- Use `Skeleton` for the first cold mount and the `≈` mark while backfill runs.
- Empty workspace: `EmptyState`, not zeros.
- Remote workspace: one `Callout` saying only totals are available.

---

## 4. Spec Amendments Checklist

### P0 — must be in `PRODUCT_SPEC.md` before implementation starts

1. **No worker `contributes.events`.** The panel subscribes with `orca.on` and forwards `workspace.changed` and `agent.status.changed` to the worker. (V1)
2. **No `contributes.statusBarItems` in v1.** Delete §2.5 or move it to a companion-plugin note. (V2, V3, V5)
3. **Lease by long-lived request.** Replace `telemetry.subscribe` / `unsubscribe` and the `ctx.visible` gate with the `attach` request of B2: 120 s timeout, worker resolves at 100 s, panel reissues; on `unavailable`, reissue with backoff. All timers and fds are released when the lease signal aborts.
4. **Panel lifecycle stated correctly.** The panel closes when hidden. Selection and last snapshot are `persist: 'workspace'` atoms; first paint comes from the persisted snapshot. Remove the "zero iframe" claim. (V9)
5. **Tailer rewritten to needle-first, complete-lines-only**, with the three byte rules of §2.1, needle carry across chunks, no carry concatenation, a 4 MiB line cap, and structural needles. Fixtures: multibyte characters across every chunk boundary; a 1.5 MB line; a 214 KB usage line; a trailing partial line.
6. **Cold open is attach-at-EOF plus time-sliced backfill plus checkpoint.** `orca-*-usage.json` is out of the focused-workspace path (and, by recommendation, out of v1). (V20, V24)
7. **Throughput defined on event time** as in §2.3: `UsageEvent` with `tStart`/`tEnd`; Claude `tStart` from `api-request`; ratio-of-sums estimators; workspace throughput as a wall-window sum across streams; no decay; peak floors; guards. Remove `In+Cache tok/s` and `Total tok/s`.
8. **Cold-attach test.** A 2 M-token historical fixture must yield live rate 0 and no peak.
9. **Claude dedup is delta-on-max per `message.id`**, 64 ids per file, last 8 ids in the checkpoint; only `type === 'assistant'` lines count; `toolUseResult.usage` is ignored; subagent files are separate streams. Test: the naive sum on the fixture must differ from the reported total. (V14, V15, V18)
10. **Canonical bucket schema** with the per-agent mapping table; `think` is a subset of `out`; one cache-ratio formula. Codex: per-bucket cumulative deltas, `info: null`, counter reset. (V22)
11. **Session files resolved by session id**, not by derived slug, with `cwd` verification. (V19)
12. **Workspace identity settled by test** before coding the resolver: which id `agents.list` and `agent.listSessions` accept, where the path comes from (`workspace.list` needs the worker; `readContext` has no path), and `hostId !== 'local'` falls back to Host-API totals. **[?2]**
13. **Antigravity**: discovery order of Q3, never `immutable=1`, one-second timestamp handling, `step_index` dedup. **[?1]** settled by test.
14. **Crash containment.** Every timer, handler and parse wrapped; malformed input counted, never thrown; no awaited file I/O inside request handlers. (V7)
15. **Capabilities** are exactly `workspace:read`, `agent:read`, `history:read`, `storage:own`, plus the self-imposed I/O policy and its import test.
16. **Budget table replaced** with the one below.

| Metric | Proposal | Corrected target |
| :-- | :-- | :-- |
| Panel closed | 0 timers, worker asleep (~18 MB) | **No worker process** five minutes after close; 0 timers, 0 fds at once |
| Worker RSS while open | not stated | ≤ 80 MB (63 MB is the runtime floor); plugin heap ≤ 4 MB |
| Idle CPU, panel open, no agent working | 0.00 % | One 10 s stat pass; under 0.01 % |
| Working tick | 1000 ms | 1000 ms; ≤ 50 µs per unchanged file; bytes read equal bytes appended |
| Tailer throughput | > 200 MB/s | ≥ 1 GB/s warm cache; ≤ 8 ms per backfill slice |
| Cold open, 100 MB transcript | not stated | Live rate at once; exact totals ≤ 250 ms warm; `≈` shown meanwhile |
| Switch latency | < 1 ms | Worker snapshot build ≤ 0.2 ms; panel repaint from cached snapshot ≤ 50 ms p95; reopen first paint from persisted atom, no worker round trip |
| Posts | "orders of magnitude below" 200 / 10 s | Hard cap 20 / 10 s, latest-wins, ≤ 4 KB each |
| Renders | not stated | ≤ 2 per second; tree ≤ 200 nodes |

### P1 — should be in the spec; may land after the first working build

17. Workspace-level `message.id` hash set to stop double counting across resumed or forked Claude sessions.
18. Tier 4 shows totals and state only; speed is `—`. Revisit once **[?3]** is measured.
19. Roots from `ORCA_USER_DATA_PATH`; document that `CLAUDE_CONFIG_DIR` / `CODEX_HOME` are not inherited; add a setting (and `settings:own`) only if a user needs it. (V8)
20. FD policy: ≤ 16 open, inode recheck, head digest, truncation reset.
21. Subagent discovery by directory mtime; Codex subagent files **[?4]**.
22. Context occupancy and Codex rate-limit line (B7).
23. Adapter drift handling: each adapter records the agent version it saw and counts unparsed usage lines; the panel shows a degraded mark instead of silently wrong numbers. The `api-request` line did not exist in older Claude Code; formats will move again.
24. UI per Q5, with `orca plugin shot` at 260 / 300 / 340 px, both themes, as an acceptance step.
25. Tests: fixture transcripts per agent and version, generated, with no real conversation text; throughput math tested by replaying fixtures with a fake clock; performance checks in a separate `bench` script with generous thresholds, not in `orca plugin test`, where machine load would make them flaky.
26. Snapshot schema versioned and compact (numeric arrays, integer `rev`), with a size test.
27. Privacy rule in the spec: titles come from the Host API only; no transcript content in snapshots, storage or logs.

---

## 5. Open verification items for the spec author

Each is one `orca plugin dev request` or a ten-line script; none blocks writing the spec, all block freezing it.

| Id | Question | Decides |
| :-- | :-- | :-- |
| ?1 | Does `agents.list` report an Antigravity pane's `sessionId` as the conversation id? | Whether SQLite is ever opened (Q3) |
| ?2 | Format of `readContext().workspaceId`; which id `agents.list` and `agent.listSessions` take | Resolver design (P0-12) |
| ?3 | Does `listSessions().totalTokens` move while a session runs? | Whether Tier 4 can show any speed (P1-18) |
| ?4 | Do Codex subagents write separate rollout files? | Codex subagent rollup |
| ?5 | Is `statusBar.update` rate limited? | Only matters for the companion plugin |
| ?6 | Antigravity `input_tokens`: inclusive of `cache_read_tokens`? | Bucket mapping row |
| ?7 | Antigravity `chunks/` rotation on long conversations | Tail continuity |
