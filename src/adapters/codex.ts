// Codex rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl (and Orca's
// codex-runtime-home/sessions). Subagents write their own rollout whose line-0 `session_meta`
// names `parent_thread_id`.
//
// - `event_msg` / `token_count` carries cumulative `total_token_usage`; `input_tokens` includes
//   `cached_input_tokens`. Per-bucket deltas of the cumulative counters are the steps.
// - `info: null` is skipped; an equal `total_tokens` is a duplicate emission; a decreasing counter
//   is a reset: the finished segment is banked and that step takes `last_token_usage`.
// - `turn_context.payload.model` names the model for the following steps.

import {
  addBuckets,
  findAsciiField,
  indexWithin,
  n,
  parseTs,
  zeroBuckets,
  type Adapter,
  type Buckets,
  type ParserCheckpoint,
  type ParserOptions,
  type StepSink,
  type StreamParser
} from './types.ts'

export const CODEX_NEEDLES = ['"type":"token_count"', '"type":"session_meta"', '"type":"turn_context"'] as const

/** Raw cumulative counters: `[input, cachedInput, cacheWrite, output, reasoning, total]`. */
export type CodexRaw = [number, number, number, number, number, number]

type RawUsage = {
  input_tokens?: unknown
  cached_input_tokens?: unknown
  cache_write_input_tokens?: unknown
  output_tokens?: unknown
  reasoning_output_tokens?: unknown
  total_tokens?: unknown
} | null | undefined

type CodexLine = {
  type?: unknown
  timestamp?: unknown
  payload?: {
    type?: unknown
    model?: unknown
    parent_thread_id?: unknown
    info?: {
      total_token_usage?: RawUsage
      last_token_usage?: RawUsage
      model_context_window?: unknown
    } | null
    rate_limits?: { primary?: { used_percent?: unknown } | null } | null
  } | null
}

export function rawOf(u: RawUsage): CodexRaw {
  if (!u || typeof u !== 'object') return [0, 0, 0, 0, 0, 0]
  const input = n(u.input_tokens)
  const cached = n(u.cached_input_tokens)
  const write = n(u.cache_write_input_tokens)
  const out = n(u.output_tokens)
  const reason = n(u.reasoning_output_tokens)
  const total = typeof u.total_tokens === 'number' && Number.isFinite(u.total_tokens) ? n(u.total_tokens) : input + out
  return [input, cached, write, out, reason, total]
}

export function canonOf(r: CodexRaw | null): Buckets {
  if (!r) return zeroBuckets()
  return { inFresh: Math.max(0, r[0] - r[1]), cacheRead: r[1], cacheWrite: r[2], out: r[3], think: r[4] }
}

const decreased = (prev: CodexRaw, next: CodexRaw): boolean => {
  for (let i = 0; i < 6; i++) if (next[i] < prev[i]) return true
  return false
}

const TOKEN_COUNT = Buffer.from('"type":"token_count"')
const TURN_CONTEXT = Buffer.from('"type":"turn_context"')
const SESSION_META = Buffer.from('"type":"session_meta"')
const TS_KEY = Buffer.from('"timestamp":"')
const MODEL_KEY = Buffer.from('"model":"')
const PARENT_KEY = Buffer.from('"parent_thread_id":"')
const CLI_KEY = Buffer.from('"cli_version":"')

export class CodexParser implements StreamParser {
  readonly agent = 'codex' as const
  model = ''
  contextTokens = 0
  contextWindow = 0
  rateLimitPct: number | null = null
  lastEventMs = 0
  parseErrors = 0
  unrecognized = 0
  resets = 0
  producer = ''
  /** `parent_thread_id` from line-0 `session_meta`, when this rollout is a subagent's. */
  parentThreadId: string | null = null
  /** Canonical buckets accounted so far (what `totals()` reports). */
  acc: Buckets = zeroBuckets()
  /** Raw cumulative counters the next delta is taken from; null before the first `token_count`. */
  cur: CodexRaw | null = null
  /** First cumulative counters this parser saw, and that event's `last_token_usage` (backfill merge). */
  firstCur: CodexRaw | null = null
  firstLast: CodexRaw | null = null
  private lastStepTs = 0
  private turnStartTs = 0
  private readonly sink: StepSink

