# Token-Monitor: Final Product & Systems Engineering Specification (v2.0 — Frozen)

**Status**: Approved & Frozen for Implementation  
**Target Host**: Orca `>=1.4.248` (Verified on Orca `1.4.298`, Host API `1.10`, UI Catalog `4`, Worker Node `v24.23.0`)  
**Plugin ID**: `token-monitor` (`local.token-monitor` in dev/local folder mode)  
**Inputs Incorporated**: `docs/PROPOSAL.md` + All 16 P0 & 11 P1 Amendments from `docs/CLAUDE_REVIEW.md` + Empirical Verification of `?1`–`?7`

---

## 1. Verified Host & Telemetry Ground Truths (Settled `?1`–`?7`)

All seven open items from `docs/CLAUDE_REVIEW.md` §5 have been verified directly against Orca 1.4.298's runtime and local session stores:

1. **Workspace IDs & Local Detection (`?2`)**:
   - Both `agents.list({ workspaceId })` and `agent.listSessions({ workspaceId })` accept **either** `workspace.readContext().workspaceId` (`<repoId>::<path>`) **or** `workspace.list().workspaces[].id` (`identity:...` / folder ID).
   - `workspace.readContext()` does **not** return `path` or `hostId`; the worker resolves `{ id, path, name, branch, kind, hostId }` via `orca.host.call('workspace.list')` (matching either `row.id === workspaceId` or `row.id.endsWith(workspaceId)` / matching `path` & `branch`).
   - **Local vs Remote rule**: In `workspace.list()`, a local workspace has **`hostId === 'local' || hostId === null`** (`null` is used by local folder-group workspaces). Only `hostId !== null && hostId !== 'local'` (e.g., `ssh:…`, `runtime:…`) is remote.
2. **Antigravity Buckets & Transcript Continuity (`?1`, `?6`, `?7`)**:
   - **Buckets (`?6`)**: Verified on multi-turn `gemini-4-carbon-high` transcripts (e.g., `input_tokens: 2354, cache_read_tokens: 49035`): Antigravity's `input_tokens` is **already uncached (`inFresh`)**. Never subtract `cache_read_tokens` from `input_tokens`.
   - **Continuity (`?7`)**: `<agyDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl` contains all steps continuously from `step_index: 0` onward in plain UTF-8 JSONL (`logs/chunks/` is compressed internal storage and must not be read).
   - **Discovery (`?1`)**: Join `readdir` of `<ORCA_USER_DATA_PATH>/agy-sessions/*/brain/` against `agents.list` `sessionId` first (lock-free); fall back to short read-only `node:sqlite` (`DatabaseSync(dbPath, { readOnly: true })`, `PRAGMA busy_timeout = 0`, single `SELECT`, immediate `.close()`, **never `immutable=1`**) on `conversation_summaries.db` when DB/`-wal` mtime changes (at most once per 10 s), matching `realpath`-normalized `workspace_uris` and linking `parent_conversation_id` subagents.
3. **Codex Subagents (`?4`)**:
   - Codex subagents write separate rollout `.jsonl` files under `~/.codex/sessions/YYYY/MM/DD/` (or `<ORCA_USER_DATA_PATH>/codex-runtime-home/sessions/`). Their line-0 `session_meta.payload` carries `"parent_thread_id": "<parentSessionId>"` and `"session_id": "<parentSessionId>"` while `"id"` is the subagent's own rollout ID. Roll them up as subagent streams under `<parentSessionId>`.
4. **Tier-4 Agents (`?3`)**:
   - For agents without a local JSONL adapter (`opencode`, `cursor`, `copilot`, `grok`, `kimi`, `qwen-code`, etc.), display `agent.listSessions().totalTokens` and live `agents.list` `state`, and render `—` for speed (`tokPerSec: null`). Never fabricate rates from history-scanner deltas.

---

## 2. Manifest, Capabilities & Zero-Idle Lifecycle

