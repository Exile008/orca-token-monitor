// Panel <-> worker contract for Token Monitor. Imported (types only) by both sides.
// Everything here is plain JSON so it crosses Orca's bridge unchanged.

/** Bumped whenever the snapshot shape changes; the panel ignores snapshots of another version. */
export const SNAPSHOT_VERSION = 2 as const

/** Hard cap on a serialized snapshot (bytes of JSON). The worker trims lists to fit. */
export const SNAPSHOT_MAX_BYTES = 4096

/**
 * Canonical token buckets, as a compact tuple:
 * `[inFresh, cacheRead, cacheWrite, out, think]`. `think` is a subset of `out`.
 */
export type BucketTuple = [number, number, number, number, number]

/**
 * One completed step for the panel chart, relative to `stepsBase`:
 * `[startOffsetMs, durationMs, outputTokens, agentIndex, coarseFlag]`.
 * `agentIndex` indexes `agents` (`-1` when the agent row was trimmed); `coarseFlag` is `1` when estimated.
 */
export type StepTuple = [number, number, number, number, number]

export type RateMode = 'LIVE' | 'LAST_TURN' | 'IDLE'
export type SparklineKind = 'live-120s' | 'turn-steps' | 'none'

/** One subagent stream rolled up under an agent row. */
export type SnapSub = {
  /** Model id, or '' when unknown. */
  m: string
  /** Output tokens. */
  out: number
  /** Stream tok/s over the last 30 s, or null. */
  tps: number | null
}

/** One row of the "By agent" list. */
export type SnapAgent = {
  /** Agent kind as Orca names it: `claude`, `codex`, `antigravity`, `opencode`, ... */
  k: string
  /** Latest model id seen, or '' when unknown. */
  m: string
  /** Stream speed (tok/s, 30 s window) or null; always null for agents without a local adapter. */
  tps: number | null
  /** Last turn's tok/s, or null. */
  last: number | null
  /** Canonical buckets, or null when only a Host-API total is known (Tier 4, remote). */
  b: BucketTuple | null
  /** Gross total tokens. */
  g: number
  /** Share of the scope's gross total, 0..100 (integer). */
  pct: number
  /** True while any session of this agent is `working`. */
  w: boolean
  /** Up to 4 subagent streams. */
  subs: SnapSub[]
  /** Total subagent stream count (may exceed `subs.length`). */
  subN: number
}

/** One row of the "Sessions" table. Titles come from Orca's Host API only. */
export type SnapSession = {
  id: string
  k: string
  /** Title from `agents.list` / `agent.listSessions` / Antigravity summaries, cut to 32 chars. */
  t: string
  tps: number | null
  g: number
  /** Last update, ms since epoch, or 0 when unknown. */
  u: number
  w: boolean
}

export type TelemetrySnapshot = {
  v: typeof SNAPSHOT_VERSION
  /** Monotonic per worker run. */
  rev: number
  /** Workspace id the snapshot describes (as the panel named it). */
  ws: string | null
  /** Selected session id, or 'all'. */
  sel: string
  /** When the worker built it (ms since epoch). */
  at: number
  isRemote: boolean
  degraded: boolean
  backfilling: boolean
  mode: RateMode
  /** Hero output tok/s for `mode`, or null (`—`). */
  tps: number | null
  /** Pure live-window throughput; exactly 0 when no event ended in the last 10 s. */
  live: number
  peak: number | null
  /** Average tok/s across the most recent turn in scope, or null. */
  lastTurnTps: number | null
  /** Start of the current generation wait (ms), when an agent is working. */
  gen: number | null
  spark: string
  sparkKind: SparklineKind
  /** Epoch ms base for `steps` (`0` when `steps` is empty). */
  stepsBase: number
  /** Up to 24 recent steps (last 120 s when active, else the most recent turn). */
  steps: StepTuple[]
  /** Agents currently `working` in scope. */
  working: number
  /** Scope totals. */
  b: BucketTuple
  /** Gross total including Host-API-only sessions. */
  g: number
  /** `[currentContextTokens, contextWindow]` of the most recent stream, when known. */
  ctx: [number, number] | null
  /** Codex `rate_limits.primary.used_percent`, when reported. */
  quota: number | null
  agents: SnapAgent[]
  sessions: SnapSession[]
  /** Total sessions in the workspace (the table may list fewer). */
  sessionN: number
  /** SSH host alias the data was read from (a peer running the collector), when not this machine. */
  peer?: string | null
}

export type AttachInput = { workspaceId: string | null; selectedSessionId: string }
export type AttachOutput = { ok: boolean; reason: 'expired' | 'superseded' | 'aborted' | 'stopped' }
export type SelectInput = { workspaceId: string | null; selectedSessionId: string }
export type SelectOutput = { ok: boolean; snapshot: TelemetrySnapshot | null }
export type PokeInput = {
  kind: 'workspace' | 'agent'
  workspaceId?: string | null
  sessionId?: string | null
  state?: string | null
}
export type PokeOutput = { ok: boolean }

/** How long the worker holds a lease before answering, and the panel's request timeout. */
export const LEASE_HOLD_MS = 95_000
export const LEASE_TIMEOUT_MS = 120_000

/**
 * Sentinel sent by the panel when Orca reports a focused workspace whose `workspaceId` was
 * redacted from the panel surface (for example, local folder projects without an `identity:` key).
 * The worker resolves the focused workspace via its own `workspace.readContext` call and tags
 * snapshots with an opaque hashed id (`opaque:<hex>`) so raw filesystem paths never cross to the panel.
 */
export const FOCUSED_WORKSPACE = '@focused'

declare module 'orca' {
  interface PluginRequests {
    'telemetry.attach': { input: AttachInput; output: AttachOutput }
    'telemetry.select': { input: SelectInput; output: SelectOutput }
    'telemetry.poke': { input: PokeInput; output: PokeOutput }
  }
  interface PluginPanelEvents {
    'telemetry.snapshot': TelemetrySnapshot
  }
}