  constructor(opts: ParserOptions) {
    this.sink = opts.sink
    const cp = opts.checkpoint
    if (cp?.codexCur && Array.isArray(cp.codexCur) && cp.codexCur.length >= 6) {
      this.cur = cp.codexCur.slice(0, 6).map(n) as CodexRaw
    }
    if (cp?.codexAcc && Array.isArray(cp.codexAcc)) {
      this.acc = tupleBuckets(cp.codexAcc)
    } else if (cp?.codexSeg && Array.isArray(cp.codexSeg)) {
      this.acc = addBuckets(tupleBuckets(cp.codexSeg), canonOf(this.cur))
    }
  }

  totals(): Buckets {
    return { ...this.acc }
  }


  onLine(buf: Buffer, start: number, end: number): void {
    // turn_context and session_meta lines are large; only their ASCII ids are read, never decoded.
    if (indexWithin(buf, TOKEN_COUNT, start, end) < 0) {
      const head = Math.min(end, start + 256)
      if (indexWithin(buf, TURN_CONTEXT, start, head) >= 0) {
        const model = findAsciiField(buf, start, end, MODEL_KEY, 96)
        if (model) this.model = model
        const ts = parseTs(findAsciiField(buf, start, head, TS_KEY, 40))
        if (Number.isFinite(ts)) this.turnStartTs = ts
      } else if (indexWithin(buf, SESSION_META, start, head) >= 0) {
        const parent = findAsciiField(buf, start, Math.min(end, start + 16_384), PARENT_KEY, 64)
        if (parent) this.parentThreadId = parent
        const ver = findAsciiField(buf, start, Math.min(end, start + 16_384), CLI_KEY, 32)
        if (ver) this.producer = ver
      }
      return
    }
    let obj: CodexLine
    try {
      obj = JSON.parse(buf.toString('utf8', start, end)) as CodexLine
    } catch {
      this.parseErrors++
      return
    }
    if (obj === null || typeof obj !== 'object') return
    const p = obj.payload
    if (!p || typeof p !== 'object') return
    const ts = parseTs(obj.timestamp)
    if (obj.type === 'session_meta') {
      if (typeof p.parent_thread_id === 'string' && p.parent_thread_id) this.parentThreadId = p.parent_thread_id
      return
    }
    if (obj.type === 'turn_context') {
      if (typeof p.model === 'string' && p.model) this.model = p.model
      if (Number.isFinite(ts)) this.turnStartTs = ts
      return
    }
    if (p.type !== 'token_count') return
    const pct = p.rate_limits?.primary?.used_percent
    if (typeof pct === 'number' && Number.isFinite(pct)) this.rateLimitPct = pct
    const info = p.info
    if (info == null || typeof info !== 'object') return
    if (typeof info.model_context_window === 'number' && info.model_context_window > 0) this.contextWindow = n(info.model_context_window)
    if (!info.total_token_usage) {
      this.unrecognized++
      return
    }
    const tot = rawOf(info.total_token_usage)
    const last = rawOf(info.last_token_usage)
    this.contextTokens = last[0] + last[2]
    const prev = this.cur
    const d = stepDelta(prev, tot, last)
    if (!d) return // duplicate emission
    if (!prev) {
      this.firstCur = tot
      this.firstLast = last
    } else if (decreased(prev, tot)) this.resets++
    addBuckets(this.acc, d)
    // The rate event is the step itself: the first event and a reset take `last_token_usage`.
    const stepOut = !prev || decreased(prev, tot) ? last[3] : d.out
    this.cur = tot
    if (Number.isFinite(ts)) {
      let tStart = Math.max(this.lastStepTs, this.turnStartTs)
      if (!(tStart > 0 && tStart <= ts && ts - tStart <= 600_000)) tStart = ts
      this.sink.push({ tStartMs: tStart, tEndMs: ts, out: stepOut, coarse: false })
      this.lastStepTs = ts
      if (ts > this.lastEventMs) this.lastEventMs = ts
    }
  }

