// Needle-first raw-byte incremental scanner.
//
// Byte rules (see docs/PRODUCT_SPEC.md §3.1):
//  1. Needles and line boundaries (0x0A) are searched on raw Buffer bytes only. 0x0A never occurs
//     inside a UTF-8 multibyte sequence and every needle is ASCII, so no decoder is needed.
//  2. The sink only ever receives a complete line whose start and end are both confirmed; it may
//     decode `buf.toString('utf8', start, end)` and nothing wider.
//  3. `committed` always sits one byte past a 0x0A (or at 0). Bytes after the last newline stay
//     uncommitted; `searchedUpTo` remembers how far they were searched so a slow writer never
//     causes a quadratic rescan.
//
// Chunks overlap by `maxNeedle - 1` bytes so a needle split across a chunk boundary is still
// found. Lines are never assembled by concatenation: a matched line that leaves the chunk is read
// once, by position, into a reusable right-sized buffer. Lines over 4 MiB are skipped undecoded.

export const MAX_LINE_BYTES = 4 * 1024 * 1024
export const LIVE_CHUNK_BYTES = 64 * 1024
export const BACKFILL_CHUNK_BYTES = 256 * 1024

const NL = 0x0a

/** Reads up to `len` bytes at absolute `pos` into `buf[off..]`; returns bytes read (0 at EOF). */
export type ReadAt = (buf: Buffer, off: number, len: number, pos: number) => number

export type ScanCursor = {
  /** One past the last consumed 0x0A; every byte before it is done. */
  committed: number
  /** Needles have been searched (and every hit handled) up to here. */
  searchedUpTo: number
  /** Start of an unterminated line that holds a hit, or -1. Its 0x0A is searched from `searchedUpTo`. */
  pendingStart: number
  pendingNeedle: number
  /** The pending line already exceeds the cap; it will be skipped when it ends. */
  pendingOversize: boolean
  /** The pending line's newline when already found (its copy was deferred to the next slice), else -1. */
  pendingEnd: number
  /**
   * A backward line-start search that ran out of budget: it has searched `[backPos, backFrom)` and
   * found no newline. -1 when none is in progress.
   */
  backPos: number
  backFrom: number
  /** `[committed, nlFreeTo)` holds no newline (known from a finished backward search), or -1. */
  nlFreeTo: number
  nlFreeAt: number
}

/** Receives one complete matched line `[start, end)` (newline excluded) inside `buf`. */
export type LineSink = (buf: Buffer, start: number, end: number, needle: number) => void

export type ScanResult = {
  bytesRead: number
  lines: number
  skippedOversize: number
  /** False when `maxBytes` stopped the scan before `end`. */
  done: boolean
}

export function newCursor(offset = 0): ScanCursor {
  return {
    committed: offset,
    searchedUpTo: offset,
    pendingStart: -1,
    pendingNeedle: 0,
    pendingOversize: false,
    pendingEnd: -1,
    backPos: -1,
    backFrom: -1,
    nlFreeTo: -1,
    nlFreeAt: -1
  }
}

/**
 * Last 0x0A in `view[0..upto)`, or -1. Probes the final 512 bytes directly (one call on normal
 * lines), then steps backward in 4 KiB windows using forward `indexOf` (~10x faster on huge lines).
 */
export function lastNewline(view: Buffer, upto = view.length): number {
  let end = Math.min(upto, view.length)
  if (end <= 0) return -1
  const tailStart = end > 512 ? end - 512 : 0
  const quick = view.subarray(tailStart, end).lastIndexOf(NL)
  if (quick >= 0 || tailStart === 0) return quick >= 0 ? tailStart + quick : -1
  end = tailStart
  while (end > 0) {
    const start = end > 4096 ? end - 4096 : 0
    const sub = view.subarray(start, end)
    let last = -1
    for (let i = sub.indexOf(NL); i >= 0; i = sub.indexOf(NL, i + 1)) last = i
    if (last >= 0) return start + last
    end = start
  }
  return -1
}

export class NeedleScanner {
  readonly needles: readonly Buffer[]
  readonly maxNeedle: number
  private readonly chunk: Buffer
  private readonly aux: Buffer
  private lineBuf: Buffer | null = null
  private readonly next: number[]

