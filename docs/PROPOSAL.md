# Token-Monitor: Ultra-Low-Overhead Right-Sidebar Telemetry Plugin for Orca
**Document Status**: Architecture & Product Proposal v1.0 (For Claude Review)  
**Target Host**: Orca `>=1.4.248` (Verified on Orca `1.4.298`, Host API `1.10`, UI Catalog `4`)  
**Workspace**: `Token-Monitor`

---

## 1. Vision & Design Philosophy ("Zero-Fat, Event-Driven Telemetry")

Most token monitors fail by violating the observer effect: they poll multi-megabyte JSONL transcripts with `fs.readFile` + `JSON.parse` on a 1-second timer, mount heavy WebView charting libraries that consume 100+ MB of renderer RAM even when collapsed, and stall for hundreds of milliseconds whenever the user switches workspaces or sessions.

**Token-Monitor** takes a radically bolder systems-engineering approach:
1. **0.0% Idle CPU**: Zero active `setInterval` timers when no agent is `working` or when the right-sidebar panel is hidden. Everything wakes reactively from Orca Host events (`workspace.changed`, `agent.status.changed`) and panel lifecycle hooks.
2. **Sub-Millisecond (`< 1 ms`) Session & Workspace Switching**: A bounded in-memory L1 Hot Cache (`LRU Map<workspaceId, WorkspaceSnapshot>`) in the worker + optimistic panel state hydration ensures instant rendering the moment a user switches workspaces or selects a different session.
3. **Incremental Byte-Offset Tailer (`pread` + SIMD Needle Pre-Filter)**: Transcript files are read strictly by byte range `[offset, stat.size)` into a single reusable `64 KiB` `Buffer`. Lines without token-usage substrings (`"usage"`, `"token_count"`, `"output_tokens"`, `"session_meta"`, `"turn_context"`) bypass `JSON.parse` completely—skipping >95% of bulky tool-output payloads in C++ `Buffer.indexOf`.
4. **Zero-Iframe Native UI (`"ui": "components"`)**: Built exclusively on Orca's native declarative component catalog (`Box`, `Grid`, `Card`, `Badge`, `Progress`, `Table`, `Tabs`, `Collapsible`, `KeyValue`, `Code`, `RelativeTime`), meaning **zero iframe/Chromium sub-document**, **automatic UI teardown when hidden**, **zero build step**, and **zero npm runtime dependencies**.
5. **True Multi-Agent Attribution**: Attributes throughput (`tok/s`) and granular token buckets (`Input`, `Cache Read`, `Cache Write`, `Output`, `Reasoning/Thinking`) across **every agent in the session/workspace**—with deep native parsers for **Claude Code** (including subagents), **Codex** (including `codex-runtime-home`), and **Antigravity / Gemini** (`agy-sessions` brain transcripts + `conversation_summaries.db`), plus a universal Host-API delta tracker (`agent.listSessions` + `agents.list`) covering all 26 Orca agent types (`opencode`, `cursor`, `copilot`, `grok`, `kimi`, `qwen-code`, etc.).

---

## 2. Product Experience & Right-Sidebar Information Architecture

When opened in Orca's right sidebar, Token-Monitor renders a high-density, zero-clutter telemetry HUD scoped immediately to the **focused workspace** and its **sessions**:

### 2.1 Header & Session Switcher Bar
- **Workspace Context Pill**: Shows current workspace `displayName` + `branch` + active agent badge (`● 2 working` / `○ idle`).
- **Session Selector (`Select`)**:
  - Default: **`All Workspace Sessions (Aggregated)`** — combines all active & recent sessions belonging to the focused workspace, grouped by agent.
  - Individual Sessions: Lists every active pane session (`agents.list`) and recent session in this workspace (`[Claude] Fix auth race ·● LIVE`, `[Codex] Build test suite`, `[Antigravity] Architecture review`). Switching either the Orca workspace in the left sidebar **or** the session dropdown in the panel immediately re-projects throughput and token attribution for that target!
- **Quick Actions**: Manual delta-refresh icon button + time-window toggle (`Live / Turn` vs `Session Total`).

### 2.2 Bento Hero Metrics (`2x2` `<Grid columns={2}>` using `<Box background="card" border radius="md">`)
1. **Output Throughput (`tok/s`)**:
   - Primary value: **Live EMA `out tok/s`** while working, or **Last Active Turn Avg `out tok/s`** when idle (clearly badged `LIVE` vs `LAST TURN` so idle sessions still display meaningful velocity instead of a dead `0.0`).
   - Secondary line: `Peak: 184 tok/s · Total (In+Out): 4,120 tok/s`.
2. **Total Token Consumption**:
   - Billable / Uncached vs Total Gross Tokens (e.g., `1.42M gross · 84.3k net`), plus message/turn count.