  flushPending(): void {}

  checkpoint(): ParserCheckpoint {
    const a = this.acc
    return { codexAcc: [a.inFresh, a.cacheRead, a.cacheWrite, a.out, a.think], codexCur: this.cur ? [...this.cur] : undefined }
  }
}

function tupleBuckets(t: readonly unknown[]): Buckets {
  return { inFresh: n(t[0]), cacheRead: n(t[1]), cacheWrite: n(t[2]), out: n(t[3]), think: n(t[4]) }
}

/**
 * What one `token_count` adds to the accounted buckets, given the previous raw counters: everything
 * for the first event, `last_token_usage` after a reset (a counter went down), else the per-bucket
 * growth of the cumulative counters. Null for a duplicate emission.
 */
export function stepDelta(prev: CodexRaw | null, tot: CodexRaw, last: CodexRaw): Buckets | null {
  if (!prev) return canonOf(tot)
  if (decreased(prev, tot)) return canonOf(last)
  if (tot[5] === prev[5]) return null
  const a = canonOf(tot)
  const b = canonOf(prev)
  return {
    inFresh: Math.max(0, a.inFresh - b.inFresh),
    cacheRead: Math.max(0, a.cacheRead - b.cacheRead),
    cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
    out: Math.max(0, a.out - b.out),
    think: Math.max(0, a.think - b.think)
  }
}

/**
 * A backfill (`bf`, bytes before the attach point) met the tail. The tail accounted its first event
 * as if it had no history (its whole cumulative counters); replace that with the real step from
 * the backfill's last counters.
 */
export function combineCodex(bf: CodexParser, tail: CodexParser): Buckets {
  if (!tail.firstCur || !tail.firstLast) return addBuckets(bf.totals(), tail.totals())
  const r = addBuckets(bf.totals(), tail.totals())
  const assumed = canonOf(tail.firstCur)
  const real = bf.cur ? (stepDelta(bf.cur, tail.firstCur, tail.firstLast) ?? zeroBuckets()) : assumed
  r.inFresh += real.inFresh - assumed.inFresh
  r.cacheRead += real.cacheRead - assumed.cacheRead
  r.cacheWrite += real.cacheWrite - assumed.cacheWrite
  r.out += real.out - assumed.out
  r.think += real.think - assumed.think
  return r
}


export const codexAdapter: Adapter = {
  agent: 'codex',
  needles: CODEX_NEEDLES,
  createParser: (opts) => new CodexParser(opts),
  combine(bf, tail) {
    if (bf instanceof CodexParser && tail instanceof CodexParser) return combineCodex(bf, tail)
    return addBuckets(bf.totals(), tail.totals())
  },
  finish(tail, bf) {
    if (!(tail instanceof CodexParser) || !(bf instanceof CodexParser)) return
    // A tail that saw no token_count continues from the backfill's raw counters, so the next delta
    // (live or after a checkpoint restore) is a real step, not the whole cumulative count.
    if (!tail.cur && bf.cur) tail.cur = [...bf.cur] as CodexRaw
    if (!tail.model && bf.model) tail.model = bf.model
    if (!tail.producer && bf.producer) tail.producer = bf.producer
    if (!tail.contextWindow && bf.contextWindow) tail.contextWindow = bf.contextWindow
    if (!tail.contextTokens && bf.contextTokens) tail.contextTokens = bf.contextTokens
    if (tail.rateLimitPct === null && bf.rateLimitPct !== null) tail.rateLimitPct = bf.rateLimitPct
    if (!tail.parentThreadId && bf.parentThreadId) tail.parentThreadId = bf.parentThreadId
    if (bf.lastEventMs > tail.lastEventMs) tail.lastEventMs = bf.lastEventMs
  }
}

/** The session id in a rollout file name `rollout-<ts>-<uuid>.jsonl`, or null. */
export function codexIdFromName(name: string): string | null {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name)
  return m ? m[1].toLowerCase() : null
}
