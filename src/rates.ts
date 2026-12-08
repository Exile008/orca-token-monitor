// Event-time throughput. Pure functions of usage events and `nowMs`: deterministic under a fake
// clock, immune to poll jitter, and a cold attach can never produce a spike because historical
// events never fall inside a live window (spec §4).

import type { RateMode, SparklineKind } from './protocol.ts'

export type RateEvent = {
  tStartMs: number
  tEndMs: number
  out: number
  coarse: boolean
}

export const AGG_WINDOW_MS = 10_000
export const STREAM_WINDOW_MS = 30_000
export const HOLD_RECENT_MS = 30_000
export const TURN_GAP_MS = 300_000
export const SPARK_BUCKETS = 24
export const SPARK_BUCKET_MS = 5_000
export const PEAK_MIN_OUT = 200
export const PEAK_MIN_MS = 2_000
const GLYPHS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const

/** Kept in totals, but excluded from rate windows and peaks when false. */
export function isRateValid(e: RateEvent, nowMs: number): boolean {
  return (
    Number.isFinite(e.tStartMs) &&
    Number.isFinite(e.tEndMs) &&
    e.tEndMs >= e.tStartMs &&
    e.tEndMs <= nowMs + 2_000 &&
    e.tEndMs - e.tStartMs <= 600_000 &&
    Number.isFinite(e.out) &&
    e.out >= 0
  )
}

/** Σ out / max(0.5 s, Σ duration) over a stream's events that ended in the last 30 s; null if none. */
export function streamSpeed(events: readonly RateEvent[], nowMs: number, windowMs = STREAM_WINDOW_MS): number | null {
  let out = 0
  let dur = 0
  let any = false
  for (const e of events) {
    if (e.tEndMs < nowMs - windowMs || !isRateValid(e, nowMs)) continue
    any = true
    out += e.out
    dur += e.tEndMs - e.tStartMs
  }
  return any ? out / Math.max(0.5, dur / 1000) : null
}

/**
 * Wall-clock window throughput across streams: Σ out of events that ended in `(at - W, at]`,
 * divided by W, or by the time since the earliest such event started when that is shorter
 * (at least 1 s). Parallel streams add up.
 */
export function windowThroughput(streams: readonly (readonly RateEvent[])[], atMs: number, nowMs: number, windowMs = AGG_WINDOW_MS): { tps: number; count: number } {
  let out = 0
  let count = 0
  let minStart = Number.POSITIVE_INFINITY
  for (const events of streams)
    for (const e of events) {
      if (e.tEndMs < atMs - windowMs || e.tEndMs > atMs || !isRateValid(e, nowMs)) continue
      count++
      out += e.out
      if (e.tStartMs < minStart) minStart = e.tStartMs
    }
  if (count === 0) return { tps: 0, count: 0 }
  const span = atMs - minStart
  const denom = span < windowMs ? Math.max(1, span / 1000) : windowMs / 1000
  return { tps: out / denom, count }
}

/** Out and summed step duration of the most recent turn, across every stream given; null if none. */
export function lastTurnTotals(streams: readonly (readonly RateEvent[])[], nowMs: number, gapMs = TURN_GAP_MS): { out: number; durMs: number; endMs: number } | null {
  const valid: RateEvent[] = []
  for (const events of streams) for (const e of events) if (isRateValid(e, nowMs)) valid.push(e)
  if (valid.length === 0) return null
  valid.sort((a, b) => a.tEndMs - b.tEndMs)
  let out = 0
  let dur = 0
  let i = valid.length - 1
  const endMs = valid[i].tEndMs
  let boundary = valid[i].tStartMs
  for (; i >= 0; i--) {
    const e = valid[i]
    if (e.tEndMs < boundary - gapMs) break
    out += e.out
    dur += e.tEndMs - e.tStartMs
    if (e.tStartMs < boundary) boundary = e.tStartMs
  }
  return { out, durMs: dur, endMs }
}

/**
 * Ratio of sums over the most recent turn (events separated by gaps under 5 min): Σ out / Σ step
 * duration, with parallel streams that took part in the turn included; null if none.
 */
export function lastTurnSpeed(events: readonly RateEvent[], nowMs: number, gapMs = TURN_GAP_MS): number | null {
  return turnRate(lastTurnTotals([events], nowMs, gapMs))
}

function turnRate(t: { out: number; durMs: number } | null): number | null {
  return t && t.durMs > 0 ? t.out / Math.max(0.5, t.durMs / 1000) : null
}

/** Single-step rate if the step qualifies for peak tracking, else null. */
export function stepPeakRate(e: RateEvent, nowMs: number): number | null {
  if (!isRateValid(e, nowMs) || e.coarse) return null
  const dt = e.tEndMs - e.tStartMs
  if (e.out < PEAK_MIN_OUT || dt < PEAK_MIN_MS) return null
  return e.out / (dt / 1000)
}

