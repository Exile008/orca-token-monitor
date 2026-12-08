// Claude Code transcripts: ~/.claude/projects/<slug>/<sessionId>.jsonl and
// <slug>/<sessionId>/subagents/agent-*.jsonl.
//
// - Usage lines: `type === 'assistant'` with `message.usage`. `toolUseResult.usage` on `user` lines
//   is a second copy of a subagent's total and is ignored.
// - One message is written once per content block with the same `message.id` and the same (or a
//   growing) usage: count delta-on-max per id (64 ids per file, last 8 in the checkpoint), and guard
//   ids across files of a workspace (forks, resumes).
// - A `{"type":"api-request", ..., "timestamp"}` line precedes most assistant messages: it is the
//   step's start time. Without it the step falls back to the previous step's end and is `coarse`.

import {
  addBuckets,
  findAsciiField,
  n,
  parseTs,
  startsWithBytes,
  zeroBuckets,
  type Adapter,
  type Buckets,
  type DedupeGuard,
  type ParserCheckpoint,
  type ParserOptions,
  type StepSink,
  type StreamParser,
  type UsageEvent
} from './types.ts'
import { hashString } from '../scanner.ts'

export const CLAUDE_USAGE_NEEDLE = '"usage":{"input_tokens":'
export const CLAUDE_API_REQUEST_NEEDLE = '{"type":"api-request"'
const API_REQ = Buffer.from(CLAUDE_API_REQUEST_NEEDLE)
const TS_KEY = Buffer.from('"timestamp":"')

const MAX_IDS = 64
const BOUNDARY_IDS = 16
const CHECKPOINT_IDS = 8
const MAX_STEP_MS = 600_000

type Counted = Buckets & { ev: UsageEvent | null }

type AssistantLine = {
  type?: unknown
  timestamp?: unknown
  requestId?: unknown
  uuid?: unknown
  message?: {
    id?: unknown
    model?: unknown
    usage?: {
      input_tokens?: unknown
      cache_read_input_tokens?: unknown
      cache_creation_input_tokens?: unknown
      output_tokens?: unknown
      output_tokens_details?: { thinking_tokens?: unknown } | null
    } | null
  } | null
}

export class ClaudeParser implements StreamParser {
  readonly agent = 'claude' as const
  model = ''
  contextTokens = 0
  contextWindow = 0
  rateLimitPct: number | null = null
  lastEventMs = 0
  parseErrors = 0
  unrecognized = 0
  duplicates = 0
  producer = ''
  private readonly sum: Buckets
  private readonly ids = new Map<string, Counted>()
  /** First ids seen by a tail parser: the backfill reconciles against them at the attach point. */
  readonly boundary = new Map<string, Counted>()
  private pendingReqTs = Number.NaN
  private lastEnd = 0
  private readonly restored: UsageEvent[] = []
  private readonly sink: StepSink
  private readonly partner: ClaudeParser | null
  private readonly guard: DedupeGuard | null
  private readonly ownerId: number
  private readonly phase: 'tail' | 'backfill'

  constructor(opts: ParserOptions) {
    this.sink = opts.sink
    this.partner = opts.partner instanceof ClaudeParser ? opts.partner : null
    this.guard = opts.guard ?? null
    this.ownerId = opts.ownerId
    this.phase = opts.phase
    this.sum = opts.baseTotals ? { ...opts.baseTotals } : zeroBuckets()
    for (const row of opts.checkpoint?.lastMsgs ?? []) {
      if (!Array.isArray(row) || typeof row[0] !== 'string') continue
      // Optional rate step of the message: `[tStart, tEnd, out, coarse, counted]` after the buckets.
      let ev: UsageEvent | null = null
      const t = row.slice(6, 11)
      if (t.length === 5 && t.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        const [ts, te, out, coarse, counted] = t as number[]
        ev = { tStartMs: ts, tEndMs: te, out, coarse: coarse === 1, counted: counted === 1, phase: 0 }
        this.restored.push(ev)
        if (te > this.lastEnd) this.lastEnd = te
      }
      this.ids.set(row[0], { inFresh: n(row[1]), cacheRead: n(row[2]), cacheWrite: n(row[3]), out: n(row[4]), think: n(row[5]), ev })
    }
  }

