// Per-stream rate state with bounded memory and fast snapshots, equivalent to rates.ts on raw steps.
//
// - Live windows: the last 120 s of valid steps, keyed by end time in two levels: 100 ms blocks
//   (totals) holding 1 ms slots (exact). A window `[at − W, at]` sums whole blocks by index and
//   inspects slots only in its two boundary blocks, so a query costs ≤ W/100 + 200 steps whatever
//   the clock does. Nothing inside the 120 s horizon is ever evicted. Blocks too old to be a window
//   boundary again (more than 33 s behind the newest step) keep their totals only.
// - Turns: merged per-stream segments (steps chained by the 5-minute gap rule, the 32 newest kept).
//   The scope's last turn joins segments across streams with the same rule as the raw reference,
//   so a subagent working between two parent steps keeps the earlier parent step in the turn.
// - Steps: the 32 newest valid steps by end time (never by arrival), for peaks of steps that can
//   still grow and for the idle sparkline; older steps leave only their peak.
// - Amends: the grown step is validated first; an invalid result revokes its earlier contribution
//   from windows, turn segments, steps and peak.
// Everything is compact enough to checkpoint with real times.

import {
  AGG_WINDOW_MS,
  HOLD_RECENT_MS,
  SPARK_BUCKETS,
  SPARK_BUCKET_MS,
  STREAM_WINDOW_MS,
  TURN_GAP_MS,
  glyphs,
  isRateValid,
  stepPeakRate,
  type RateEvent,
  type RateResult
} from './rates.ts'

export const ACTIVE_MS = 120_000
const BLOCK_MS = 100
/** Blocks older than this behind the newest step can no longer be a window boundary. */
const SLOT_KEEP_MS = STREAM_WINDOW_MS + 3_000
const STEP_RING = 32
const MAX_SEGMENTS = 32
/** Blocks this recent keep 100 ms totals in a checkpoint; older ones 1 s totals. */
const CHECKPOINT_BLOCK_MS = 40_000

type Slot = { out: number; dur: number; minStart: number }
type Block = Slot & { slots: Map<number, Slot> | null }
type Segment = { minStart: number; lastEnd: number; out: number; dur: number; n: number }
export type Turn = { out: number; durMs: number; startMs: number; endMs: number }
type Win = { out: number; dur: number; minStart: number; count: number }

/** An event the stream has counted in its rate state. */
export type TrackedEvent = RateEvent & { counted?: boolean; phase?: number }

export type RatesCheckpoint = {
  /** Exact 1 ms entries of blocks a window edge cuts: `[tEnd, out, stepMs, minStart]`. */
  w?: number[][]
  /** 100 ms block totals of the last 40 s: `[blockIndex, out, stepMs, msBeforeBlockOfEarliestStart, latestEndOffset]`. */
  wb?: number[][]
  /** 1 s totals further back (sparkline only): `[secondIndex, out, stepMs, minStart]`. */
  ws?: number[][]
  /** Last turn: `[out, durMs, startMs, endMs]`, or the previous format `[out, durMs, endMs]`. */
  turn?: number[]
  /** Turn segments: `[minStart, lastEnd, out, durMs, steps]`. */
  segs?: number[][]
  /** Best step rate including the newest (amendable) steps, for display and older readers. */
  peak?: number
  /** Best rate among steps no longer amendable (0 = none). */
  peakFinal?: number
  /** Newest steps: `[tStart, tEnd, out, coarse]`. */
  steps?: number[][]
}

const connects = (s: Segment, start: number, end: number) => end >= s.minStart - TURN_GAP_MS && s.lastEnd >= start - TURN_GAP_MS

export class StreamRates {
  private readonly blocks = new Map<number, Block>()
  /** 1 s totals over the same blocks (ten blocks each), for long window interiors. */
  private readonly secs = new Map<number, Slot>()
  /** Latest end among counted steps. */
  maxEnd = 0
  private compactedTo = Number.NEGATIVE_INFINITY
  private peakFinal: number | null = null
  /** Newest steps by end time, ascending. */
  private ring: TrackedEvent[] = []
  private segments: Segment[] = []
  /** Bumped on every change; snapshot caches key on it. */
  version = 0
  private cacheVersion = -1
  private readonly cache = new Map<string, unknown>()
  private readonly wcache: { v: number; at: number; now: number; w: number; r: Win }[] = Array.from({ length: 6 }, () => ({
    v: -1,
    at: 0,
    now: 0,
    w: 0,
    r: { out: 0, dur: 0, minStart: 0, count: 0 }
  }))
  private wnext = 0