  constructor(needles: readonly string[], chunkBytes = LIVE_CHUNK_BYTES) {
    if (needles.length === 0) throw new Error('NeedleScanner needs at least one needle')
    this.needles = needles.map((n) => {
      const b = Buffer.from(n, 'utf8')
      if (b.includes(NL)) throw new Error('needles must not contain a newline')
      return b
    })
    this.maxNeedle = Math.max(...this.needles.map((b) => b.length))
    this.chunk = Buffer.allocUnsafe(Math.max(chunkBytes, this.maxNeedle * 2))
    this.aux = Buffer.allocUnsafe(64 * 1024)
    this.next = new Array<number>(this.needles.length).fill(-2)
  }

  /** Drops the large line buffer (kept between scans for reuse). */
  release(): void {
    this.lineBuf = null
  }

  /**
   * Scans `[cursor, end)`. Calls `sink` once per complete line that contains any needle (the
   * earliest needle in the line is reported). Stops early, with the cursor ready to resume, once
   * `maxBytes` have been read (newline searches and oversize skips included, overshooting by at most
   * one chunk) or once `performance.now()` passes `deadline` after a line.
   */
  scan(
    read: ReadAt,
    cur: ScanCursor,
    end: number,
    sink: LineSink,
    maxBytes = Number.POSITIVE_INFINITY,
    deadline = Number.POSITIVE_INFINITY
  ): ScanResult {
    const res: ScanResult = { bytesRead: 0, lines: 0, skippedOversize: 0, done: true }
    try {
      this.scanInner(read, cur, end, sink, maxBytes, deadline, res)
    } finally {
      // Keep a modest line buffer between scans; drop a large one so it does not stay resident.
      if (this.lineBuf !== null && this.lineBuf.length > 1024 * 1024) this.lineBuf = null
    }
    return res
  }