  /** Rate steps restored with the checkpoint's last message ids. */
  restoredEvents(): UsageEvent[] {
    return this.restored
  }

  totals(): Buckets {
    return { ...this.sum }
  }

  onLine(buf: Buffer, start: number, end: number): void {
    if (startsWithBytes(buf, start, end, API_REQ)) {
      // Only the ASCII timestamp is read from a request line; its body is never decoded.
      const ts = parseTs(findAsciiField(buf, start, end, TS_KEY, 40))
      if (Number.isFinite(ts)) this.pendingReqTs = ts
      return
    }
    let obj: AssistantLine
    try {
      obj = JSON.parse(buf.toString('utf8', start, end)) as AssistantLine
    } catch {
      this.parseErrors++
      return
    }
    if (obj === null || typeof obj !== 'object') {
      this.unrecognized++
      return
    }
    if (obj.type !== 'assistant') return // e.g. a user line carrying toolUseResult.usage
    const ver = (obj as { version?: unknown }).version
    if (typeof ver === 'string' && ver) this.producer = ver.slice(0, 32)
    const msg = obj.message
    const u = msg?.usage
    if (!msg || !u || typeof u !== 'object') {
      this.unrecognized++
      return
    }
    const id =
      typeof msg.id === 'string' ? msg.id : typeof obj.requestId === 'string' ? obj.requestId : typeof obj.uuid === 'string' ? obj.uuid : ''
    const b: Buckets = {
      inFresh: n(u.input_tokens),
      cacheRead: n(u.cache_read_input_tokens),
      cacheWrite: n(u.cache_creation_input_tokens),
      out: n(u.output_tokens),
      think: n(u.output_tokens_details?.thinking_tokens)
    }
    const ts = parseTs(obj.timestamp)
    if (typeof msg.model === 'string' && msg.model && !msg.model.startsWith('<')) this.model = msg.model.slice(0, 64)
    this.contextTokens = b.inFresh + b.cacheRead + b.cacheWrite

    if (id && this.guard && !this.guard.claim(hashString(id), this.ownerId)) {
      this.duplicates++
      return
    }

    const prev = id ? (this.ids.get(id) ?? this.partner?.boundary.get(id)) : undefined
    if (prev) {
      const d: Buckets = {
        inFresh: Math.max(0, b.inFresh - prev.inFresh),
        cacheRead: Math.max(0, b.cacheRead - prev.cacheRead),
        cacheWrite: Math.max(0, b.cacheWrite - prev.cacheWrite),
        out: Math.max(0, b.out - prev.out),
        think: Math.max(0, b.think - prev.think)
      }
      addBuckets(this.sum, d)
      prev.inFresh += d.inFresh
      prev.cacheRead += d.cacheRead
      prev.cacheWrite += d.cacheWrite
      prev.out += d.out
      prev.think += d.think
      if (prev.ev) {
        const oldEnd = prev.ev.tEndMs
        const oldOut = prev.ev.out
        prev.ev.out += d.out
        if (Number.isFinite(ts) && ts > prev.ev.tEndMs) prev.ev.tEndMs = ts
        if (prev.ev.tEndMs > this.lastEnd) this.lastEnd = prev.ev.tEndMs
        if (prev.ev.out !== oldOut || prev.ev.tEndMs !== oldEnd) this.sink.amend?.(prev.ev, oldEnd, oldOut)
      }
      if (Number.isFinite(ts) && ts > this.lastEventMs) this.lastEventMs = ts
      this.pendingReqTs = Number.NaN
      return
    }

    addBuckets(this.sum, b)
    let ev: UsageEvent | null = null
    if (Number.isFinite(ts)) {
      const req = this.pendingReqTs
      let tStart: number
      let coarse = false
      // An explicit request time is used as is, even when the interval is invalid: rates.ts then
      // keeps the tokens out of every rate window. Only a missing request falls back (coarse).
      if (Number.isFinite(req)) tStart = req
      else {
        tStart = this.lastEnd > 0 && this.lastEnd <= ts && ts - this.lastEnd <= MAX_STEP_MS ? this.lastEnd : ts
        coarse = true
      }
      ev = { tStartMs: tStart, tEndMs: ts, out: b.out, coarse }
      this.sink.push(ev)
      if (ts > this.lastEnd) this.lastEnd = ts
      if (ts > this.lastEventMs) this.lastEventMs = ts
    }
    this.pendingReqTs = Number.NaN
    if (id) {
      const entry: Counted = { ...b, ev }
      this.ids.set(id, entry)
      if (this.ids.size > MAX_IDS) {
        const first = this.ids.keys().next()
        if (!first.done) this.ids.delete(first.value)
      }
      if (this.phase === 'tail' && this.boundary.size < BOUNDARY_IDS) this.boundary.set(id, entry)
    }
  }