### 2.1 `orca-plugin.json` (Exact Contract)
```json
{
  "manifestVersion": 2,
  "id": "token-monitor",
  "name": "Token Monitor",
  "version": "0.1.0",
  "description": "Low-overhead session throughput and multi-agent token telemetry for the active workspace.",
  "engines": {
    "orca": ">=1.4.248"
  },
  "execution": "trusted-worker",
  "pluginApi": 1,
  "main": "src/worker.ts",
  "contributes": {
    "panels": [
      {
        "id": "token-monitor",
        "title": "Token Monitor",
        "icon": "gauge",
        "entry": "src/panel.tsx",
        "ui": "components"
      }
    ]
  },
  "capabilities": [
    { "kind": "workspace:read" },
    { "kind": "agent:read" },
    { "kind": "history:read" },
    { "kind": "storage:own" }
  ]
}
```
- **Strictly NO `contributes.events` and NO `contributes.statusBarItems`**.
  - Result: When the right-sidebar panel is closed, the plugin consumes **0 processes, 0 timers, 0 FDs, and 0 MB RAM** (Orca reaps the worker 5 minutes after the last panel closes and never cold-starts it on background agent events).
- **Self-Imposed Security & Privacy Policy** (enforced by unit tests and documented in `README.md`):
  - Read-only file access (`fs.openSync(path, 'r')`), restricted strictly to `~/.claude/projects`, `~/.codex/sessions`, and `<ORCA_USER_DATA_PATH>` (`~/Library/Application Support/orca` fallback on macOS when env unset).
  - Forbidden imports anywhere in `src/`: `node:net`, `node:http`, `node:https`, `node:tls`, `node:dgram`, `node:child_process`, `node:worker_threads`.
  - Privacy: Session titles come strictly from Orca Host APIs (`agents.list` / `agent.listSessions` / `conversation_summaries.title`). **Zero conversation prompts, assistant text, or tool outputs may ever enter snapshots, storage checkpoints, or logs.**