  /** Counts a step if it passes the rate guards at `now`. */
  add(e: TrackedEvent, now: number, phase = 0): void {
    if (!isRateValid(e, now)) return
    e.counted = true
    e.phase = phase
    this.addSlot(e.tEndMs, e.out, e.tEndMs - e.tStartMs, e.tStartMs)
    this.addSegment(e.tStartMs, e.tEndMs, e.out, e.tEndMs - e.tStartMs, 1)
    this.addStep(e, now)
    this.version++
  }

  /** A counted step grew (more output, later end). Validate the new step, then move or revoke it. */
  amend(e: TrackedEvent, oldEnd: number, oldOut: number, now: number, phase = 0): void {
    if (e.counted) {
      const oldDur = oldEnd - e.tStartMs
      this.removeSlot(oldEnd, oldOut, oldDur)
      this.removeSegment(oldEnd, oldOut, oldDur)
      const i = this.ring.indexOf(e)
      if (i >= 0) this.ring.splice(i, 1)
      e.counted = false
      this.version++
    }
    this.add(e, now, phase)
  }

  /** Replaces a restored step with the parser's live object for the same step, so it can grow. */
  adopt(e: TrackedEvent): void {
    for (let i = 0; i < this.ring.length; i++) {
      const r = this.ring[i]
      if (r.tStartMs === e.tStartMs && r.tEndMs === e.tEndMs && r.out === e.out) {
        this.ring[i] = e
        e.counted = true
        return
      }
    }
  }

  // ---- windows ------------------------------------------------------------------------------

  private addSlot(end: number, out: number, dur: number, start: number): void {
    const bi = Math.floor(end / BLOCK_MS)
    let b = this.blocks.get(bi)
    if (!b) {
      b = { out: 0, dur: 0, minStart: start, slots: new Map() }
      this.blocks.set(bi, b)
    }
    b.out += out
    b.dur += dur
    if (start < b.minStart) b.minStart = start
    const si = Math.floor(bi / 10)
    const sec = this.secs.get(si)
    if (sec) {
      sec.out += out
      sec.dur += dur
      if (start < sec.minStart) sec.minStart = start
    } else this.secs.set(si, { out, dur, minStart: start })
    if (b.slots) {
      const off = end - bi * BLOCK_MS
      const s = b.slots.get(off)
      if (s) {
        s.out += out
        s.dur += dur
        if (start < s.minStart) s.minStart = start
      } else b.slots.set(off, { out, dur, minStart: start })
    }
    if (end > this.maxEnd) {
      this.maxEnd = end
      this.maintain()
    }
  }

  private removeSlot(end: number, out: number, dur: number): void {
    const bi = Math.floor(end / BLOCK_MS)
    const b = this.blocks.get(bi)
    if (!b) return
    b.out -= out
    b.dur -= dur
    const si = Math.floor(bi / 10)
    const sec = this.secs.get(si)
    if (b.slots) {
      const off = end - bi * BLOCK_MS
      const s = b.slots.get(off)
      if (s) {
        s.out -= out
        s.dur -= dur
        if (s.out <= 0 && s.dur <= 0) b.slots.delete(off)
      }
      b.minStart = Number.POSITIVE_INFINITY
      for (const x of b.slots.values()) if (x.minStart < b.minStart) b.minStart = x.minStart
      if (b.slots.size === 0) this.blocks.delete(bi)
    } else if (b.out <= 0 && b.dur <= 0) this.blocks.delete(bi)
    if (sec) {
      // Rebuild the second from its (at most ten) blocks.
      sec.out = 0
      sec.dur = 0
      sec.minStart = Number.POSITIVE_INFINITY
      let any = false
      for (let k = si * 10; k < si * 10 + 10; k++) {
        const x = this.blocks.get(k)
        if (!x) continue
        any = true
        sec.out += x.out
        sec.dur += x.dur
        if (x.minStart < sec.minStart) sec.minStart = x.minStart
      }
      if (!any) this.secs.delete(si)
    }
    if (end >= this.maxEnd) {
      this.maxEnd = 0
      for (const [k, x] of this.blocks) {
        const top = x.slots && x.slots.size ? k * BLOCK_MS + Math.max(...x.slots.keys()) : k * BLOCK_MS + BLOCK_MS - 1
        if (top > this.maxEnd) this.maxEnd = top
      }
    }
  }

