# Token Monitor

**English** | [简体中文](./README.zh-CN.md)

An Orca right-sidebar panel that shows, for the focused workspace, how fast your agents are
generating and where the tokens went: live output tok/s, an interactive recent-requests rate chart,
canonical token buckets, context occupancy, a per-agent breakdown (with subagents) and the
workspace's sessions.

It reads the agents' own transcript files on this computer, incrementally, and costs nothing while
the panel is closed.

## Install

```sh
orca plugin install ccyet/orca-token-monitor
```

### Development

```sh
orca plugin types .        # writes .orca/types for the editor
orca plugin validate .
orca plugin test .
orca plugin dev load .     # then approve the printed fingerprint
```

Requires Orca 1.4.259 or newer (`history:read` arrived in 1.4.259; Host API 1.10 for
`agents.list({ workspaceId })`).

## What it shows

| Section | Content |
| :-- | :-- |
| Top bar | Session picker (`All sessions` or one session), working-agent count, `stale` while showing the last saved snapshot, text size (`A-` / `A` / `A+`) and `Copy` (Markdown summary) |
| Rate & chart | Output tok/s (`LIVE` / `LAST TURN` / `IDLE`), generating duration, peak and average reference lines, and an area-proportional request rate chart (width = duration, height = tok/s, area = output tokens; hover or use `←` / `→` to inspect any request; click the main rate to hide or show details) |
| Token summary | Separate input and output proportion bars, output (thinking share), fresh input, cache read, cache write, cache hit %, gross total, Codex quota; context occupancy bar when the window is reported |
| By agent | One row per agent: model, speed, share of tokens; click an agent to highlight its requests on the chart, or expand details and subagents |
| Sessions | Expandable table adapting columns from 220 px up to two-column wide sidebars; click or press Enter on a row to filter to that session |

**Orca chats and bots.** Conversations that run without a terminal (Orca's chat panel, bots under
`~/.orca/bots/<name>`, bot conversation keys `person:<folder>:<bot>:<account>`) are tracked like any
other session: their folder workspace is resolved, Claude transcripts and Codex rollouts (matched by
their `cwd`) written there are found even when Orca's session history does not list them (newest 8
each from the last three days), and a transcript that is
growing live counts as a working agent (`agents.list` never reports these), so the hero shows `LIVE`
while the chat replies. Transcripts of Orca-managed Claude accounts
(`<orcaData>/claude-profiles/<id>/home/projects`) are searched too.

**Remote workspaces** (SSH targets and paired Orca servers, `ssh:…` / `runtime:…` host ids) keep their
transcripts on the other machine. There the panel estimates live and last-turn speed from each
working agent's terminal (`terminal.read`, at most once a second per terminal, newest 30 lines):
Claude Code's status line (`✻ Thinking… (12s · ↓ 1.2k tokens · esc to interrupt)`) gives the
turn's running output count. Finished turns appear as coarse bars on the chart. Counts are rounded
by Claude Code, so remote speeds are estimates; token totals come from Orca only, and agents without
such a status line (Codex, …) show `—`. Only the count and elapsed time are parsed; no terminal text
is kept.

Agents without a
local transcript adapter (OpenCode, Cursor, Copilot, Grok, Kimi, Qwen, Gemini CLI, …) show their
Orca-reported totals and `—` for speed; no speed is ever derived from history totals.

## Architecture