3. **Cache Efficiency (`<Progress>` + `%`)**:
   - `Cache Hit Ratio = cacheRead / (input + cacheRead + cacheWrite)` (critical for Claude Opus & Codex long-context cost visibility!).
4. **Live Sparkline Strip (`24-Bucket Unicode Block Micro-Chart`)**:
   - Rendered via `<Code>` using 8-level block glyphs (`▁▂▃▄▅▆▇█`, 60-second rolling / last-24-samples throughput curve) — **24 characters, zero Canvas/DOM nodes, `< 0.05 ms` render cost**.

### 2.3 Per-Agent Attribution Matrix ("对应到不同智能体")
A dedicated **By Agent** section attributing consumption and velocity to each distinct agent family (`Claude`, `Codex`, `Antigravity / Gemini`, `OpenCode`, etc.) and model (`claude-opus-5-5`, `gpt-6.2-astra`, `gemini-4-carbon-high`):
- Each **Agent Card** (`<Box border radius="md" padding="sm">`) displays:
  - **Header**: Agent badge + Model label + Live state (`working` / `waiting` / `done` with `<RelativeTime>` duration) + Share of workspace tokens (`62%` via slim `<Progress>`).
  - **Velocity Row**: `Out: 96.4 tok/s` · `In+Cache: 12.4k tok/s` · `Peak: 142 tok/s` · `Active Time: 3m 12s`.
  - **Token Breakdown Chips / Compact Grid**:
    - `In` (Uncached prompt input)
    - `Cache R` (Cache read / cached input)
    - `Cache W` (Cache write / creation, Claude 5m/1h)
    - `Out` (Generated output)
    - `Think` (Reasoning / thinking tokens, when reported by Codex/Claude)
  - **Subagent Rollup**: If Claude or Antigravity spawned subagents in the session, displays an inline badge (`+3 subagents · 118k tok`) rolled into or expandable under the parent agent.
- **Interactive Focus (Optional Capability)**: Clicking a live agent's terminal button calls `terminal.focus({ terminalId })` (if `workspace:write` is approved, or gracefully omitted if we keep permissions strictly read-only — **see Open Question Q1 for Claude Review**).

### 2.4 Compact Session Comparison Table (`<Collapsible title="Sessions in Workspace">`)
- Virtualized native `<Table>` (`columns`: `Agent`, `Session`, `Tok/s`, `Out`, `Total`, `Cache%`, `Updated`) with narrow-panel `hideBelow="sm"` responsive columns so a narrow 280px right sidebar never overflows horizontally.

### 2.5 Optional Status Bar Micro-HUD (`contributes.statusBarItems`)
- A single ultra-compact status bar item (`⚡ 118 tok/s · 642k`) showing the focused workspace's live throughput & token total even when the right sidebar is collapsed! (**See Open Question Q2 for Claude Review regarding worker lifecycle trade-off.**)

---

