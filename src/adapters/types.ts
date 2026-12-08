// Shared shapes for the per-agent transcript adapters.

import type { BucketTuple } from '../protocol.ts'

/** Canonical token buckets. `think` is a subset of `out` and is never added to it. */
export type Buckets = {
  inFresh: number
  cacheRead: number
  cacheWrite: number
  out: number
  think: number
}

export const zeroBuckets = (): Buckets => ({ inFresh: 0, cacheRead: 0, cacheWrite: 0, out: 0, think: 0 })

export function addBuckets(into: Buckets, b: Buckets): Buckets {
  into.inFresh += b.inFresh
  into.cacheRead += b.cacheRead
  into.cacheWrite += b.cacheWrite
  into.out += b.out
  into.think += b.think
  return into
}

export function sumBuckets(...list: Buckets[]): Buckets {
  const r = zeroBuckets()
  for (const b of list) addBuckets(r, b)
  return r
}

export const grossTotal = (b: Buckets): number => b.inFresh + b.cacheRead + b.cacheWrite + b.out
export const inputContext = (b: Buckets): number => b.inFresh + b.cacheRead + b.cacheWrite
export function cacheHitRate(b: Buckets): number | null {
  const denom = b.inFresh + b.cacheRead + b.cacheWrite
  return denom > 0 ? b.cacheRead / denom : null
}
export const toTuple = (b: Buckets): BucketTuple => [b.inFresh, b.cacheRead, b.cacheWrite, b.out, b.think]
export const fromTuple = (t: readonly number[] | undefined | null): Buckets =>
  Array.isArray(t) && t.length >= 5
    ? { inFresh: n(t[0]), cacheRead: n(t[1]), cacheWrite: n(t[2]), out: n(t[3]), think: n(t[4]) }
    : zeroBuckets()

/** A finite, non-negative integer from anything (0 otherwise). */
export function n(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
}

/**
 * One completed model step, in event time. Adapters may extend `tEndMs` and `out` of an event they
 * already pushed (Claude writes one message on several lines), so consumers read them live.
 */
export type UsageEvent = {
  tStartMs: number
  tEndMs: number
  out: number
  coarse: boolean
  /** Set by the rate state: the step passed the guards and is counted in windows/turns. */
  counted?: boolean
  phase?: number
}

export type AgentKind = 'claude' | 'codex' | 'antigravity'

/** Where a parser sends steps. */
export type StepSink = {
  push(ev: UsageEvent): void
  /** A pushed step grew in place (more output, later end). */
  amend?(ev: UsageEvent, oldEndMs: number, oldOut: number): void
}

/** Workspace-wide guard against counting a Claude `message.id` in two files (forks, resumes). */
export class DedupeGuard {
  private readonly owners = new Map<number, number>()
  constructor(private readonly cap = 512) {}
  /** True when `hash` is new or already owned by `owner`. */
  claim(hash: number, owner: number): boolean {
    const cur = this.owners.get(hash)
    if (cur !== undefined) return cur === owner
    this.owners.set(hash, owner)
    if (this.owners.size > this.cap) {
      const first = this.owners.keys().next()
      if (!first.done) this.owners.delete(first.value)
    }
    return true
  }
  get size(): number {
    return this.owners.size
  }
}

/** Adapter-specific resumable state, stored in the checkpoint (no transcript content). */
export type ParserCheckpoint = {
  /** Claude: last message ids with what was counted: `[id, inFresh, cacheRead, cacheWrite, out, think]`. */
  lastMsgs?: (string | number)[][]
  /** Antigravity: highest `step_index` counted. */
  lastStepIdx?: number
  /** Spec form: the last message ids only (usage is recovered by a bounded rescan). */
  lastMsgIds?: string[]
  /** Codex: accounted canonical buckets, and the raw cumulative counters deltas are taken from. */
  codexAcc?: number[]
  codexCur?: number[]
  /** Codex, older checkpoints: completed-segment sum (read as `codexAcc − canon(codexCur)`). */
  codexSeg?: number[]
}

export type ParserOptions = {
  phase: 'tail' | 'backfill'
  sink: StepSink
  /** The tail parser of the same file, when this is its backfill. */
  partner?: StreamParser
  guard?: DedupeGuard
  /** Identity of the stream for the guard. */
  ownerId: number
  checkpoint?: ParserCheckpoint
  /** Totals already counted before the resume offset (checkpoint), for adapters that sum. */
  baseTotals?: Buckets
}

export interface StreamParser {
  readonly agent: AgentKind
  /** Totals counted by this parser (for Codex: segments + current cumulative). */
  totals(): Buckets
  model: string
  /** Input context of the most recent request (tokens), 0 when unknown. */
  contextTokens: number
  /** Model context window when the agent reports it, else 0. */
  contextWindow: number
  /** Codex rate-limit percent, else null. */
  rateLimitPct: number | null
  /** Event time of the most recent counted step (ms), 0 when none. */
  lastEventMs: number
  parseErrors: number
  /** Producer version the transcript reports (Claude `version`, Codex `cli_version`), ≤ 32 chars. */
  producer: string
  /** Usage-bearing lines whose shape was not recognized. */
  unrecognized: number
  onLine(buf: Buffer, start: number, end: number, needle: number): void
  /** Called on each poll with no growth: lets adapters close steps whose end is implied. */
  flushPending(nowMs: number, fileMtimeMs: number): void
  checkpoint(): ParserCheckpoint
}

export interface Adapter {
  readonly agent: AgentKind
  readonly needles: readonly string[]
  createParser(opts: ParserOptions): StreamParser
  /** Totals of a file whose backfill (`bf`, bytes before the attach point) met its tail. */
  combine(bf: StreamParser, tail: StreamParser): Buckets
  /** Called once the backfill has met the tail (drop reconciliation state). */
  finish?(tail: StreamParser, bf: StreamParser): void
}

/** Parses an ISO timestamp; NaN when absent or malformed. */
export function parseTs(v: unknown): number {
  return typeof v === 'string' ? Date.parse(v) : Number.NaN
}

/** Finds an ASCII `"key":"value"` string value inside `[start, end)` without decoding the line. */
export function findAsciiField(buf: Buffer, start: number, end: number, keyNeedle: Buffer, maxLen = 64): string | null {
  const i = indexWithin(buf, keyNeedle, start, end)
  if (i < 0) return null
  const vs = i + keyNeedle.length
  const q = buf.subarray(vs, Math.min(end, vs + maxLen + 1)).indexOf(0x22)
  if (q < 0) return null
  return buf.toString('latin1', vs, vs + q)
}

export function startsWithBytes(buf: Buffer, start: number, end: number, prefix: Buffer): boolean {
  if (end - start < prefix.length) return false
  return buf.compare(prefix, 0, prefix.length, start, start + prefix.length) === 0
}

/** `indexOf` restricted to `[start, end)`. */
export function indexWithin(buf: Buffer, needle: Buffer, start: number, end: number): number {
  if (end <= start) return -1
  const i = buf.subarray(start, end).indexOf(needle)
  return i >= 0 ? start + i : -1
}