```
panel.html / panel-client.ts ──plugin.request('telemetry.attach')──▶ worker.ts  (95 s lease)
                             ──plugin.request('telemetry.select')──▶            (instant cached snapshot)
                             ──plugin.request('telemetry.poke')────▶            (workspace / agent hints)
                             ◀──panels.post('telemetry.snapshot')──             (≤ 20 / 10 s, ≤ 4,096 B)

panel.html  theme-integrated CSS, 4 px integer text-size presets (12 / 13 / 15 px), @container tiers
viewmodel.ts pure scope validation, formatting, width tiers, chart bar geometry and Markdown export
view.ts     pure VNode tree (tag/attribute whitelist, zero innerHTML) and canvas draw commands
dom.ts      in-place DOM patcher (preserves focus) and fractional-DPR canvas renderer
worker.ts   lease manager, tick loop (350 ms working / 1–2 s recent / 10 s idle / 30 s long-idle),
            rolling post ledger, serialized checkpoint writes
engine.ts   Host API discovery (workspace.list, agents.list, agent.listSessions) and snapshot build
resolver.ts session → file resolution, FD pool (≤ 16), attach-at-EOF + backfill slices, checkpoints
scanner.ts  needle-first raw-byte scanner (2.4–5.2 GB/s warm on 100 MB transcripts);
            every read (chunks, newline searches, long-line copies) counts against one byte +
            deadline budget and resumes mid-record
paths.ts    realpath segment containment for files, folder listings and the Antigravity DB, and
            descriptors bound to the object checked: the physical path is opened and its (dev, ino)
            must match
adapters/   claude.ts, codex.ts, antigravity.ts → canonical buckets + usage events
rates.ts    pure event-time rate math on step lists (the reference semantics)
streamrates.ts per-stream rate state: 1 s / 100 ms / 1 ms end-time buckets for 120 s, turn segments,
            accumulators, peak; what snapshots and checkpoints use
format.ts   number formatting shared by the panel and tests
protocol.ts the typed panel ↔ worker contract and snapshot shape
```

### Lifecycle

- The manifest has **no `contributes.events` and no status bar item**, so nothing starts the worker
  while the panel is closed.
- While the panel is visible it keeps one `telemetry.attach` request in flight; that keeps Orca's
  idle reaper away. When the panel closes—or stays hidden for 60 s while the window is minimized or
  occluded—the lease is released so the worker immediately stops its timers and backfill, saves
  checkpoints and closes every file descriptor, allowing Orca to reap the worker process five
  minutes later. When the page becomes visible again it reattaches at once.
- If the worker dies, `telemetry.attach` rejects and the panel retries after 250 ms, 1 s, then
  every 4 s.
- The panel shows a cached or persisted snapshot only when its workspace **and** selected session
  match the current selection, and only after a full runtime shape check; otherwise it shows the
  loading skeleton until the matching snapshot arrives.
- First paint on reopen comes from workspace-keyed `orca.storage` (`snap.v2:<ws>`, mirrored into
  `localStorage` when available and capped to the 8 most recent workspaces), so no worker round trip
  is needed.
- Typography follows three independent axes: Orca's UI zoom scales the whole frame naturally, the
  in-panel `A- / A / A+` control picks an integer 4 px grid preset (`12 / 13 / 15 px`), and
  `editor.readTypography` supplies the user's monospace font family for tabular numbers only (never
  coupling sidebar text size to code-editor zoom).

### Counting rules

| Canonical | Claude Code | Codex | Antigravity |
| :-- | :-- | :-- | :-- |
| `inFresh` | `input_tokens` | `input_tokens − cached_input_tokens` | `input_tokens` |
| `cacheRead` | `cache_read_input_tokens` | `cached_input_tokens` | `cache_read_tokens` |
| `cacheWrite` | `cache_creation_input_tokens` | `cache_write_input_tokens` | 0 |
| `out` | `output_tokens` | `output_tokens` | `output_tokens` |
| `think` (part of `out`) | `output_tokens_details.thinking_tokens` | `reasoning_output_tokens` | 0 |

- **Claude**: only `type: "assistant"` lines count; one message appears on several lines with the
  same `message.id`, so each id is counted delta-on-max (64 ids per file, 8 in the checkpoint, plus
  a 512-id guard per workspace — keyed by the workspace that found the file, never by the Claude
  slug, which collides for `a-b` and `a_b` — for forked or resumed sessions). A checkpoint holding
  only the spec's `lastMsgIds` recovers what was counted by rescanning 512 KiB before its offset,
  then up to 8 MiB for ids a large tool result pushed further back. An explicit
  `api-request` time is kept even when the interval is invalid, so that step counts in totals but
  never in rates; only a missing request falls back to a coarse start. The preceding `api-request` line gives
  the step's start time. Subagents are separate files under `<session>/subagents/`.