  /** Drops blocks past the 120 s horizon and slot detail no window boundary can reach again. */
  private maintain(): void {
    const horizon = Math.floor((this.maxEnd - ACTIVE_MS) / BLOCK_MS) - 1
    const compact = Math.floor((this.maxEnd - SLOT_KEEP_MS) / BLOCK_MS)
    if (compact - this.compactedTo < 10) return
    this.compactedTo = compact
    for (const [k, b] of this.blocks) {
      if (k < horizon) this.blocks.delete(k)
      else if (k < compact) b.slots = null
    }
    for (const k of this.secs.keys()) if (k * 10 + 9 < horizon) this.secs.delete(k)
  }

  private memo<T>(key: string, compute: () => T): T {
    if (this.cacheVersion !== this.version) {
      this.cache.clear()
      this.cacheVersion = this.version
    }
    const hit = this.cache.get(key)
    if (hit !== undefined) return hit as T
    const v = compute()
    if (this.cache.size > 16) this.cache.clear()
    this.cache.set(key, v)
    return v
  }

  /** Output, step time and earliest start of steps that ended in `[at − windowMs, at]`. */
  window(at: number, now: number, windowMs = AGG_WINDOW_MS): Win {
    // A few fixed cache slots (no key strings): snapshots ask for the same windows repeatedly.
    for (const c of this.wcache) if (c.v === this.version && c.at === at && c.now === now && c.w === windowMs) return c.r
    const r = this.computeWindow(at, now, windowMs)
    const slot = this.wcache[this.wnext]
    this.wnext = (this.wnext + 1) % this.wcache.length
    slot.v = this.version
    slot.at = at
    slot.now = now
    slot.w = windowMs
    slot.r = r
    return r
  }

  private computeWindow(at: number, now: number, windowMs: number): Win {
    {
      const lo = at - windowMs
      const hi = Math.min(at, now + 2_000)
      const r: Win = { out: 0, dur: 0, minStart: Number.POSITIVE_INFINITY, count: 0 }
      if (hi < lo || this.blocks.size === 0) return r
      const loB = Math.floor(lo / BLOCK_MS)
      const hiB = Math.floor(hi / BLOCK_MS)
      const take = (x: Slot) => {
        r.out += x.out
        r.dur += x.dur
        if (x.minStart < r.minStart) r.minStart = x.minStart
        r.count++
      }
      const partial = (bi: number, b: Block) => {
        if (!b.slots) {
          // No slot detail (older than any live window boundary): judge the block by its range.
          if (bi * BLOCK_MS >= lo && bi * BLOCK_MS + BLOCK_MS - 1 <= hi) take(b)
          return
        }
        for (const [off, s] of b.slots) {
          const t = bi * BLOCK_MS + off
          if (t >= lo && t <= hi) take(s)
        }
      }
      if (hiB - loB > 20) {
        // Edges at slot detail, then whole blocks up to a second boundary, whole seconds, blocks.
        const lb = this.blocks.get(loB)
        if (lb) partial(loB, lb)
        let bi = loB + 1
        while (bi < hiB && bi % 10 !== 0) {
          const b = this.blocks.get(bi++)
          if (b) take(b)
        }
        while (bi + 10 <= hiB) {
          const sec = this.secs.get(bi / 10)
          if (sec) take(sec)
          bi += 10
        }
        while (bi < hiB) {
          const b = this.blocks.get(bi++)
          if (b) take(b)
        }
        const hb = this.blocks.get(hiB)
        if (hb) partial(hiB, hb)
      } else if (hiB - loB + 1 <= this.blocks.size) {
        for (let bi = loB; bi <= hiB; bi++) {
          const b = this.blocks.get(bi)
          if (!b) continue
          if (bi === loB || bi === hiB) partial(bi, b)
          else take(b)
        }
      } else {
        for (const [bi, b] of this.blocks) {
          if (bi < loB || bi > hiB) continue
          if (bi === loB || bi === hiB) partial(bi, b)
          else take(b)
        }
      }
      return r
    }
  }

