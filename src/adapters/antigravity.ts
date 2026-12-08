// Antigravity (agy) conversations Orca runs: <ORCA_USER_DATA_PATH>/agy-sessions/<appDir>/brain/
// <conversationId>/.system_generated/logs/transcript.jsonl (plain JSONL from step 0; `chunks/` is
// internal compressed storage and is never read).
//
// - Steps are `{"step_index":N,...,"created_at":"...Z"}` lines with 1-second timestamps.
//   `PLANNER_RESPONSE` steps carry usage: `input_tokens` is already uncached (inFresh) and
//   `cache_read_tokens` is cacheRead (verified, spec §1 ?6).
// - A planner step's `created_at` is when it started; the next step's `created_at` is when it
//   ended. Durations are floored at 1 s and every step is `coarse`.
// - Discovery: brain directories joined with `agents.list` session ids (lock-free); otherwise a
//   short read-only `node:sqlite` query of conversation_summaries.db, gated by DB/-wal mtime and
//   at most once per 10 s. Never `immutable=1`.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalPath, fileIdentity, isInsideAny } from '../paths.ts'
import {
  addBuckets,
  findAsciiField,
  indexWithin,
  n,
  parseTs,
  startsWithBytes,
  zeroBuckets,
  type Adapter,
  type Buckets,
  type ParserCheckpoint,
  type ParserOptions,
  type StepSink,
  type StreamParser
} from './types.ts'

export const AGY_PLANNER_NEEDLE = '"type":"PLANNER_RESPONSE"'
export const AGY_STEP_NEEDLE = '{"step_index":'
const PLANNER = Buffer.from(AGY_PLANNER_NEEDLE)
const STEP = Buffer.from(AGY_STEP_NEEDLE)
const CREATED = Buffer.from('"created_at":"')
const MIN_STEP_MS = 1000
/** A finished planner step with no following line yet is closed after this long without growth. */
const PENDING_CLOSE_MS = 5000
/** Ranges of step indices; ascending appends are O(1). 10,000 contiguous steps cost one range. */
export class StepRanges {
  private ranges: [number, number][] = []
  add(n: number): void {
    const r = this.ranges
    const last = r[r.length - 1]
    if (last && n >= last[0]) {
      if (n <= last[1]) return
      if (n === last[1] + 1) last[1] = n
      else if (r.length < MAX_RANGES) r.push([n, n])
      return
    }
    if (this.has(n) || r.length >= MAX_RANGES) return
    let i = 0
    while (i < r.length && r[i][1] < n) i++
    if (i < r.length && r[i][0] === n + 1) r[i][0] = n
    else if (i > 0 && r[i - 1][1] === n - 1) r[i - 1][1] = n
    else r.splice(i, 0, [n, n])
  }
  has(n: number): boolean {
    const r = this.ranges
    let lo = 0
    let hi = r.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (n < r[mid][0]) hi = mid - 1
      else if (n > r[mid][1]) lo = mid + 1
      else return true
    }
    return false
  }
  clear(): void {
    this.ranges = []
  }
  get size(): number {
    return this.ranges.length
  }
}
const MAX_RANGES = 4096

type PlannerLine = {
  step_index?: unknown
  model?: unknown
  input_tokens?: unknown
  cache_read_tokens?: unknown
  output_tokens?: unknown
}

type Pending = { tStart: number; out: number; seenAt: number }

export class AntigravityParser implements StreamParser {
  readonly agent = 'antigravity' as const
  model = ''
  contextTokens = 0
  contextWindow = 0
  rateLimitPct: number | null = null
  lastEventMs = 0
  parseErrors = 0
  unrecognized = 0
  producer = ''
  maxStep = -1
  /** First steps a tail parser counted: its backfill must not count them again at the attach point. */
  readonly boundarySteps = new StepRanges()
  private readonly partner: AntigravityParser | null
  private readonly phase: 'tail' | 'backfill'
  private readonly sum: Buckets
  private pending: Pending | null = null
  private readonly sink: StepSink