export function peakSpeed(events: readonly RateEvent[], nowMs: number, floor: number | null = null): number | null {
  let best = floor
  for (const e of events) {
    const r = stepPeakRate(e, nowMs)
    if (r !== null && (best === null || r > best)) best = r
  }
  return best
}

/** Maps values linearly from 0..max onto 8 block glyphs. */
export function glyphs(values: readonly number[]): string {
  let max = 0
  for (const v of values) if (v > max) max = v
  let s = ''
  for (const v of values) {
    const idx = max > 0 ? Math.min(7, Math.max(0, Math.round((v / max) * 7))) : 0
    s += GLYPHS[idx]
  }
  return s
}

export function sparkline(streams: readonly (readonly RateEvent[])[], nowMs: number): { spark: string; kind: SparklineKind } {
  const buckets = new Array<number>(SPARK_BUCKETS).fill(0)
  const start = nowMs - SPARK_BUCKETS * SPARK_BUCKET_MS
  let live = false
  const all: RateEvent[] = []
  for (const events of streams)
    for (const e of events) {
      if (!isRateValid(e, nowMs)) continue
      all.push(e)
      if (e.tEndMs <= start || e.tEndMs > nowMs) continue
      const i = Math.min(SPARK_BUCKETS - 1, Math.floor((e.tEndMs - start) / SPARK_BUCKET_MS))
      buckets[i] += e.out
      if (e.out > 0) live = true
    }
  if (live) return { spark: glyphs(buckets), kind: 'live-120s' }
  if (all.length === 0) return { spark: '', kind: 'none' }
  all.sort((a, b) => a.tEndMs - b.tEndMs)
  const steps = all.slice(-SPARK_BUCKETS).map((e) => e.out / Math.max(0.5, (e.tEndMs - e.tStartMs) / 1000))
  while (steps.length < SPARK_BUCKETS) steps.unshift(0)
  return { spark: glyphs(steps), kind: 'turn-steps' }
}

export type RateStreamInput = {
  events: readonly RateEvent[]
  /** Best peak among events no longer held in `events`. */
  evictedPeak?: number | null
}

export type RateInput = {
  streams: readonly RateStreamInput[]
  nowMs: number
  /** Agents in scope currently `working`. */
  workingCount: number
  /** Earliest `stateStartedAt` among working agents (ms), or null. */
  workingSinceMs: number | null
}

export type RateResult = {
  mode: RateMode
  /** What the hero shows: live, held, or last-turn tok/s; null renders `—`. */
  tps: number | null
  /** Pure 10 s window throughput; exactly 0 when no event ended in the window. */
  live: number
  peak: number | null
  /** When the current generation wait began, while an agent is working. */
  generatingSinceMs: number | null
  lastTurnTps: number | null
  spark: string
  sparkKind: SparklineKind
}

export function computeRates(input: RateInput): RateResult {
  const { nowMs } = input
  const lists = input.streams.map((s) => s.events)
  const win = windowThroughput(lists, nowMs, nowMs)
  let peak: number | null = null
  for (const s of input.streams) {
    const p = peakSpeed(s.events, nowMs, s.evictedPeak ?? null)
    if (p !== null && (peak === null || p > peak)) peak = p
  }
  // Most recent valid event in scope.
  let latest: RateEvent | null = null
  for (const events of lists) for (const e of events) if (isRateValid(e, nowMs) && (latest === null || e.tEndMs > latest.tEndMs)) latest = e
  const lastTurnTps = turnRate(lastTurnTotals(lists, nowMs))
  const { spark, kind } = sparkline(lists, nowMs)
  const base = { live: win.count > 0 ? win.tps : 0, peak, lastTurnTps, spark, sparkKind: kind }

  if (input.workingCount > 0) {
    const since = input.workingSinceMs
    const genSince = latest && (since === null || latest.tEndMs >= since) ? latest.tEndMs : since
    if (win.count > 0) return { ...base, mode: 'LIVE', tps: win.tps, generatingSinceMs: genSince }
    // Hold the most recent window while the agent keeps generating: no fake decay.
    const recent = latest !== null && ((since !== null && latest.tEndMs >= since) || nowMs - latest.tEndMs <= HOLD_RECENT_MS)
    if (recent && latest) {
      const held = windowThroughput(lists, latest.tEndMs, nowMs)
      return { ...base, mode: 'LIVE', tps: held.count > 0 ? held.tps : null, generatingSinceMs: genSince }
    }
    return { ...base, mode: 'LIVE', tps: null, generatingSinceMs: genSince }
  }
  // Nothing works: the last turn, frozen, from the moment the last agent stops.
  if (latest) return { ...base, mode: 'LAST_TURN', tps: lastTurnTps, generatingSinceMs: null }
  return { ...base, mode: 'IDLE', tps: null, generatingSinceMs: null }
}