  /** Stream speed: Σ out / max(0.5 s, Σ step time) over the last 30 s; null if none. */
  speed(now: number): number | null {
    const w = this.window(now, now, STREAM_WINDOW_MS)
    return w.count ? w.out / Math.max(0.5, w.dur / 1000) : null
  }

  /** Output per 5 s bucket over the last 120 s (block resolution; refreshed at most every 250 ms). */
  liveSpark(now: number): number[] {
    const q = Math.floor(now / 250) * 250
    return this.memo('s' + q, () => {
      const out = new Array<number>(SPARK_BUCKETS).fill(0)
      const start = q - SPARK_BUCKETS * SPARK_BUCKET_MS
      for (const [bi, b] of this.blocks) {
        const t = bi * BLOCK_MS + BLOCK_MS - 1
        if (t <= start || bi * BLOCK_MS > q) continue
        out[Math.min(SPARK_BUCKETS - 1, Math.max(0, Math.floor((Math.min(t, q) - start) / SPARK_BUCKET_MS)))] += b.out
      }
      return out
    })
  }

  // ---- steps and peak -----------------------------------------------------------------------

  private addStep(e: TrackedEvent, now: number): void {
    const r = this.ring
    if (r.length >= STEP_RING && e.tEndMs <= r[0].tEndMs) {
      this.finalize(e, now) // older than every kept step: only its peak remains
      return
    }
    let i = r.length
    while (i > 0 && r[i - 1].tEndMs > e.tEndMs) i--
    r.splice(i, 0, e)
    if (r.length > STEP_RING) this.finalize(r.shift() as TrackedEvent, now)
  }

  private finalize(e: TrackedEvent, now: number): void {
    const p = stepPeakRate(e, now)
    if (p !== null && (this.peakFinal === null || p > this.peakFinal)) this.peakFinal = p
  }

  /** The newest steps still valid at `now`, by end time. */
  steps(now: number): RateEvent[] {
    return this.ring.filter((e) => isRateValid(e, now))
  }

  peak(now: number): number | null {
    let best = this.peakFinal
    for (const e of this.ring) {
      const r = stepPeakRate(e, now)
      if (r !== null && (best === null || r > best)) best = r
    }
    return best
  }

  // ---- turns --------------------------------------------------------------------------------

  private addSegment(start: number, end: number, out: number, dur: number, n: number): void {
    const merged: Segment = { minStart: start, lastEnd: end, out, dur, n }
    const keep: Segment[] = []
    for (const s of this.segments) {
      if (connects(s, merged.minStart, merged.lastEnd)) {
        merged.minStart = Math.min(merged.minStart, s.minStart)
        merged.lastEnd = Math.max(merged.lastEnd, s.lastEnd)
        merged.out += s.out
        merged.dur += s.dur
        merged.n += s.n
      } else keep.push(s)
    }
    // A merge can bridge two kept segments; settle until stable (≤ 32 segments).
    let again = true
    while (again) {
      again = false
      for (let i = 0; i < keep.length; i++)
        if (connects(keep[i], merged.minStart, merged.lastEnd)) {
          const s = keep.splice(i, 1)[0]
          merged.minStart = Math.min(merged.minStart, s.minStart)
          merged.lastEnd = Math.max(merged.lastEnd, s.lastEnd)
          merged.out += s.out
          merged.dur += s.dur
          merged.n += s.n
          again = true
          break
        }
    }
    keep.push(merged)
    keep.sort((a, b) => a.lastEnd - b.lastEnd)
    this.segments = keep.length > MAX_SEGMENTS ? keep.slice(-MAX_SEGMENTS) : keep
  }