### 2.2 Long-Lived Lease Lifecycle (`telemetry.attach`)
1. When `src/panel.tsx` mounts (`setup(ctx)`):
   - Subscribes to `orca.on('workspace.changed', ...)` and `orca.on('agent.status.changed', ...)` and forwards lightweight hints to the worker via `plugin.request('telemetry.poke', ...)`.
   - Starts a lease loop (until `ctx.signal.aborted`): calls `plugin.request('telemetry.attach', { workspaceId, selectedSessionId }, { timeoutMs: 120_000, signal: ctx.signal })`.
   - The worker holds `telemetry.attach` in-flight for `95_000 ms` before resolving `{ ok: true }`, keeping Orca's idle reaper from killing the worker while the panel is visible. The panel immediately re-issues `telemetry.attach` while open.
   - If the panel closes (sidebar hidden or tab switched), `PanelRequestContext.signal` aborts immediately in the worker: the worker removes that panel lease; when `activeLeases.size === 0`, the worker **immediately stops all poll timers, pauses backfill, flushes dirty checkpoints, and closes all open FDs** (retaining its in-memory store during Orca's 5-minute warm window for instant reopen).
   - If `telemetry.attach` rejects with `unavailable` (worker crashed/restarted), the panel retries with exponential backoff (`250 ms → 1000 ms → 4000 ms`, capped at `4000 ms`) until `ctx.signal.aborted`.

---

## 3. Data Pipeline, Byte Scanner & Multi-Agent Adapters

### 3.1 Needle-First Raw-Byte Incremental Scanner (`src/scanner.ts`)
Transcripts routinely contain lines up to `1.33 MB` (89% of bytes > `64 KiB`). To sustain **`>= 1 GB/s`** warm throughput without UTF-8 corruption or string bloat:
1. **Three Byte Rules**:
   - Search and locate line boundaries (`0x0A`) on **raw `Buffer` bytes only**. Never call `.toString()` on arbitrary chunks or partial lines.
   - Decode UTF-8 (`buf.toString('utf8', start, end)`) **only** on a complete matched line whose `[lineStart, lineEnd)` boundaries are both confirmed.
   - `committedOffset` always sits one byte past `0x0A` (or `0` before the first newline). Unterminated trailing bytes at EOF remain uncommitted, with `searchedUpTo` tracked so slow writers never trigger quadratic rescans.
2. **Chunk Overlap & Oversize Handling**:
   - Scan in `64 KiB` reusable buffer chunks for live tailing (`256 KiB` reusable buffer for backfill slices), overlapping `maxNeedleByteLength - 1` bytes across chunk boundaries so split needles are never missed.
   - On a needle hit inside a chunk: locate the enclosing `0x0A` boundaries (using bounded `fs.readSync` backward/forward seeks if the line spans outside the current chunk).
   - **Line Cap**: Maximum extracted line length is **`4 MiB` (`4 * 1024 * 1024` bytes)**. Any matched line exceeding `4 MiB` is skipped without decoding, increments `skippedOversizeLines`, and sets `degraded = true`.
3. **FD Pool & File Integrity**:
   - Pool capped at **`<= 16` open read-only FDs**, evicting least-recently-grown FDs.
   - Per tick on live files: `fs.fstatSync(fd)`. If `size === cursor.lastSize`, return immediately (`<= 50 µs`, 0 bytes read).
   - If `size < cursor.committedOffset`: file truncated -> reset cursor and totals for that file and rescan from `0`.
   - Every `10 s` (and when a `working` agent's file hasn't grown for `5 s`), compare `fs.statSync(path).ino` with `cursor.ino` and verify the `64-byte` head digest (`fnv1a` / `sha256` slice of bytes `[0, min(64, size))`); reopen/reset if rotated.

### 3.2 Cold Open: Attach-at-EOF + Time-Sliced Backfill + Checkpoints
- **Never read `orca-claude-usage.json` or `orca-codex-usage.json` in v1** (stale by hours, private schema).
- When discovering a transcript file for the focused workspace:
  1. Check persisted checkpoint in `orca.storage` (`key: "checkpoints.v1"` — compact LRU of up to 96 file checkpoints, ~300 bytes each: `{ path, ino, headHash, offset, buckets, lastMsgIds: string[], lastStepIdx?: number, codexTotals?: CodexRawTotals, model?: string, contextTokens?: number, contextWindow?: number, rateLimitPct?: number }`).
  2. If checkpoint matches `ino` + `headHash` and `checkpoint.offset <= stat.size`: resume directly from `checkpoint.offset`!
  3. Otherwise (cold large file > `512 KiB`):
     - **Immediate Live Attach**: Read the last `256 KiB` (aligned to first `0x0A`) so recent events populate current model, context occupancy, and live 10s/30s throughput windows immediately; set `tailOffset = stat.size` and `backfillTarget = attachStartOffset`.
     - **Time-Sliced Backfill**: Scan `[0, backfillTarget)` in **`8 MiB` slices** scheduled via `setImmediate` so worker RPCs (`telemetry.select`, `telemetry.poke`) never stall for >8 ms. While `backfillOffset < backfillTarget`, snapshot sets `backfilling = true` (UI prefixes totals with `≈`). Once `backfillOffset === backfillTarget`, merge backfill totals cleanly with tail deltas (using boundary `message.id` / `step_index` / monotonic Codex counter reconciliation so zero events at `attachStartOffset` are double-counted!).
     - Files `<= 512 KiB` are scanned synchronously from `0` in `< 0.5 ms` with no backfill flag needed.
  4. **Checkpoint Persistence**: Debounced to at most once every `30 s` when dirty, plus once on lease empty and once in `deactivate()`.

### 3.3 Canonical Token Accounting & Per-Agent Adapters

Every adapter normalizes raw usage into **Canonical Buckets**:
| Canonical Field | Meaning | Claude Code | Codex | Antigravity / Gemini |
| :--- | :--- | :--- | :--- | :--- |
| `inFresh` | Uncached input tokens | `input_tokens` | `max(0, input_tokens - cached_input_tokens)` | `input_tokens` |
| `cacheRead` | Cached input tokens read | `cache_read_input_tokens` | `cached_input_tokens` | `cache_read_tokens` |
| `cacheWrite` | Cache creation / write tokens | `cache_creation_input_tokens` | `cache_write_input_tokens ?? 0` | `0` |
| `out` | Total output tokens (includes `think`) | `output_tokens` | `output_tokens` | `output_tokens` |
| `think` | Reasoning/thinking subset of `out` (**never added to `out`**) | `output_tokens_details?.thinking_tokens ?? 0` | `reasoning_output_tokens ?? 0` | `0` |

- **Derived Totals**:
  - `grossTotal = inFresh + cacheRead + cacheWrite + out`
  - `inputContext = inFresh + cacheRead + cacheWrite` (for the **latest** request in a stream, this equals current **Context Occupancy**!)
  - `cacheHitRate = (inFresh + cacheRead + cacheWrite) > 0 ? cacheRead / (inFresh + cacheRead + cacheWrite) : null`

#### Adapter A: Claude Code (`src/adapters/claude.ts`)
- **File Resolution**: Resolve by `sessionId` (try fast-path `~/.claude/projects/<slug>/<sessionId>.jsonl`, else scan `~/.claude/projects/*/<sessionId>.jsonl` with directory-list caching; for workspace-wide discovery of active sessions not yet in `agent.listSessions`, verify first-line `cwd` matches workspace `path` or subdirectory).
- **Subagents**: Stat `<sessionDir>/<sessionId>/subagents` each tick; `readdir` only when directory `mtimeMs` changes; tail `agent-*.jsonl` as child streams linked to `<sessionId>`.
- **Needles**: `"usage":{"input_tokens":` and `{"type":"api-request"`.
- **Rules**:
  - On `type === 'api-request'`: record `pendingApiRequestTs = Date.parse(line.timestamp)` for this stream.
  - On usage hit: require `obj.type === 'assistant'` and `obj.message?.usage` (ignore `type === 'user'` `toolUseResult.usage`).
  - **Delta-on-Max Dedup**: Maintain bounded 64-entry `Map<messageId, CanonicalBuckets & { tStart: number }>` per file (seeded with last 8 IDs from checkpoint) plus a workspace-level 512-entry ring set of `(sessionId, messageId)` / forked-duplicate guard so resumed sessions do not double-count identical historical `message.id`s across files. For repeated `message.id`, add `Math.max(0, next[k] - prev[k])` per bucket and update the existing step's `tEnd` and `out`.

#### Adapter B: Codex (`src/adapters/codex.ts`)
- **File Resolution**: Lazy cached index mapping `sessionId -> rolloutPath` and `parentThreadId -> subagentRolloutPaths[]` across `~/.codex/sessions/YYYY/MM/DD/*.jsonl` and `<ORCA_USER_DATA_PATH>/codex-runtime-home/sessions/**/*.jsonl` (scanning recent date folders first, inspecting line-0 `session_meta` only once per file mtime/ino).
- **Needles**: `"type":"token_count"`, `"type":"session_meta"`, `"type":"turn_context"`.
- **Rules**:
  - Track active `model` from `turn_context.payload.model`.
  - Ignore `token_count` events where `payload.info == null`.
  - Compute per-bucket deltas from `payload.info.total_token_usage`. If `total_tokens === prevTotal`, skip (duplicate emission). If any cumulative counter decreases (`newTotal < prevTotal`), rebase and take `payload.info.last_token_usage` for that step.
  - Capture `model_context_window` and `rate_limits?.primary?.used_percent` from `token_count`.

#### Adapter C: Antigravity / Gemini (`src/adapters/antigravity.ts`)
- **Discovery**: Lock-free `agy-sessions/*/brain/<id>` match against `agents.list` `sessionId` first; short read-only `node:sqlite` query against `agy-sessions/*/conversation_summaries.db` second (when DB/`-wal` mtime changes, `<= 1 / 10s`, `PRAGMA busy_timeout = 0`, never `immutable=1`, `try/catch` graceful fallback). Match `realpath`-normalized `file://` URIs in `workspace_uris` to workspace `path`, and group child conversations via `parent_conversation_id`.
- **Needle**: `"type":"PLANNER_RESPONSE"`.
- **Rules**: Deduplicate strictly by integer `step_index` (`step_index > maxSeenStepIndex` or bitset/Set of seen step indices). Floor `tEnd - tStart` at `1000 ms`, `coarse: true`.

---

## 4. Event-Time Throughput Mathematics (`src/rates.ts`)

All velocity calculations are **pure functions of `UsageEvent { streamId, agent, model, tStartMs, tEndMs, outTokens, coarse }` and current clock `nowMs`** — 100% deterministic under fake clocks:

1. **Sanity Guards**:
   - Any event with `!Number.isFinite(tStartMs) || !Number.isFinite(tEndMs) || tEndMs < tStartMs || tEndMs > nowMs + 2_000 || (tEndMs - tStartMs) > 600_000` is **included in cumulative token totals** but **excluded from all rate windows and peak tracking**.
2. **Stream Speed (`stream.tokPerSec`)**:
   - Over valid events in that stream with `tEndMs >= nowMs - 30_000`:
     $$\text{streamSpeed} = \frac{\sum \text{outTokens}}{\max(0.5,\ \sum (t_{\text{end}} - t_{\text{start}}) / 1000)}$$
   - Returns `null` if no valid events exist in the 30s window (falls back to `lastTurnTokPerSec` when displayed in idle state).
3. **Aggregate Output Throughput (`hero.outputTokPerSec`)**:
   - **While live events exist in the `W = 10_000 ms` wall-clock window (`tEndMs >= nowMs - 10_000`)**:
     - Across all streams in the selected scope (workspace or single session):
       $$\text{liveThroughput} = \frac{\sum_{e \in W} e.\text{outTokens}}{10.0}$$
       *(Exception: if the earliest `tStartMs` in `W` began less than `10.0 s` ago, use `Math.max(1.0, (nowMs - minTStartMs) / 1000)` as the denominator so the very first 3-second step doesn't get artificially divided by 10s!)*
     - Because this is a wall-clock sum across streams, **concurrent subagents sum naturally**.
   - **Hold-While-Generating (No Fake Decay!)**:
     - If an agent in scope is currently `state === 'working'` and a previous step completed during this working run (or within 30s), **hold** the most recent step/window `tok/s` rather than decaying toward zero during a long 45-second generation, and expose `generatingSinceMs` (timestamp of last event or `stateStartedAt`) so the panel renders `LIVE · generating <RelativeTime at={generatingSinceMs} format="duration" />`.
   - **When Idle (`no agent working`)**:
     - Mode switches to `'LAST_TURN'` and displays **`lastTurnTokPerSec`**: ratio-of-sums `Σ out / Σ (tEnd - tStart)` across the most recent active turn's events (or `'IDLE'` / `0` if the session has zero completed generation events).
4. **Peak Speed (`peakOutputTokPerSec`)**:
   - Maximum single-step `outTokens / ((tEndMs - tStartMs) / 1000)` strictly among events satisfying **`outTokens >= 200 && (tEndMs - tStartMs) >= 2_000 && !coarse`**.
5. **Cold-Attach Invariant**:
   - Because rate windows check `tEndMs >= nowMs - windowMs` (event time, never file-read arrival time!), attaching to a 2M-token historical file whose last event was >30s ago yields **`liveOutputTokPerSec === 0`** and **`peakOutputTokPerSec`** computed only from valid steps (or `null` if none qualify, and live mode `'LAST_TURN'`/`'IDLE'`, never `'LIVE'`).
6. **24-Bucket Sparkline (`sparkline: string`)**:
   - 24 fixed `5-second` wall-clock buckets covering the last `120 seconds` (or last 24 completed steps when viewing an idle historical session, tagged `sparklineKind: 'live-120s' | 'turn-steps'`). Mapped linearly `0 .. maxBucket` onto `['▁','▂','▃','▄','▅','▆','▇','█']` (all-zero renders `'▁'.repeat(24)` or hidden when empty).

---

## 5. Right-Sidebar UI Specification (`260px–340px` Native Catalog 4)

Single vertical scrolling `<Stack gap="sm">` — **no `Tabs`, no `2x2` narrow Bento grid, no manual Refresh button, tree always `< 200` nodes**:

1. **Top Control Bar**:
   - `<Row justify="between" align="center" gap="xs">`:
     - `<Box grow>`: `<Select label="Session" labelHidden value={selectedSession} options={sessionOptions} onChange={onSelectSession} />` (`All sessions (N)` default + per-session entries `[Claude] Title…`).
     - Status `<Badge tone={workingCount > 0 ? 'accent' : 'neutral'}>`: `● {workingCount} active` or `Idle`.
   - If `snapshot.isRemote`: `<Callout tone="warning" title="Remote workspace">Live transcript speeds require local files; showing Orca session totals only.</Callout>`.
   - If `snapshot.degraded`: subtle `<Text size="xs" tone="warning">Some oversized or unrecognized log lines were skipped.</Text>`.
2. **Hero Output Velocity Card (`<Box background="card" border radius="md" padding="sm" gap="xs">`)**:
   - `<Row justify="between" align="center">`:
     - `<Heading level={2}>{prefix}{formattedRate} tok/s</Heading>` (e.g., `114.2 tok/s` or `—`)
     - `<Badge tone={mode === 'LIVE' ? 'success' : 'neutral'}>{mode === 'LIVE' ? 'LIVE' : mode === 'LAST_TURN' ? 'LAST TURN' : 'IDLE'}</Badge>`
   - If `workingCount > 0 && generatingSinceMs`:
     - `<Text size="xs" muted>Generating · <RelativeTime at={generatingSinceMs} format="duration" />{peak ? ` · Peak ${peak} tok/s` : ''}</Text>`
   - Else if `peak`:
     - `<Text size="xs" muted>Peak step: {peak} tok/s (end-to-end incl. TTFT)</Text>`
   - Sparkline row (when session has activity): `<Code>{sparkline}</Code>` (24 Unicode block glyphs).
3. **Canonical Token & Context Summary (`<Box background="card" border radius="md" padding="sm" gap="xs">`)**:
   - `<KeyValue label="Token summary" items={[...]} />` (`≈` prefix on counts while `backfilling === true`):
     - `Output`: e.g. `70.1k` (with `(3.9k think)` inline when `think > 0`)
     - `Fresh input`: e.g. `14.2k`
     - `Cache read`: e.g. `6.17M`
     - `Cache write`: e.g. `147.8k` (omitted if `0`)
     - `Cache hit`: e.g. `97.4%` (tone `'success'` when `>= 70%`)
     - `Gross total`: e.g. `6.40M`
     - Optional Codex rate limit when reported: `Quota used`: e.g. `42%`
   - When `contextOccupancy` (`currentContextTokens` + `contextWindow`) is known:
     - `<Row justify="between"><Text size="xs" muted>Context</Text><Text size="xs" muted>{fmt(ctxTok)} / {fmt(ctxWin)} ({pct}%)</Text></Row>`
     - `<Progress label="Context window occupancy" labelHidden value={pct} />`
4. **Per-Agent Attribution List ("By Agent" — `<Stack gap="xs">`)**:
   - Section label: `<Row justify="between"><Text size="xs" weight="semibold" muted>BY AGENT</Text><Text size="xs" muted>{agents.length} agents</Text></Row>`
   - One item per active/contributing agent (`Claude`, `Codex`, `Antigravity`, `OpenCode`, etc.), ordered by `working` first then `grossTotal` desc:
     - Outer `<Box border radius="md" padding="xs" gap="xs">`:
       - Summary `<Row justify="between" align="center" gap="xs">`:
         - Left: `<Badge tone={agentTone}>{agentLabel}</Badge>` + `<Text size="xs" muted truncate>{modelLabel}</Text>`
         - Right: `<Text size="xs" weight="semibold">{speedLabel}</Text>` (`96.4 tok/s` or `—`)
       - Share bar: `<Progress label={`${agentLabel} token share`} labelHidden value={sharePercent} />`
       - `<Collapsible title={`${fmt(grossTotal)} tok (${sharePercent}%)${subagentCount > 0 ? ` · +${subagentCount} subagents` : ''}`} defaultOpen={false}>`:
         - `<KeyValue items={[Out, Fresh in, Cache read, Cache write, Cache hit, Last turn tok/s]} />`
         - If `subagents.length > 0`: compact list of subagent streams (`model · out tok · speed`).
5. **Sessions in Workspace (`<Collapsible title={`Sessions (${sessions.length})`} defaultOpen={false}>`)**:
   - `<Table label="Workspace sessions" maxHeight="sm" columns={[...]} rows={[...]} onRowAction={({ key }) => selectSession(key)} />`
   - Columns (engineered for 260–340px width!):
     - `{ key: 'session', label: 'Session', width: 'auto', minWidth: 'sm' }` (e.g., `Claude · Fix auth…`)
     - `{ key: 'rate', label: 'tok/s', width: 'xs', align: 'end' }`
     - `{ key: 'total', label: 'Total', width: 'xs', align: 'end' }`
     - `{ key: 'updated', label: 'Updated', width: 'xs', align: 'end', hideBelow: 'sm' }` (`RelativeTimeCell`, visible when sidebar >= 360px)
6. **Persistence & Empty States**:
   - `selectedSessionAtom = atom('selectedSession', 'all', { persist: 'workspace' })`
   - `lastSnapshotAtom = atom<TelemetrySnapshot | null>('lastSnapshot.v1', null, { persist: 'workspace' })` — written at most every `15 s` and on `working -> idle` / session switch so reopening the sidebar renders instant numbers (with a subtle `stale` badge until the live lease post arrives).
   - Cold mount with no persisted snapshot: `<Skeleton shape="block" lines={4} label="Loading token telemetry" />`.
   - Workspace with zero sessions and zero active agents: `<EmptyState icon="gauge" title="No agent sessions yet" description="Start Claude, Codex, or Antigravity in this workspace to see live throughput and token attribution." />`.

---

## 6. Hard Performance, Safety & Quality SLAs

| Metric | Mandatory Target |
| :--- | :--- |
| **Panel closed overhead** | **0 processes** (after 5m Orca reap), **0 timers**, **0 open FDs** immediately on close |
| **Worker steady-state heap** | Plugin JS heap delta **<= 4 MB**; total worker RSS **<= 80 MB** |
| **Unchanged file tick cost** | `fstatSync` gate **<= 50 µs**, **0 bytes read** |
| **Raw-byte scanner throughput** | **>= 1.0 GB/s** warm cache on mixed large-line JSONL; **<= 8 ms** per 8 MiB backfill slice |
| **Cold 100 MB transcript attach** | Live rate active immediately; exact totals reconciled in **<= 250 ms** warm (`≈` shown meanwhile) |
| **Workspace / Session switch** | Worker cached snapshot build **<= 0.2 ms**; panel reopen first paint **0 worker round-trips** (persisted atom) |
| **IPC & UI lane budgets** | Outbound posts hard-capped at **<= 20 / 10 s** (latest-wins), payload **<= 4 KB**; UI tree **<= 200 nodes** |
| **Crash safety** | Zero unhandled throws/rejections across malformed JSON, missing files, truncated files, `SQLITE_BUSY`, or race conditions |

---

## 7. File Layout Plan

```
Token-Monitor/
├── orca-plugin.json
├── tsconfig.json
├── README.md
├── docs/
│   ├── PROPOSAL.md
│   ├── CLAUDE_REVIEW.md
│   ├── PRODUCT_SPEC.md
│   └── CODEX_REVIEW.md        # Authored by Codex QA/Review stage
└── src/
    ├── protocol.ts            # End-to-end PluginRequests, PluginPanelEvents & compact Snapshot types
    ├── scanner.ts             # Needle-first raw-byte scanner (UTF-8 boundary safe, 4 MiB cap)
    ├── rates.ts               # Pure event-time ratio-of-sums throughput & sparkline engine
    ├── adapters/
    │   ├── types.ts           # CanonicalBuckets, UsageEvent, StreamState
    │   ├── claude.ts          # Claude + subagents + api-request tStart + delta-on-max message.id dedup
    │   ├── codex.ts           # Codex + parent_thread_id subagents + monotonic total_token_usage deltas
    │   └── antigravity.ts     # Antigravity lock-free brain dir + read-only node:sqlite fallback
    ├── resolver.ts            # Workspace <-> session/file discovery, FD LRU pool (<=16), checkpoints & backfill
    ├── worker.ts              # Lease manager, 20/10s latest-wins post throttle, crash-guarded RPCs
    ├── format.ts              # Compact token/rate/percentage/sparkline formatters
    ├── panel.tsx              # 260–340px single-column Catalog 4 panel + persisted workspace atoms
    ├── panel.check.ts         # Scenarios for `orca plugin check .`
    └── *.test.ts / *.test.tsx # Comprehensive unit, integration & edge-case tests (`orca plugin test .`)
```