  private scanInner(read: ReadAt, cur: ScanCursor, end: number, sink: LineSink, maxBytes: number, deadline: number, res: ScanResult): void {
    if (end <= cur.committed) return
    const timed = deadline !== Number.POSITIVE_INFINITY

    // 0. Resume a backward line-start search that ran out of budget in an earlier slice.
    if (cur.backPos >= 0) {
      const r = this.findBackward(read, cur.backFrom, cur.backPos, cur.committed, res, maxBytes, deadline)
      if (r === -2) {
        cur.backPos = this.backStopped
        res.done = false
        return
      }
      const from = cur.backFrom
      cur.backPos = -1
      cur.backFrom = -1
      if (r >= 0) {
        // Every byte before `r` was searched with no hit left, so the line start can be committed;
        // `[r, from)` is known to hold no newline, so the hit's line starts at `r`.
        cur.committed = r
        cur.nlFreeAt = r
        cur.nlFreeTo = from
      }
    }

    // 1. Finish a pending unterminated hit line: look for its newline only past what was searched.
    if (cur.pendingStart >= 0) {
      const known = cur.pendingEnd >= 0 && cur.pendingEnd < end
      const nl = known ? cur.pendingEnd : this.findForward(read, Math.max(cur.searchedUpTo, cur.pendingStart), end, res, maxBytes, deadline)
      if (nl < 0) {
        cur.searchedUpTo = nl === -2 ? this.searched : end
        if (cur.searchedUpTo - cur.pendingStart > MAX_LINE_BYTES) cur.pendingOversize = true
        if (nl === -2) res.done = false
        return
      }
      if (cur.pendingOversize || nl - cur.pendingStart > MAX_LINE_BYTES) res.skippedOversize++
      else this.emitOutside(read, cur.pendingStart, nl, cur.pendingNeedle, sink, res)
      cur.committed = nl + 1
      cur.searchedUpTo = nl + 1
      cur.pendingStart = -1
      cur.pendingOversize = false
      cur.pendingEnd = -1
      if (timed && performance.now() > deadline && nl + 1 < end) {
        res.done = false
        return
      }
    }

    const overlap = this.maxNeedle - 1
    const needles = this.needles
    const next = this.next
    let pos = Math.max(cur.committed, cur.searchedUpTo)

    outer: while (pos < end) {
      if (res.bytesRead >= maxBytes || (timed && performance.now() > deadline)) {
        res.done = false
        return
      }
      const chunkStart = Math.max(cur.committed, pos - overlap)
      const want = Math.min(this.chunk.length, end - chunkStart)
      const n = want > 0 ? read(this.chunk, 0, want, chunkStart) : 0
      if (n <= 0) return
      res.bytesRead += n
      const view = this.chunk.subarray(0, n)
      const chunkEnd = chunkStart + n
      for (let i = 0; i < next.length; i++) next[i] = -2
      let from = 0

      for (;;) {
        // Earliest needle at or after `from`, reusing cached positions that are still ahead.
        let best = -1
        let bestNeedle = 0
        for (let i = 0; i < needles.length; i++) {
          let p = next[i]
          if (p !== -1 && p < from) {
            p = view.indexOf(needles[i], from)
            next[i] = p
          }
          if (p >= 0 && (best < 0 || p < best)) {
            best = p
            bestNeedle = i
          }
        }
        if (best < 0) break

        // Line start: last newline before the hit, never earlier than `committed`.
        // When `from > 0`, `from - 1` is already a newline, so short gaps need no subarray allocation.
        let lineStart: number
        const rs = best <= 0 ? -1 : best - from <= 2048 ? view.lastIndexOf(NL, best - 1) : lastNewline(view, best)
        if (rs >= 0) lineStart = chunkStart + rs + 1
        else if (chunkStart <= cur.committed) lineStart = cur.committed
        else if (cur.nlFreeAt === cur.committed && cur.nlFreeTo >= chunkStart) lineStart = cur.committed
        else {
          lineStart = this.findBackward(read, chunkStart, chunkStart, cur.committed, res, maxBytes, deadline)
          if (lineStart === -2) {
            // Out of budget while looking for this line's start: resume there next slice. Nothing
            // past `committed` is consumed; the chunk is searched again from the same place.
            cur.backFrom = chunkStart
            cur.backPos = this.backStopped
            res.done = false
            return
          }
        }

        // Line end: first newline after the needle.
        const re = view.indexOf(NL, best + needles[bestNeedle].length)
        const nl = re >= 0 ? chunkStart + re : this.findForward(read, chunkEnd, end, res, maxBytes, deadline)
        if (nl < 0) {
          // EOF (-1) or the byte budget (-2) before the newline: this line stays pending.
          const start = lineStart >= 0 ? lineStart : cur.committed
          const searched = nl === -2 ? this.searched : end
          cur.committed = start
          cur.pendingStart = start
          cur.pendingNeedle = bestNeedle
          cur.pendingOversize = lineStart < 0 || searched - start > MAX_LINE_BYTES
          cur.searchedUpTo = searched
          cur.pendingEnd = -1
          if (nl === -2) res.done = false
          return
        }
        if (lineStart < 0 || nl - lineStart > MAX_LINE_BYTES) {
          res.skippedOversize++
        } else if (lineStart >= chunkStart && nl <= chunkEnd) {
          sink(view, lineStart - chunkStart, nl - chunkStart, bestNeedle)
          res.lines++
        } else if (res.bytesRead > 0 && (res.bytesRead + (nl - lineStart) > maxBytes || (timed && performance.now() > deadline))) {
          // Copying this line would overrun the slice: keep it pending with its end known and copy
          // it first thing next slice (no byte is searched twice).
          cur.committed = lineStart
          cur.pendingStart = lineStart
          cur.pendingNeedle = bestNeedle
          cur.pendingOversize = false
          cur.pendingEnd = nl
          cur.searchedUpTo = nl
          res.done = false
          return
        } else {
          this.emitOutside(read, lineStart, nl, bestNeedle, sink, res)
        }
        cur.committed = nl + 1
        if (timed && nl + 1 < end && performance.now() > deadline) {
          cur.searchedUpTo = nl + 1
          res.done = false
          return
        }
        if (nl + 1 >= chunkEnd) {
          pos = nl + 1
          cur.searchedUpTo = pos
          continue outer
        }
        from = nl + 1 - chunkStart
      }

      // No more hits in this chunk: commit through its last newline.
      const lastNl = lastNewline(view)
      if (lastNl >= 0 && chunkStart + lastNl + 1 > cur.committed) cur.committed = chunkStart + lastNl + 1
      pos = chunkEnd
      cur.searchedUpTo = Math.max(cur.committed, chunkEnd - overlap)
    }
  }

  /** Reads `[start, nl)` into the reusable line buffer and hands it to the sink. */
  private emitOutside(read: ReadAt, start: number, nl: number, needle: number, sink: LineSink, res: ScanResult): void {
    const len = nl - start
    if (this.lineBuf === null || this.lineBuf.length < len) {
      const size = Math.min(MAX_LINE_BYTES, Math.max(len, 256 * 1024, (this.lineBuf?.length ?? 0) * 2))
      this.lineBuf = Buffer.allocUnsafe(size)
    }
    let got = 0
    while (got < len) {
      const r = read(this.lineBuf, got, len - got, start + got)
      if (r <= 0) break
      got += r
    }
    res.bytesRead += got
    if (got !== len) return // file shrank under us; the caller's next stat will reset
    sink(this.lineBuf, 0, len, needle)
    res.lines++
  }