  private removeSegment(end: number, out: number, dur: number): void {
    const s = this.segments.find((x) => end >= x.minStart && end <= x.lastEnd)
    if (!s) return
    s.out -= out
    s.dur -= dur
    s.n--
    if (s.n <= 0) this.segments.splice(this.segments.indexOf(s), 1)
  }

  /** This stream's segments (for cross-stream turns). */
  turnSegments(): readonly Segment[] {
    return this.segments
  }

  turn(): Turn | null {
    return scopeTurn([this])
  }

  lastTurnSpeed(): number | null {
    return turnRate(this.turn())
  }

  // ---- checkpoint ---------------------------------------------------------------------------

  /**
   * A compact, exact-enough checkpoint: 1 ms entries only for the blocks a live window edge cuts
   * (at the save-time clock), 100 ms block totals for the rest of the last 40 s, 1 s totals beyond.
   * Turn segments, the finalized peak and the newest (still amendable) steps travel separately.
   */
  toCheckpoint(now: number): RatesCheckpoint {
    const edges = new Set<number>()
    for (const at of [now, this.maxEnd, now - AGG_WINDOW_MS, now - STREAM_WINDOW_MS, this.maxEnd - AGG_WINDOW_MS]) edges.add(Math.floor(at / BLOCK_MS))
    const blockFloor = Math.floor((this.maxEnd - CHECKPOINT_BLOCK_MS) / BLOCK_MS)
    const w: number[][] = []
    const wb: number[][] = []
    const secs = new Map<number, number[]>()
    for (const [bi, b] of this.blocks) {
      if (b.slots && edges.has(bi)) {
        for (const [off, x] of b.slots) w.push([bi * BLOCK_MS + off, x.out, x.dur, x.minStart])
      } else if (bi >= blockFloor) {
        // Relative times keep it small: start as ms before the block, latest end as offset in it.
        wb.push([bi, b.out, b.dur, bi * BLOCK_MS - b.minStart, this.blockTop(bi, b) - bi * BLOCK_MS])
      } else {
        const si = Math.floor(bi / 10)
        const a = secs.get(si)
        if (a) {
          a[1] += b.out
          a[2] += b.dur
          a[3] = Math.min(a[3], b.minStart)
        } else secs.set(si, [si, b.out, b.dur, b.minStart])
      }
    }
    const t = this.turn()
    return {
      w: w.length ? w : undefined,
      wb: wb.length ? wb.sort((a, b) => a[0] - b[0]) : undefined,
      ws: secs.size ? [...secs.values()].sort((a, b) => a[0] - b[0]) : undefined,
      turn: t ? [t.out, t.durMs, t.startMs, t.endMs] : undefined,
      segs: this.segments.length ? this.segments.map((g) => [g.minStart, g.lastEnd, g.out, g.dur, g.n]) : undefined,
      peak: this.peak(now) ?? undefined,
      peakFinal: this.peakFinal ?? 0,
      steps: this.ring.length ? this.ring.map((e) => [e.tStartMs, e.tEndMs, e.out, e.coarse ? 1 : 0]) : undefined
    }
  }

  /** The latest end inside a block (exact with slots, else the block's last millisecond). */
  private blockTop(bi: number, b: Block): number {
    if (b.slots && b.slots.size) {
      let top = 0
      for (const off of b.slots.keys()) if (off > top) top = off
      return bi * BLOCK_MS + top
    }
    return bi * BLOCK_MS + BLOCK_MS - 1
  }

  /** Adds a block's totals without slot detail (restored history). */
  private addBlockTotals(bi: number, out: number, dur: number, minStart: number, top: number): void {
    const b = this.blocks.get(bi)
    if (b) {
      b.out += out
      b.dur += dur
      if (minStart < b.minStart) b.minStart = minStart
      b.slots = null
    } else this.blocks.set(bi, { out, dur, minStart, slots: null })
    const si = Math.floor(bi / 10)
    const sec = this.secs.get(si)
    if (sec) {
      sec.out += out
      sec.dur += dur
      if (minStart < sec.minStart) sec.minStart = minStart
    } else this.secs.set(si, { out, dur, minStart })
    if (top > this.maxEnd) {
      this.maxEnd = top
      this.maintain()
    }
  }