  constructor(opts: ParserOptions) {
    this.sink = opts.sink
    this.phase = opts.phase
    this.partner = opts.partner instanceof AntigravityParser ? opts.partner : null
    this.sum = opts.baseTotals ? { ...opts.baseTotals } : zeroBuckets()
    const last = opts.checkpoint?.lastStepIdx
    if (typeof last === 'number' && Number.isSafeInteger(last)) this.maxStep = last
  }

  private isCounted(step: number): boolean {
    return step <= this.maxStep || (this.partner !== null && this.partner.boundarySteps.has(step))
  }

  totals(): Buckets {
    return { ...this.sum }
  }

  onLine(buf: Buffer, start: number, end: number): void {
    if (!startsWithBytes(buf, start, end, STEP)) {
      // A planner needle inside some other structure: not a step line.
      this.unrecognized++
      return
    }
    // Every step line: read only its ASCII step index and timestamp, never its text.
    const ts = parseTs(findAsciiField(buf, start, end, CREATED, 40))
    if (this.pending && Number.isFinite(ts)) this.closePending(ts)
    const head = Math.min(end, start + 160)
    if (indexWithin(buf, PLANNER, start, head) < 0) return
    // Cheap skip of an already-counted integer step before decoding the line.
    const prefix = readInt(buf, start + STEP.length, end)
    if (prefix !== null && prefix.int && this.isCounted(prefix.value)) return
    let obj: PlannerLine
    try {
      obj = JSON.parse(buf.toString('utf8', start, end)) as PlannerLine
    } catch {
      this.parseErrors++
      return
    }
    const rawStep = obj.step_index
    if (typeof rawStep !== 'number' || !Number.isSafeInteger(rawStep) || rawStep < 0) {
      this.unrecognized++
      return
    }
    if (this.isCounted(rawStep)) return
    this.maxStep = rawStep
    if (this.phase === 'tail') this.boundarySteps.add(rawStep)
    const b: Buckets = {
      inFresh: n(obj.input_tokens),
      cacheRead: n(obj.cache_read_tokens),
      cacheWrite: 0,
      out: n(obj.output_tokens),
      think: 0
    }
    addBuckets(this.sum, b)
    if (typeof obj.model === 'string' && obj.model) this.model = obj.model.slice(0, 64)
    this.contextTokens = b.inFresh + b.cacheRead
    if (Number.isFinite(ts)) {
      this.pending = { tStart: ts, out: b.out, seenAt: Date.now() }
      if (ts > this.lastEventMs) this.lastEventMs = ts
    }
  }

  private closePending(endTs: number): void {
    const p = this.pending
    if (!p) return
    this.pending = null
    const tEnd = Math.max(p.tStart + MIN_STEP_MS, Math.min(endTs, p.tStart + 600_000))
    this.sink.push({ tStartMs: p.tStart, tEndMs: tEnd, out: p.out, coarse: true })
    if (tEnd > this.lastEventMs) this.lastEventMs = tEnd
  }

  /** The last planner step of a quiet file ends no later than the file's last write. */
  flushPending(nowMs: number, fileMtimeMs: number): void {
    const p = this.pending
    if (!p || nowMs - p.seenAt < PENDING_CLOSE_MS) return
    this.closePending(Number.isFinite(fileMtimeMs) && fileMtimeMs > 0 ? fileMtimeMs : p.tStart + MIN_STEP_MS)
  }

  /** Closes a pending step at once (end of a backfill). */
  closeNow(): void {
    const p = this.pending
    if (p) this.closePending(p.tStart + MIN_STEP_MS)
  }

  checkpoint(): ParserCheckpoint {
    return { lastStepIdx: this.maxStep }
  }
}

/** The digits after `{"step_index":`; `int` is true only when a `,` or `}` follows them. */
function readInt(buf: Buffer, at: number, end: number): { value: number; int: boolean } | null {
  let v = 0
  let i = at
  for (; i < end && i < at + 15; i++) {
    const c = buf[i]
    if (c < 0x30 || c > 0x39) break
    v = v * 10 + (c - 0x30)
  }
  if (i === at) return null
  return { value: v, int: i < end && (buf[i] === 0x2c || buf[i] === 0x7d) }
}