- **Codex**: per-bucket deltas of the cumulative `total_token_usage`; `info: null` skipped; equal
  totals are duplicates; a decreasing counter is a reset: the accounted buckets add only
  `last_token_usage` while the diff baseline moves to the new cumulative counters (both are
  checkpointed). A child rollout the host also lists is counted once in the workspace, and selecting
  that child shows its own rollout.
  Subagent rollouts are linked by `parent_thread_id`.
- **Antigravity**: `PLANNER_RESPONSE` steps of `transcript.jsonl`, deduplicated by `step_index`
  (a safe non-negative integer only); the tail records every step it counted as compact ranges, so
  steps replayed on both sides of the attach point are counted once;
  timestamps have 1-second resolution, so steps are floored at 1 s and marked coarse (never used for
  peak speed).

### Rates

All rates use event timestamps from the transcripts, never the time the plugin read them, so
attaching to an old 100 MB transcript can never show a spike: its events fall outside every live
window. The hero number is the sum of output over the last 10 s across all streams (parallel
subagents add up). While an agent works but no step has finished, the last window's rate is held
and "Generating · <duration>" counts up; there is no fake decay. The moment no agent is working, the hero
switches to the last turn: Σ output / Σ step time over every stream that took part in it. The last
turn and the peak are checkpointed, so an idle session reopened by a fresh worker keeps them. Speeds are end-to-end per step, including time to first token.

Each stream keeps no raw event list. Steps that pass the rate guards (start ≤ end ≤ now + 2 s, at
most 600 s long) are counted by end time for the last 120 s in three levels: 1 s totals, 100 ms
blocks and exact 1 ms slots. A window sums whole seconds and touches blocks and slots only at its two
edges, so a query stays cheap as the clock advances (16 streams × 2,000 steps: snapshot p95 ≈ 0.1 ms),
nothing inside the horizon is evicted, and a future-dated step neither counts nor displaces valid
ones. Slot detail is dropped only for blocks no window edge can reach again (older than 33 s).

Turns are kept as merged per-stream segments (steps chained by the 5-minute gap, 32 newest). The
scope's last turn joins segments across all streams with the same backward walk as the raw
reference, so a subagent working between two parent steps keeps the earlier parent step in the turn,
and a 10-minute continuous turn counts in full. The 32 newest steps by end time (never by arrival)
feed the peak and the idle sparkline. When a Claude message grows, the grown step is validated first;
an invalid result revokes its earlier contribution from windows, turn, steps and peak.

Checkpoints store the rate state compactly (about 4 KB for 1,400 completions in 7 s): exact 1 ms
entries only for the blocks a live-window edge cuts, 100 ms block totals for the rest of the last
40 s and 1 s totals beyond; every merged turn segment; the finalized peak separately from the newest
steps, which can still be amended; and, for Claude, the rate step of each of the last 8 message ids.
A warm restart therefore reproduces live, LAST_TURN (cross-stream turns included) and peak, and a
content block written after the restart grows the same step exactly as uninterrupted tailing would.
The previous `turn: [out, durMs, endMs]` shape is still read.

A backfill runs with its own parser and rate state, isolated from the tail. When it reaches the
attach point it holds exactly the state a sequential read would have there; the tail's committed
lines are then replayed onto it, in slices under the same 8 MiB / 5.5 ms budget (the file stays
`backfilling` until the replay catches up, however much the tail grew meanwhile), and it becomes the
tail. The merge is therefore identical to one sequential scan for totals, dedupe and rates (a Claude
request split across the attach point, replayed Claude ids, duplicate Codex counters, Antigravity
steps). A spec-shape `lastMsgIds` checkpoint recovers each id's per-bucket maximum over the whole
history before its offset. A file whose last line has no newline in the last 1 MiB keeps that line
pending until it ends; nothing past the last confirmed newline is ever committed or checkpointed.

## Privacy and I/O policy