  restore(cp: RatesCheckpoint | undefined): void {
    if (!cp) return
    const nums = (row: unknown): number[] | null => {
      if (!Array.isArray(row)) return null
      const out = row.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN))
      return out.some(Number.isNaN) ? null : out
    }
    const rows = (v: unknown, cap: number) => (Array.isArray(v) ? v.slice(0, cap) : [])
    for (const row of rows(cp.ws, 2_000)) {
      const r = nums(row)
      if (r && r.length >= 4) this.addBlockTotals(r[0] * 10 + 9, r[1], r[2], r[3], r[0] * 10 * BLOCK_MS + 10 * BLOCK_MS - 1)
    }
    for (const row of rows(cp.wb, 2_000)) {
      const r = nums(row)
      if (r && r.length >= 5) this.addBlockTotals(r[0], r[1], r[2], r[0] * BLOCK_MS - r[3], r[0] * BLOCK_MS + r[4])
    }
    for (const row of rows(cp.w, 20_000)) {
      const r = nums(row)
      if (r && r.length >= 4) this.addSlot(r[0], r[1], r[2], r[3])
    }
    const segs = Array.isArray(cp.segs) ? cp.segs.map(nums).filter((r): r is number[] => r !== null && r.length >= 5) : []
    if (segs.length) {
      this.segments = segs.slice(-MAX_SEGMENTS).map((r) => ({ minStart: r[0], lastEnd: r[1], out: r[2], dur: r[3], n: Math.max(1, r[4]) }))
      this.segments.sort((a, b) => a.lastEnd - b.lastEnd)
    } else {
      // A turn summary alone, including the previous `[out, durMs, endMs]` shape.
      const t = nums(cp.turn)
      if (t && t.length >= 4) this.segments = [{ minStart: t[2], lastEnd: t[3], out: t[0], dur: t[1], n: 1 }]
      else if (t && t.length === 3 && t[1] > 0) this.segments = [{ minStart: t[2] - t[1], lastEnd: t[2], out: t[0], dur: t[1], n: 1 }]
    }
    // With the newest steps saved alongside, only the finalized peak is fixed history (those steps
    // can still be amended). A checkpoint without steps (previous format) keeps its whole peak.
    const hasSteps = Array.isArray(cp.steps)
    const fixed = hasSteps && typeof cp.peakFinal === 'number' ? cp.peakFinal : cp.peak
    if (typeof fixed === 'number' && Number.isFinite(fixed) && fixed > 0) this.peakFinal = fixed
    for (const row of Array.isArray(cp.steps) ? cp.steps.slice(-STEP_RING) : []) {
      const r = nums(row)
      if (!r || r.length < 3) continue
      const e: TrackedEvent = { tStartMs: r[0], tEndMs: r[1], out: r[2], coarse: r[3] === 1, counted: true, phase: 0 }
      let i = this.ring.length
      while (i > 0 && this.ring[i - 1].tEndMs > e.tEndMs) i--
      this.ring.splice(i, 0, e)
    }
    this.version++
  }
}

function turnRate(t: Turn | null): number | null {
  return t && t.durMs > 0 ? t.out / Math.max(0.5, t.durMs / 1000) : null
}

/**
 * The scope's last turn: segments of every stream, newest first, joined while each one's last end is
 * within 5 minutes of the earliest start taken so far (the raw reference's backward walk).
 */
export function scopeTurn(states: readonly StreamRates[]): Turn | null {
  const all: Segment[] = []
  for (const s of states) for (const g of s.turnSegments()) if (g.n > 0 && g.dur >= 0) all.push(g)
  if (!all.length) return null
  all.sort((a, b) => b.lastEnd - a.lastEnd)
  const first = all[0]
  const acc: Turn = { out: first.out, durMs: first.dur, startMs: first.minStart, endMs: first.lastEnd }
  for (let i = 1; i < all.length; i++) {
    const g = all[i]
    if (g.lastEnd < acc.startMs - TURN_GAP_MS) break
    acc.out += g.out
    acc.durMs += g.dur
    if (g.minStart < acc.startMs) acc.startMs = g.minStart
  }
  return acc
}