  flushPending(): void {}

  checkpoint(): ParserCheckpoint {
    const rows: (string | number)[][] = []
    const all = [...this.ids.entries()]
    for (const [id, c] of all.slice(-CHECKPOINT_IDS)) {
      const row: (string | number)[] = [id, c.inFresh, c.cacheRead, c.cacheWrite, c.out, c.think]
      const e = c.ev
      if (e) row.push(e.tStartMs, e.tEndMs, e.out, e.coarse ? 1 : 0, e.counted ? 1 : 0)
      rows.push(row)
    }
    return { lastMsgs: rows }
  }

  /** Message ids this parser has counted, with what was counted (bounded to the last 64). */
  countedIds(): IterableIterator<[string, Buckets]> {
    return this.ids.entries()
  }

  /** Records `b` as already counted for `id` (checkpoint recovery); totals do not change. */
  seedCounted(id: string, b: Buckets): void {
    this.ids.set(id, { inFresh: b.inFresh, cacheRead: b.cacheRead, cacheWrite: b.cacheWrite, out: b.out, think: b.think, ev: null })
    if (this.ids.size > MAX_IDS) {
      const first = this.ids.keys().next()
      if (!first.done) this.ids.delete(first.value)
    }
  }

  /**
   * The backfill met the tail: adopt the backfill's counted ids the tail has not seen (older, so
   * inserted first), keeping the newest 64. The checkpoint then carries the true end-of-file state
   * even when the tail region held no usage at all.
   */
  adoptFrom(bf: ClaudeParser): void {
    const merged = new Map<string, Counted>()
    for (const [id, c] of bf.ids) if (!this.ids.has(id)) merged.set(id, c)
    for (const [id, c] of this.ids) merged.set(id, c)
    const extra = merged.size - MAX_IDS
    let i = 0
    this.ids.clear()
    for (const [id, c] of merged) if (i++ >= extra) this.ids.set(id, c)
    if (!this.model && bf.model) this.model = bf.model
    if (!this.producer && bf.producer) this.producer = bf.producer
    if (!this.contextTokens && bf.contextTokens) this.contextTokens = bf.contextTokens
    if (bf.lastEventMs > this.lastEventMs) this.lastEventMs = bf.lastEventMs
  }

  /** Drops the attach-boundary map once the backfill has met it. */
  clearBoundary(): void {
    this.boundary.clear()
  }
}

export const claudeAdapter: Adapter = {
  agent: 'claude',
  needles: [CLAUDE_USAGE_NEEDLE, CLAUDE_API_REQUEST_NEEDLE],
  createParser: (opts) => new ClaudeParser(opts),
  combine(bf, tail) {
    return addBuckets(bf.totals(), tail.totals())
  },
  finish(tail, bf) {
    if (!(tail instanceof ClaudeParser)) return
    if (bf instanceof ClaudeParser) tail.adoptFrom(bf)
    tail.clearBoundary()
  }
}

/**
 * Claude's project-folder slug for a path: every character that is not ASCII alphanumeric becomes
 * `-`. Non-ASCII folders collide (V19), so this is only a fast path; files are resolved by session id.
 */
export function claudeSlug(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, '-')
}