A trusted worker is unsandboxed Node; the capability list only governs Orca Host API calls. This
plugin holds itself to a stricter policy, checked by `src/core.test.ts`:

- **Read-only, physically contained.** Roots and targets are resolved with `realpathSync` (a
  missing leaf through its parent) and must match at a path-segment boundary, so a symlink cannot
  lead a read outside the roots; the Antigravity database gets the same check. Files are opened with
  `fs.openSync(path, 'r')`, only under `~/.claude/projects`,
  `~/.codex/sessions` and Orca's user-data folder (`ORCA_USER_DATA_PATH`, or the platform default:
  `%APPDATA%\orca` on Windows, `~/Library/Application Support/orca` on macOS, `~/.config/orca` on
  Linux), which holds `codex-runtime-home/sessions` and
  `agy-sessions`. Only those top-level folders are trusted; a sub-folder symlinked elsewhere is
  refused. Resolution errors other than a missing path (`ELOOP`, `EACCES`) refuse; a component that
  merely starts with `..` (`..archive`) is fine.
- **No network, no processes — except the opt-in SSH peers.** `src/` never imports `node:net`,
  `node:http`, `node:https`, `node:tls`, `node:dgram` or `node:worker_threads`. `node:child_process`
  is allowed in `src/peers.ts` alone, which starts the system `ssh` client only for hosts listed in
  the `sshPeers` setting (empty by default). See [SSH peers](#ssh-peers-other-machines).
- **No conversation content leaves the parser.** Matched lines are parsed for token counts, model
  ids and timestamps only. Snapshots, checkpoints (`orca.storage` key `checkpoints.v1`) and logs
  hold numbers, ids, file paths, model names and a ≤ 32-character producer version (Claude
  `version`, Codex `cli_version`) kept as a format-drift diagnostic. Session titles come from Orca's Host API
  (`agents.list`, `agent.listSessions`) or Antigravity's `conversation_summaries.title`.
- **Antigravity's database** is opened only when needed for discovery, read-only
  (`DatabaseSync(path, { readOnly: true })`, `PRAGMA busy_timeout = 0`, one `SELECT`, closed at
  once), at most once per 10 s and only after the DB or its `-wal` changed; never with
  `immutable=1`. `SQLITE_BUSY` keeps the previous answer.
- Orca's own `orca-claude-usage.json` / `orca-codex-usage.json` are never read.

Capabilities: `workspace:read`, `agent:read`, `history:read`, `terminal:read` (remote speed
estimates only), `settings:own` (the `sshPeers` list), `storage:own`.

## SSH peers (other machines)

Orca's Host API on one machine does not expose a paired Orca server's workspaces, agents or
transcripts, so a bot or chat that lives on another computer can only be estimated from terminal
output. With SSH peers the panel shows that machine's own numbers instead, read live from its
transcripts:

1. Make `ssh <alias>` work without a password from this machine (key in `~/.ssh`, a `Host` entry in
   `~/.ssh/config`). `BatchMode=yes` is used, so it must not prompt.
2. In Orca's plugin settings for Token Monitor, list the hosts in **远程主机（SSH）** (`sshPeers`),
   one per line: `<alias> [macos|windows|linux] [path to Orca on that host]`, e.g. `apple macos` or
   `win windows`.

When the focused workspace is not on this machine, the worker runs `ssh -T <alias> <command>` for
each listed host until one has it. The command starts the remote's **own Orca binary as Node**
(`ELECTRON_RUN_AS_NODE=1`), and a short bootstrap reads this plugin's collector sources
(`src/peer-agent.ts` and its imports, hashed) from stdin into `<tmp>/token-monitor-peer/<hash>`,
so nothing has to be installed there. The collector resolves the workspace through that host's Orca
records (`profiles/*/profile-state.db` folder workspaces, `agent-session-domain.db` chat sessions,
both read-only), runs the same engine and prints snapshots as JSON lines; selection changes go back
over stdin. The panel labels the data `远程主机 · <alias>`. A host that lacks the workspace is
skipped for 5 minutes; a failed link keeps its last data and retries after 10/30/60 s; an unused
link closes after 30 s; a collector exits when stdin closes and after 6 h at most.

For both directions, each machine runs an SSH server and lists the other. On Windows, install the
OpenSSH Server capability; for an administrator account sshd reads
`%ProgramData%\ssh\administrators_authorized_keys`. Orca's worker environment lacks `PROGRAMDATA`,
without which Windows `ssh.exe` exits 255 silently, so the plugin sets it for the child.

On Windows, `lstat` can report device `0` on the system drive while `fstat` reports the volume
serial; the descriptor check then compares file indexes only (`sameDevice` in `src/paths.ts`).

## Environment notes

- Orca passes the worker only `HOME` and `ORCA_USER_DATA_PATH`. If you set `CLAUDE_CONFIG_DIR` or
  `CODEX_HOME` for your agents, the plugin does not see them and finds no transcripts in v1.
- Claude project folder names replace every non-ASCII character with `-`, so folders can collide;
  sessions are resolved by session id, and a file found by folder scan is confirmed by the `cwd` of
  its first line.
- Antigravity conversations are found by joining `agy-sessions/*/brain/<id>` with Orca's session
  ids; the summaries database is the fallback for conversations Orca does not list and for subagents.

## Budgets

| Metric | Target | Measured (`node scripts/bench.mjs`, Apple M2, Orca 1.4.298 worker helper) |
| :-- | :-- | :-- |
| Panel closed | 0 timers and 0 FDs at once; no process 5 min later | 0 / 0 after abort; 0 timers after `deactivate()` |
| Unchanged file tick | one `fstat`, 0 bytes read | 0 bytes |
| Scanner | ≥ 1 GB/s warm on mixed long-line logs | 2.1–4.7 GB/s (0.36 GB/s on the synthetic all-usage dense log) |
| Backfill slice | ≤ 8 ms | 8 MiB **and** 5.5 ms per slice, every read (forward, backward, copy) counted: worst 5.60 ms |
| Cold 100 MB transcript | live rate at once, exact totals ≤ 250 ms warm (`≈` meanwhile) | attach ≤ 1.4 ms, reconciled in 30–66 ms |
| Snapshot build | ≤ 0.2 ms | workspace p95 0.026–0.069 ms (bench); 0.08–0.10 ms with 16 × 2,000 steps and an advancing clock |
| Snapshot | ≤ 4,096 bytes of JSON; ≤ 20 posts in any rolling 10 s | checked on the serialized, escaped JSON (identity fields clipped as a last resort); ledger-enforced |
| Plugin JS heap | ≤ 4 MB | +1.2–1.9 MB after GC; flat over 256 Codex and Claude file churn cycles; 16 streams at 20 steps/s plateau at +3.1 MB |
| Worker RSS | observed | 87–88 MB (mixed / real), 94 MB (16 streams), 136 MB (dense) — see below |
| UI | one column, < 200 nodes, no render timers | 1–90 serialized nodes per scenario |

**RSS.** The Electron worker helper Orca forks has a floor of about 72.6 MB before the plugin does
anything, which leaves 7.4 MB under the 80 MB target. The plugin's live JS heap stays about
1.2–1.9 MB above that floor. The rest is V8 and allocator residency: scanning alone (no parsing, no
retained objects) adds a one-time ~10 MB plateau as the hot loop is compiled (≈2.5 MB with
`--jitless`), and the dense log's 128,000 parses leave freed pages resident. A plugin cannot pass V8
flags to its worker or return malloc pages to the OS, so this is a runtime limit, not retention.
Per the spec owner's reading of P1-15, total RSS is an observed metric and the budget applies to the
plugin's live JS heap (≤ 4 MB), which every workload meets. What the plugin controls is bounded:
rate state per stream (120 s of end-time buckets, 32 turn segments, a 32-step ring), 512-key dedupe
scopes per workspace, the Claude session index (an LRU of 256 that forgets deleted files), the Codex
rollout index (pruned when files or folders disappear, including day folders outside the newest
seven), path resolutions not cached per file, and backfill buffers released when the queue drains.