## 3. Systems Architecture & Low-Overhead Data Pipeline

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Orca Host (1.4.298 / Host API 1.10)                                     │
│  Events: workspace.changed, agent.status.changed                        │
│  RPCs:   workspace.readContext, agents.list, agent.listSessions         │
└───────────────────┬─────────────────────────────────────┬───────────────┘
                    │ Push Events                         │ Typed Bridge
                    ▼                                     │ (plugin.request /
┌───────────────────────────────────────────────────┐     │  panels.post)
│ Trusted Worker (Node.js Process)                  │◄────┘
│                                                   │
│  1. WorkspaceSessionResolver                      │     ┌──────────────────────┐
│     - Maps workspaceId <-> path / branch / panes  │     │ Right Sidebar Panel  │
│     - Links pane sessionIds + historical sessions │────►│ ("ui": "components") │
│                                                   │     │ - Zero iframe        │
│  2. IncrementalByteTailer (64 KiB shared Buffer)  │     │ - Closes when hidden │
│     - fs.stat(inode, size, mtimeMs) gate (~8 µs)  │     │ - Reactive atoms     │
│     - Buffer.indexOf needle filter before JSON    │     └──────────────────────┘
│     - Adapters: Claude | Codex | Antigravity      │
│                                                   │
│  3. TypedArray VelocityEngine (Float64Array[64])  │
│     - Dual-horizon: Live EMA (τ=6s) + Active-Turn │
│     - Excludes human idle/waiting time from avg   │
│                                                   │
│  4. Bounded L1 LRU Store (max 32 workspaces)      │
│     - < 1 ms snapshot serve on workspace switch   │
└───────────────────────────────────────────────────┘
```

### 3.1 Multi-Agent Data Resolution Strategy (4-Tier Hybrid)
| Tier | Agent Coverage | Mechanism | Overhead |
| :--- | :--- | :--- | :--- |
| **T1: Live Pane & History RPC** | All 26 Orca agents | `workspace.readContext` + `agents.list({ workspaceId })` + `agent.listSessions({ workspaceId, limit: 50 })` | In-memory Orca IPC; zero disk scan |
| **T2: Pre-Indexed Baseline** | Claude, Codex | Lazy mtime-guarded read of `~/Library/Application Support/orca/orca-claude-usage.json` & `orca-codex-usage.json` -> extract compact `{ sessionId, worktreeId, cwd, model, tokens }` map, discard raw JSON immediately | Read once on mtime change; `O(1)` lookup by `worktreeId` / `sessionId` |
| **T3: Incremental JSONL Byte Tailer** | Claude (+subagents), Codex, Antigravity/Gemini | `fs.open` + `read(sharedBuf, 0, len, offset)` strictly on **focused workspace's active/recent session files** | `0 B` read if `stat.size` unchanged; `~0.5–2 ms` per delta burst |
| **T4: Universal RPC Delta Fallback** | OpenCode, Cursor, Copilot, Grok, Kimi, Qwen, etc. | Samples `agent.listSessions` `totalTokens` deltas across `working` intervals when no local JSONL adapter matches | Zero disk I/O |

### 3.2 Exact Adapter Rules & Deduplication
1. **Claude Code (`claude`)**:
   - File resolution: `~/.claude/projects/<projectSlug>/<sessionId>.jsonl` (where `<projectSlug>` replaces non-alphanumeric path chars with `-`), plus subagent directory `~/.claude/projects/<projectSlug>/<sessionId>/subagents/*.jsonl`.
   - Line extraction: Pre-filter `"usage"`. Notice Claude streaming/retry logs can occasionally emit multiple entries with the same `message.id` or `requestId`: **deduplicate by `message.id` (keep latest cumulative usage per `message.id` within a bounded 128-entry ring set)** so tokens are never double-counted!
   - Fields: `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens`, `output_tokens_details.thinking_tokens`, `message.model`.
2. **Codex (`codex`)**:
   - File resolution: Lookup path via lazy directory scan / cached `sessionId -> filePath` map across `~/.codex/sessions/YYYY/MM/DD/*-<sessionId>.jsonl` and `<orcaAppData>/codex-runtime-home/sessions/**/*-<sessionId>.jsonl` (only scanning recent date folders when a new unknown `sessionId` appears!).
   - Line extraction: Pre-filter `"token_count"`, `"session_meta"`, `"turn_context"`.
   - **Crucial Codex Quirks**: Codex emits `event_msg` with `payload.type === "token_count"`, carrying BOTH `info.total_token_usage` (cumulative monotonic counter!) and `info.last_token_usage` — and sometimes emits duplicate `token_count` events with identical `total_token_usage`! Therefore, compute step delta strictly from **`total_token_usage.total_tokens > prevTotal`** (`Δ = newTotal - prevTotal`), making throughput and totals 100% immune to duplicate `token_count` events and mid-session tail attaches!
3. **Antigravity / Gemini (`antigravity` / `gemini`)**:
   - Note: Orca's `agent.listSessions` explicitly omits Antigravity IDE conversations!
   - File resolution: Read `<orcaAppData>/agy-sessions/*/conversation_summaries.db` (or lightweight binary/text scan fallback if `node:sqlite` availability varies across Node versions — **Note: Node 22.5+ ships built-in `node:sqlite` (`DatabaseSync`), let's verify exact Node version Orca's worker runs!**) to match `workspace_uris` (`file://` URI decoded) to `conversation_id` (+ `parent_conversation_id` for subagents!), then tail `<agyDir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`.
   - Line extraction: Pre-filter `"PLANNER_RESPONSE"` + `"output_tokens"`. Extract `input_tokens`, `cache_read_tokens`, `output_tokens`, `model`, `created_at`, deduplicating by `step_index`.

### 3.3 Throughput (`tok/s`) Mathematics (Solving Bursty Step Quantization)
LLM transcripts record token usage at **step boundaries** (every 1.5–10s), not per-token SSE frames. Naive 1-second buckets oscillate wildly between `0` and `900 tok/s`.
We compute **three complementary, honest metrics** over a zero-allocation `Float64Array` ring buffer:
1. **Live EMA Velocity (`liveOutputTokPerSec` / `liveTotalTokPerSec`)**:
   - When an agent is `working`, each newly observed `(Δt, ΔoutTokens, ΔtotalTokens)` updates an exponential moving average with time-constant `τ = 6.0s`, where `Δt` is clamped to `[0.25s, 30s]` (measured from step start / `stateStartedAt` or previous step timestamp, **never** dividing a 5-second generation burst by a `0.05s` poll interval!).
   - Decays smoothly `v(t) = v₀ · exp(-(now - lastSampleAt) / τ)` between steps while `working`, and freezes into `lastTurnTokPerSec` once all agents transition to `waiting`/`done`.
2. **Active-Work Average Velocity (`activeAvgOutputTokPerSec`)**:
   - `totalSessionOutputTokens / totalActiveWorkingSeconds` — accumulates denominator **only during `working` spans** (excluding user idle/reading time between turns).
3. **Peak Velocity (`peakOutputTokPerSec`)**:
   - High-water mark of validated step velocities (`Δt >= 0.5s`) for the session.

### 3.4 Adaptive Polling, Coalescing & Backpressure
- **Panel Visibility Gate**:
  - Panel `setup(ctx)` calls `plugin.request('telemetry.subscribe', { panelId: ctx.panel.id })` and registers cleanup on `ctx.signal` (`abort` -> `telemetry.unsubscribe`), plus watches `ctx.visible`.
  - When `activeSubscribers === 0`: **zero panel push messages, zero high-frequency tail timers**.
- **Working-State Gate**:
  - When `activeSubscribers > 0` and at least one workspace agent is `working` (or had a file growth within the last `15s` grace window): **1000 ms** tail tick.
  - When all agents are idle (`done` / `waiting` / `blocked`) past the 15s grace window: downshift to **0 Hz** (pure event wake on `agent.status.changed` / `workspace.changed`, plus a single 10s lightweight `stat`-only check solely if an unhooked external transcript is open).
- **Dirty-Hash Push Suppression**:
  - `orca.panels.post('telemetry.updated', snapshot)` is fired **only when `snapshot.revision` (monotonic content hash) changed**, staying orders of magnitude below Orca's `200 posts / 10s` rate limit.

---

## 4. Performance & Overhead Budgets (Acceptance Criteria)

| Metric | Target SLA | Verification Method |
| :--- | :--- | :--- |
| **Workspace / Session Switch Latency** | **< 1.0 ms** (L1 cache hit), **< 15 ms** (cold workspace delta) | Automated benchmark test in `orca plugin test` |
| **Idle CPU (No agent `working`)** | **0.00% CPU** (0 active timers when panel closed) | Timer leak & idle assertion in `worker.test.ts` |
| **Tailer Throughput** | **> 200 MB/s** (> 50,000 mixed JSONL lines in **< 15 ms**) | Synthetic 10 MB JSONL tail benchmark test |
| **Memory Footprint (Worker Store)** | **< 2 MB** heap retained across 32 workspaces / 128 sessions | Bounded LRU + TypedArray ring buffer unit verification |
| **Dependencies & Build** | **0 npm runtime deps**, **0 build step**, strict `tsc --noEmit` | `orca plugin validate .` + `orca plugin check .` |

---

## 5. Specific Questions & Attack Vectors for Claude Reviewer

Please review this proposal ruthlessly—challenge any weak spot, hidden bottleneck, Orca SDK constraint, or UX flaw:

1. **Q1 — Minimal Capability Footprint**: Should we stick strictly to read-only capabilities (`workspace:read`, `agent:read`, `history:read`, `storage:own`, `settings:own`) so users see a 100% read-only trust prompt, OR also request `workspace:write` just to enable click-to-focus-terminal (`terminal.focus`)?
2. **Q2 — Status Bar Micro-HUD vs Worker Lifecycle**: In Orca Host API 1.2+, declaring `contributes.statusBarItems` keeps the `trusted-worker` process alive while the plugin is enabled (even when the right sidebar is closed), whereas omitting `statusBarItems` lets Orca lazily start the worker only when the panel opens or a `contributes.events` fires. Is a live Status Bar throughput pill (`⚡ 118 tok/s`) worth keeping the sleeping worker process resident (~18 MB idle Node worker, 0% CPU), or should we omit `statusBarItems` (or keep worker 0-timer idle)?
3. **Q3 — Antigravity SQLite Discovery Without Native Addon Breakage**: Does Orca's plugin worker Node runtime include `node:sqlite` (`DatabaseSync`), or could opening an active `conversation_summaries.db` contend with Antigravity's SQLite locks? Is a lock-free approach (reading `brain/*/transcript.jsonl` mtime + lightweight URI match or `mode=ro&immutable=1` / direct protobuf/JSONL scan) safer and faster?
4. **Q4 — Throughput Accuracy Edge Cases**: What subtle failure modes exist in our EMA + step-delta math (e.g., mid-turn panel open where `offset` starts at `0` vs `EOF`, Claude prompt-caching huge `cache_read_input_tokens` skewing total `tok/s` vs `output tok/s`, subagent concurrent parallel bursts, clock skew)?
5. **Q5 — Right-Sidebar Density & UX**: At Orca's typical right-sidebar width (`260px–340px`), which components in Orca's Catalog 4 (`Box`, `Grid`, `Table`, `Progress`, `Tabs`, `KeyValue`, `Code`) create the highest signal-to-noise ratio without cramping or horizontal truncation?