  /** Where the last budget-stopped `findForward` stopped searching. */
  private searched = 0

  /**
   * Absolute offset of the first 0x0A in `[from, end)`; -1 when `end` was reached without one;
   * -2 when the byte budget or the deadline ran out first (`searched` then holds how far it got).
   */
  private findForward(
    read: ReadAt,
    from: number,
    end: number,
    res: ScanResult,
    maxBytes = Number.POSITIVE_INFINITY,
    deadline = Number.POSITIVE_INFINITY
  ): number {
    const aux = this.aux
    const timed = deadline !== Number.POSITIVE_INFINITY
    let p = from
    while (p < end) {
      if (res.bytesRead >= maxBytes || (timed && performance.now() > deadline)) {
        this.searched = p
        return -2
      }
      const n = read(aux, 0, Math.min(aux.length, end - p), p)
      if (n <= 0) return -1
      res.bytesRead += n
      const i = aux.subarray(0, n).indexOf(NL)
      if (i >= 0) return p + i
      p += n
    }
    return -1
  }

  /** Where the last budget-stopped `findBackward` stopped (searched down to, exclusive of below). */
  private backStopped = 0

  /**
   * Line start for a hit whose line began before `from`: one past the last 0x0A in `[floor, hi)`
   * (`[hi, from)` is already known to hold none), or `floor`. Returns -1 when the line already
   * exceeds the cap, -2 when the byte budget or the deadline ran out (`backStopped` holds `hi`).
   */
  private findBackward(
    read: ReadAt,
    from: number,
    hi: number,
    floor: number,
    res: ScanResult,
    maxBytes = Number.POSITIVE_INFINITY,
    deadline = Number.POSITIVE_INFINITY
  ): number {
    const aux = this.aux
    const timed = deadline !== Number.POSITIVE_INFINITY
    while (hi > floor) {
      if (from - hi > MAX_LINE_BYTES) return -1
      if (res.bytesRead >= maxBytes || (timed && performance.now() > deadline)) {
        this.backStopped = hi
        return -2
      }
      const lo = Math.max(floor, hi - aux.length)
      const n = read(aux, 0, hi - lo, lo)
      if (n <= 0) return floor
      res.bytesRead += n
      const i = lastNewline(aux.subarray(0, n))
      if (i >= 0) return lo + i + 1
      hi = lo
    }
    return floor
  }
}

/** Absolute offset one past the first 0x0A at or after `from` (bounded by `end`), or -1. */
export function alignToNextLine(read: ReadAt, from: number, end: number): number {
  if (from <= 0) return 0
  const aux = Buffer.allocUnsafe(64 * 1024)
  // The byte before `from` may itself be the newline that starts a line at `from`.
  let p = from - 1
  while (p < end) {
    const n = read(aux, 0, Math.min(aux.length, end - p), p)
    if (n <= 0) return -1
    const i = aux.subarray(0, n).indexOf(NL)
    if (i >= 0) return p + i + 1
    p += n
  }
  return -1
}

/** FNV-1a (32-bit) over the first `min(64, size)` bytes: a cheap rotation fingerprint. */
export function headDigest(read: ReadAt, size: number): string {
  return prefixDigest(read, Math.min(64, size))
}

/** FNV-1a over the first `len` bytes, as `hash:bytesRead`. */
export function prefixDigest(read: ReadAt, len: number): string {
  if (len <= 0) return '0'
  const b = Buffer.allocUnsafe(len)
  const n = read(b, 0, len, 0)
  return fnv1a(b, 0, Math.max(0, n)).toString(16) + ':' + Math.max(0, n)
}

export function fnv1a(buf: Uint8Array, start: number, end: number): number {
  let h = 0x811c9dc5
  for (let i = start; i < end; i++) {
    h ^= buf[i]
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** A 52-bit-ish string hash (two FNV variants), for compact dedupe sets. */
export function hashString(s: string): number {
  let h1 = 0x811c9dc5
  let h2 = 0x9747b28c
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ c, 0x5bd1e995)
    h2 ^= h2 >>> 15
  }
  return (h1 >>> 0) * 0x100000 + ((h2 >>> 0) & 0xfffff)
}