function windowRate(states: readonly StreamRates[], at: number, now: number): { tps: number; count: number } {
  let out = 0
  let count = 0
  let minStart = Number.POSITIVE_INFINITY
  for (const s of states) {
    const w = s.window(at, now)
    out += w.out
    count += w.count
    if (w.minStart < minStart) minStart = w.minStart
  }
  if (!count) return { tps: 0, count: 0 }
  const span = at - minStart
  const denom = span < AGG_WINDOW_MS ? Math.max(1, span / 1000) : AGG_WINDOW_MS / 1000
  return { tps: out / denom, count }
}

/** `computeRates` over bucketed stream states (same semantics as rates.ts on raw steps). */
export function computeStreamRates(states: readonly StreamRates[], nowMs: number, workingCount: number, workingSinceMs: number | null): RateResult {
  const win = windowRate(states, nowMs, nowMs)
  let peak: number | null = null
  let latestEnd = 0
  for (const s of states) {
    const p = s.peak(nowMs)
    if (p !== null && (peak === null || p > peak)) peak = p
    if (s.maxEnd > latestEnd && s.maxEnd <= nowMs + 2_000) latestEnd = s.maxEnd
  }
  const lastTurnTps = turnRate(scopeTurn(states))
  const sums = new Array<number>(SPARK_BUCKETS).fill(0)
  let live = false
  for (const s of states) {
    const b = s.liveSpark(nowMs)
    for (let i = 0; i < SPARK_BUCKETS; i++) {
      sums[i] += b[i]
      if (b[i] > 0) live = true
    }
  }
  let spark = ''
  let sparkKind: RateResult['sparkKind'] = 'none'
  if (live) {
    spark = glyphs(sums)
    sparkKind = 'live-120s'
  } else {
    const steps: RateEvent[] = []
    for (const s of states) for (const e of s.steps(nowMs)) steps.push(e)
    if (steps.length) {
      steps.sort((a, b) => a.tEndMs - b.tEndMs)
      const rates = steps.slice(-SPARK_BUCKETS).map((e) => e.out / Math.max(0.5, (e.tEndMs - e.tStartMs) / 1000))
      while (rates.length < SPARK_BUCKETS) rates.unshift(0)
      spark = glyphs(rates)
      sparkKind = 'turn-steps'
    }
  }
  const base = { live: win.count > 0 ? win.tps : 0, peak, lastTurnTps, spark, sparkKind }
  const hasLatest = latestEnd > 0
  if (workingCount > 0) {
    const since = workingSinceMs
    const genSince = hasLatest && (since === null || latestEnd >= since) ? latestEnd : since
    if (win.count > 0) return { ...base, mode: 'LIVE', tps: win.tps, generatingSinceMs: genSince }
    const recent = hasLatest && ((since !== null && latestEnd >= since) || nowMs - latestEnd <= HOLD_RECENT_MS)
    if (recent) {
      const held = windowRate(states, latestEnd, nowMs)
      return { ...base, mode: 'LIVE', tps: held.count > 0 ? held.tps : null, generatingSinceMs: genSince }
    }
    return { ...base, mode: 'LIVE', tps: null, generatingSinceMs: genSince }
  }
  if (hasLatest || lastTurnTps !== null) return { ...base, mode: 'LAST_TURN', tps: lastTurnTps, generatingSinceMs: null }
  return { ...base, mode: 'IDLE', tps: null, generatingSinceMs: null }
}

/** Ratio-of-sums speed over several streams' 30 s windows; null if none. */
export function combinedSpeed(states: readonly StreamRates[], now: number): number | null {
  let out = 0
  let dur = 0
  let any = false
  for (const s of states) {
    const w = s.window(now, now, STREAM_WINDOW_MS)
    if (!w.count) continue
    any = true
    out += w.out
    dur += w.dur
  }
  return any ? out / Math.max(0.5, dur / 1000) : null
}