export const antigravityAdapter: Adapter = {
  agent: 'antigravity',
  needles: [AGY_PLANNER_NEEDLE, AGY_STEP_NEEDLE],
  createParser: (opts) => new AntigravityParser(opts),
  combine: (bf, tail) => addBuckets(bf.totals(), tail.totals()),
  finish(tail, bf) {
    if (!(tail instanceof AntigravityParser)) return
    if (bf instanceof AntigravityParser) {
      if (bf.maxStep > tail.maxStep) tail.maxStep = bf.maxStep
      if (!tail.model && bf.model) tail.model = bf.model
      if (bf.lastEventMs > tail.lastEventMs) tail.lastEventMs = bf.lastEventMs
    }
    tail.boundarySteps.clear()
  }
}

// ---------------------------------------------------------------------------------------------
// Discovery

export type AgyConversation = {
  id: string
  parent: string | null
  title: string
  /** Normalized workspace paths the conversation lists. */
  paths: string[]
  lastModified: number
}

type SqliteStatement = { all(...params: unknown[]): unknown[] }
type SqliteDb = { exec(sql: string): void; prepare(sql: string): SqliteStatement; close(): void }
type SqliteModule = { DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => SqliteDb }

let sqliteModule: SqliteModule | null | undefined
function loadSqlite(): SqliteModule | null {
  if (sqliteModule !== undefined) return sqliteModule
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule
    sqliteModule = (getBuiltin ? (getBuiltin('node:sqlite') as SqliteModule | undefined) : undefined) ?? null
  } catch {
    sqliteModule = null
  }
  return sqliteModule
}

const realpathCache = new Map<string, string>()
export function normalizePath(p: string): string {
  const hit = realpathCache.get(p)
  if (hit !== undefined) return hit
  let r = p
  try {
    r = fs.realpathSync(p)
  } catch {
    r = path.resolve(p)
  }
  r = r.replace(/\/+$/, '') || '/'
  if (realpathCache.size > 512) realpathCache.clear()
  realpathCache.set(p, r)
  return r
}

function uriToPath(uri: string): string | null {
  try {
    return uri.startsWith('file:') ? fileURLToPath(uri) : path.isAbsolute(uri) ? uri : null
  } catch {
    return null
  }
}

type DbState = { mtimeKey: string; queriedAt: number; rows: AgyConversation[] }

/** Index of Antigravity conversations under `<orca>/agy-sessions`. All reads are short and read-only. */
export class AgyIndex {
  private appDirs: string[] = []
  private appDirsMtime = -1
  private readonly brainMtime = new Map<string, number>()
  private readonly brain = new Map<string, Map<string, string>>()
  private readonly dbs = new Map<string, DbState>()
  dbErrors = 0
  dbQueries = 0

  private readonly allow: (p: string) => boolean
  constructor(
    readonly root: string,
    allow?: (p: string) => boolean
  ) {
    this.allow = allow ?? ((p) => isInsideAny(p, [root]))
  }

  private refreshAppDirs(): void {
    let st: fs.Stats
    try {
      if (!this.allow(this.root)) throw new Error('outside the readable roots')
      st = fs.statSync(this.root)
    } catch {
      this.appDirs = []
      return
    }
    if (st.mtimeMs === this.appDirsMtime) return
    this.appDirsMtime = st.mtimeMs
    try {
      this.appDirs = fs
        .readdirSync(this.root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => path.join(this.root, d.name))
    } catch {
      this.appDirs = []
    }
  }

  /** conversationId -> transcript path, from `readdir` of each `brain/` (re-read on dir mtime change). */
  brainConversations(): Map<string, string> {
    this.refreshAppDirs()
    const out = new Map<string, string>()
    for (const app of this.appDirs) {
      const brainDir = path.join(app, 'brain')
      if (!this.allow(brainDir)) continue
      let mt = -1
      try {
        mt = fs.statSync(brainDir).mtimeMs
      } catch {
        continue
      }
      let ids = this.brain.get(brainDir)
      if (!ids || this.brainMtime.get(brainDir) !== mt) {
        ids = new Map()
        try {
          for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
            if (!d.isDirectory()) continue
            ids.set(d.name, path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl'))
          }
        } catch {
          /* unreadable: keep empty */
        }
        this.brain.set(brainDir, ids)
        this.brainMtime.set(brainDir, mt)
      }
      for (const [id, p] of ids) out.set(id, p)
    }
    return out
  }

  /**
   * Conversations from every app dir's `conversation_summaries.db`, re-queried only when the DB or
   * its `-wal` changed, at most once per 10 s per DB. On any error (e.g. SQLITE_BUSY) the previous
   * rows stay.
   */
  conversations(nowMs: number): AgyConversation[] {
    this.refreshAppDirs()
    const all: AgyConversation[] = []
    for (const app of this.appDirs) {
      const dbPath = path.join(app, 'conversation_summaries.db')
      // The DB (and any symlink to it) must resolve inside the agy-sessions root.
      if (!this.allow(dbPath)) continue
      let key: string
      try {
        const st = fs.statSync(dbPath)
        let wal = 0
        try {
          wal = fs.statSync(dbPath + '-wal').mtimeMs
        } catch {
          /* no WAL file */
        }
        key = `${st.mtimeMs}:${st.size}:${wal}`
      } catch {
        continue
      }
      let state = this.dbs.get(dbPath)
      if (!state || (state.mtimeKey !== key && nowMs - state.queriedAt >= 10_000)) {
        const rows = this.query(dbPath)
        state = { mtimeKey: rows ? key : (state?.mtimeKey ?? ''), queriedAt: nowMs, rows: rows ?? state?.rows ?? [] }
        this.dbs.set(dbPath, state)
      }
      for (const r of state.rows) all.push(r)
    }
    return all
  }

  private query(dbPath: string): AgyConversation[] | null {
    const mod = loadSqlite()
    if (!mod) return null
    let db: SqliteDb | null = null
    try {
      this.dbQueries++
      // Open the resolved physical file and confirm it is still the same object afterwards.
      const real = canonicalPath(dbPath, false)
      const before = real === null ? null : fileIdentity(real)
      if (real === null || before === null || !this.allow(real)) throw new Error('database not readable here')
      db = new mod.DatabaseSync(real, { readOnly: true })
      if (fileIdentity(real) !== before) throw new Error('database replaced while opening')
      db.exec('PRAGMA busy_timeout = 0')
      const rows = db
        .prepare(
          'SELECT conversation_id, parent_conversation_id, workspace_uris, title, last_modified_time FROM conversation_summaries'
        )
        .all() as Record<string, unknown>[]
      const out: AgyConversation[] = []
      for (const r of rows.slice(0, 2000)) {
        const id = typeof r.conversation_id === 'string' ? r.conversation_id : null
        if (!id) continue
        const paths: string[] = []
        if (typeof r.workspace_uris === 'string' && r.workspace_uris.startsWith('[')) {
          try {
            const uris = JSON.parse(r.workspace_uris) as unknown
            if (Array.isArray(uris))
              for (const u of uris.slice(0, 8)) {
                const p = typeof u === 'string' ? uriToPath(u) : null
                if (p) paths.push(normalizePath(p))
              }
          } catch {
            /* malformed list */
          }
        }
        const lm = r.last_modified_time
        out.push({
          id,
          parent: typeof r.parent_conversation_id === 'string' && r.parent_conversation_id ? r.parent_conversation_id : null,
          title: typeof r.title === 'string' ? r.title.slice(0, 64) : '',
          paths,
          lastModified: typeof lm === 'number' ? lm : typeof lm === 'string' ? Date.parse(lm) || 0 : 0
        })
      }
      return out
    } catch {
      this.dbErrors++
      return null
    } finally {
      try {
        db?.close()
      } catch {
        /* already closed */
      }
    }
  }
}

/** Conversations whose workspace list names `wsPath` (or a folder inside it), plus their subagents. */
export function conversationsForWorkspace(rows: readonly AgyConversation[], wsPath: string): AgyConversation[] {
  const root = normalizePath(wsPath)
  const inside = (p: string) => p === root || p.startsWith(root + '/')
  const hits = new Set<string>()
  for (const r of rows) if (r.paths.some(inside)) hits.add(r.id)
  // Subagents: children of matched conversations (two levels is enough in practice).
  for (let depth = 0; depth < 2; depth++)
    for (const r of rows) if (r.parent && hits.has(r.parent)) hits.add(r.id)
  return rows.filter((r) => hits.has(r.id))
}
