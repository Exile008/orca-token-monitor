// Workspace -> session -> transcript resolution, the read-only FD pool, per-file tailing with
// attach-at-EOF + time-sliced backfill, and compact checkpoints.
//
// I/O policy (enforced here and by tests): files are opened read-only (`'r'`) and only under the
// Claude projects root, the Codex sessions root and Orca's user-data folder. Nothing read from a
// transcript is kept except token counts, model ids and timestamps.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { NeedleScanner, BACKFILL_CHUNK_BYTES, LIVE_CHUNK_BYTES, alignToNextLine, headDigest, newCursor, prefixDigest, type ReadAt, type ScanCursor } from './scanner.ts'
import { ClaudeParser, claudeAdapter, claudeSlug } from './adapters/claude.ts'
import { codexAdapter, codexIdFromName, CodexParser } from './adapters/codex.ts'
import { AgyIndex, antigravityAdapter } from './adapters/antigravity.ts'
import { DedupeGuard, fromTuple, toTuple, zeroBuckets, type Adapter, type AgentKind, type Buckets, type ParserCheckpoint, type StreamParser, type UsageEvent } from './adapters/types.ts'
import { StreamRates, type RatesCheckpoint } from './streamrates.ts'
import { canonicalPath, isInsideAny, openWithin, pathKey, pathWithin, relInside } from './paths.ts'

// ---------------------------------------------------------------------------------------------
// Roots and the read policy

export type Roots = {
  home: string
  claudeProjects: string
  codexSessions: string[]
  orcaData: string
  agySessions: string
}

/** Orca's user-data folder when the host does not name it: per-platform Electron `userData`. */
export function defaultOrcaData(home: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca')
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'orca')
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca')
}

export function defaultRoots(env: Record<string, string | undefined> = process.env): Roots {
  const home = env.HOME || env.USERPROFILE || os.homedir()
  const orcaData = env.ORCA_USER_DATA_PATH || defaultOrcaData(home, env)
  return {
    home,
    claudeProjects: path.join(home, '.claude', 'projects'),
    codexSessions: [path.join(home, '.codex', 'sessions'), path.join(orcaData, 'codex-runtime-home', 'sessions')],
    orcaData,
    agySessions: path.join(orcaData, 'agy-sessions')
  }
}

/**
 * True when `p` lies physically under one of the readable roots (Claude projects, Codex sessions,
 * Orca's user data). Roots and target are resolved with `realpathSync`, so a symlink that leads out
 * of a root is refused, and containment is checked at path-segment boundaries.
 */
export function isAllowedPath(p: string, roots: Roots): boolean {
  return isInsideAny(p, trustedRoots(roots))
}

/**
 * The physical top-level roots only. A Codex sessions folder inside Orca's data folder is covered by
 * that root and is not trusted on its own (a symlink there cannot widen the policy).
 */
export function trustedRoots(roots: Roots): string[] {
  const orca = path.resolve(roots.orcaData)
  const codex = roots.codexSessions.filter((c) => {
    const rel = path.relative(orca, path.resolve(c))
    return !relInside(rel)
  })
  return [roots.claudeProjects, ...codex, roots.orcaData]
}

// ---------------------------------------------------------------------------------------------
// FD pool: at most 16 read-only descriptors, least-recently-grown evicted.

type PoolEntry = { fd: number; lastGrowth: number; lastUse: number }

export class FdPool {
  private readonly open = new Map<string, PoolEntry>()
  opens = 0
  constructor(
    private readonly roots: Roots,
    readonly max = 16
  ) {}

  get size(): number {
    return this.open.size
  }

  acquire(p: string, now: number): number | null {
    const hit = this.open.get(p)
    if (hit) {
      hit.lastUse = now
      return hit.fd
    }
    if (this.open.size >= this.max) this.evict()
    const opened = openWithin(p, trustedRoots(this.roots))
    if (!opened) return null
    const fd = opened.fd
    this.opens++
    this.open.set(p, { fd, lastGrowth: now, lastUse: now })
    return fd
  }

  grew(p: string, now: number): void {
    const e = this.open.get(p)
    if (e) e.lastGrowth = now
  }

  private evict(): void {
    let victim: string | null = null
    let oldest = Number.POSITIVE_INFINITY
    for (const [p, e] of this.open)
      if (e.lastGrowth < oldest) {
        oldest = e.lastGrowth
        victim = p
      }
    if (victim) this.close(victim)
  }

  close(p: string): void {
    const e = this.open.get(p)
    if (!e) return
    this.open.delete(p)
    try {
      fs.closeSync(e.fd)
    } catch {
      /* already closed */
    }
  }

  closeIdle(now: number, idleMs: number): void {
    for (const [p, e] of [...this.open]) if (now - Math.max(e.lastGrowth, e.lastUse) > idleMs) this.close(p)
  }

  closeAll(): void {
    for (const p of [...this.open.keys()]) this.close(p)
  }
}

const readerFor =
  (fd: number): ReadAt =>
  (buf, off, len, pos) =>
    fs.readSync(fd, buf, off, len, pos)

// ---------------------------------------------------------------------------------------------
// Checkpoints

export type FileCheckpoint = ParserCheckpoint & {
  path: string
  ino: number
  headHash: string
  offset: number
  buckets: number[]
  /** Spec name: the last message ids (their counted usage is in `lastMsgs`). */
  lastMsgIds?: string[]
  model?: string
  contextTokens?: number
  contextWindow?: number
  rateLimitPct?: number
  lastEventMs?: number
  /** Last turn: `[outTokens, summedStepMs, startMs, endMs]`, so an idle reopen keeps LAST_TURN. */
  turn?: number[]
  /** Last turn's tok/s (informational; derived from `turn`). */
  turnTps?: number
  /** Best qualifying single-step tok/s seen in this file. */
  peak?: number
  /** Exact 1 ms window entries of the blocks a live-window edge cuts: `[tEnd, out, stepMs, minStart]`. */
  window?: number[][]
  /** 100 ms block totals of the last 40 s: `[blockIndex, out, stepMs, msBeforeBlockOfEarliestStart, latestEndOffset]`. */
  windowBlocks?: number[][]
  /** 1 s totals further back: `[secondIndex, out, stepMs, minStart]`. */
  windowSeconds?: number[][]
  /** Every merged turn segment (cross-stream turns need them all): `[minStart, lastEnd, out, stepMs, steps]`. */
  segments?: number[][]
  /** Best rate among steps that can no longer be amended (0 = none). */
  peakFinal?: number
  /** Last steps for the idle sparkline: `[tStart, tEnd, out, coarse]`. */
  steps?: number[][]
  /** Producer version seen in the transcript (bounded diagnostic), when it reports one. */
  producer?: string
  t: number
}

export const CHECKPOINT_KEY = 'checkpoints.v1'
export const CHECKPOINT_CAP = 96

export function parseCheckpoints(value: unknown): Map<string, FileCheckpoint> {
  const map = new Map<string, FileCheckpoint>()
  if (!Array.isArray(value)) return map
  for (const v of value) {
    if (!v || typeof v !== 'object') continue
    const c = v as Partial<FileCheckpoint>
    if (typeof c.path !== 'string' || typeof c.offset !== 'number' || typeof c.headHash !== 'string' || typeof c.ino !== 'number') continue
    map.set(c.path, { ...(c as FileCheckpoint), buckets: Array.isArray(c.buckets) ? c.buckets : [0, 0, 0, 0, 0], t: typeof c.t === 'number' ? c.t : 0 })
  }
  return map
}

// ---------------------------------------------------------------------------------------------
// Tracked transcript files

const ADAPTERS: Record<AgentKind, Adapter> = { claude: claudeAdapter, codex: codexAdapter, antigravity: antigravityAdapter }
export const COLD_SYNC_BYTES = 512 * 1024
export const ATTACH_TAIL_BYTES = 256 * 1024
export const BACKFILL_SLICE_BYTES = 8 * 1024 * 1024
/** Wall-clock budget of one backfill slice, under the 8 ms SLA. */
export const BACKFILL_SLICE_MS = 5.5

export type TrackedFile = {
  path: string
  agent: AgentKind
  sessionId: string
  /** Parent session for subagent streams. */
  parentSessionId: string | null
  ownerId: number
  cursor: ScanCursor
  tail: StreamParser
  /**
   * History still to read. With `ownsTail`, no line start was found near EOF (one huge unterminated
   * last line): the backfill reads to EOF and hands its cursor, pending line included, to the tail.
   */
  bf: {
    parser: StreamParser
    cursor: ScanCursor
    target: number
    ownsTail?: boolean
    /** Once the history is read: the replay of the tail's committed lines onto `parser`. */
    replay?: ScanCursor
  } | null
  /** The finished backfill parser, kept for `combine`. */
  bfDone: StreamParser | null
  /** Bucketed live windows, turn segments and peak (no raw event list is kept). */
  rates: StreamRates
  /** While a backfill runs: the history's own rate state, which becomes `rates` at the merge. */
  histRates: StreamRates | null
  /** Dedupe scope for Claude message ids (its project folder), or ''. */
  guardKey: string
  size: number
  mtimeMs: number
  ino: number
  headHash: string
  opened: boolean
  missing: boolean
  lastGrowthMs: number
  /** Last time the file grew after it was first read (an append seen live, never the attach read). */
  liveGrowthMs: number
  lastIdentityCheckMs: number
  skippedOversize: number
  lastSeenMs: number
  dirty: boolean
}

export function fileTotals(f: TrackedFile): Buckets {
  const adapter = ADAPTERS[f.agent]
  const bf = f.bf?.parser ?? f.bfDone
  return bf ? adapter.combine(bf, f.tail) : f.tail.totals()
}

export function fileDegraded(f: TrackedFile): boolean {
  const bf = f.bf?.parser ?? f.bfDone
  return f.skippedOversize > 0 || f.tail.parseErrors > 0 || f.tail.unrecognized > 0 || (bf !== null && (bf.parseErrors > 0 || bf.unrecognized > 0))
}

let nextOwnerId = 1
const nonNeg = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
const LAST_LINE_SEARCH_BYTES = 1024 * 1024

/** One past the last 0x0A before `size` (0 when there is none), or -1 beyond the search bound. */
function lastLineStart(read: ReadAt, size: number): number {
  const buf = Buffer.allocUnsafe(64 * 1024)
  let hi = size
  while (hi > 0) {
    if (size - hi > LAST_LINE_SEARCH_BYTES) return -1
    const lo = Math.max(0, hi - buf.length)
    const n = read(buf, 0, hi - lo, lo)
    if (n <= 0) return -1
    const i = buf.subarray(0, n).lastIndexOf(0x0a)
    if (i >= 0) return lo + i + 1
    hi = lo
  }
  return 0
}

// ---------------------------------------------------------------------------------------------
// Session-file indexes

type DirCache = { mtimeMs: number; names: string[] }

/** Directory names, re-read only when the folder's mtime changes; refused outside the roots. */
function listDir(dir: string, cache: Map<string, DirCache>, roots: Roots): string[] {
  if (!isAllowedPath(dir, roots)) {
    cache.delete(dir)
    return []
  }
  let st: fs.Stats
  try {
    st = fs.statSync(dir)
  } catch {
    cache.delete(dir)
    return []
  }
  const hit = cache.get(dir)
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.names
  let names: string[] = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    names = []
  }
  cache.set(dir, { mtimeMs: st.mtimeMs, names })
  if (cache.size > 2048) cache.clear()
  return names
}

/** Reads up to `max` bytes from the head of a file (read-only, closed at once). */
function readHead(p: string, roots: Roots, max: number): Buffer | null {
  const opened = openWithin(p, trustedRoots(roots))
  if (!opened) return null
  const fd = opened.fd
  try {
    const b = Buffer.allocUnsafe(max)
    const n = fs.readSync(fd, b, 0, max, 0)
    return b.subarray(0, n)
  } catch {
    return null
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      /* ignore */
    }
  }
}

/** The `cwd` of the first complete line that names one, or null. Only that line is decoded. */
export function firstCwd(head: Buffer): string | null {
  const key = Buffer.from('"cwd":"')
  let start = 0
  for (let i = 0; i < 8 && start < head.length; i++) {
    const nl = head.indexOf(0x0a, start)
    if (nl < 0) return null
    if (head.subarray(start, nl).indexOf(key) >= 0) {
      try {
        const o = JSON.parse(head.toString('utf8', start, nl)) as { cwd?: unknown }
        return typeof o.cwd === 'string' ? o.cwd : null
      } catch {
        return null
      }
    }
    start = nl + 1
  }
  return null
}

const BY_ID_CAP = 256

export class ClaudeIndex {
  private readonly dirs = new Map<string, DirCache>()
  private readonly byId = new Map<string, string>()
  private readonly misses = new Map<string, number>()
  constructor(private readonly roots: Roots) {}

  /** Remembers a hit; the index is a bounded LRU so files that come and go never accumulate. */
  private remember(sessionId: string, p: string): string {
    this.byId.delete(sessionId)
    this.byId.set(sessionId, p)
    if (this.byId.size > BY_ID_CAP) {
      const first = this.byId.keys().next()
      if (!first.done) this.byId.delete(first.value)
    }
    return p
  }

  find(sessionId: string, wsPath: string | null, now: number): string | null {
    if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return null
    const hit = this.byId.get(sessionId)
    if (hit !== undefined) {
      if (fs.existsSync(hit)) return this.remember(sessionId, hit)
      this.byId.delete(sessionId) // the file is gone: forget it
    }
    const roots = this.projectRoots(now)
    if (wsPath) {
      for (const root of roots) {
        const fast = path.join(root, claudeSlug(wsPath), sessionId + '.jsonl')
        if (fs.existsSync(fast)) return this.remember(sessionId, fast)
      }
    }
    const missAt = this.misses.get(sessionId)
    if (missAt !== undefined && now - missAt < 30_000) return null
    for (const root of roots)
      for (const d of listDir(root, this.dirs, this.roots)) {
        const p = path.join(root, d, sessionId + '.jsonl')
        if (fs.existsSync(p)) {
          this.misses.delete(sessionId)
          return this.remember(sessionId, p)
        }
      }
    this.misses.set(sessionId, now)
    if (this.misses.size > 512) this.misses.clear()
    return null
  }

  /** `<dir>/<sessionId>/subagents/agent-*.jsonl`, re-listed only when the folder's mtime changes. */
  subagents(mainPath: string, sessionId: string): string[] {
    const dir = path.join(path.dirname(mainPath), sessionId, 'subagents')
    return listDir(dir, this.dirs, this.roots)
      .filter((n) => n.startsWith('agent-') && n.endsWith('.jsonl'))
      .map((n) => path.join(dir, n))
  }

  /**
   * Sessions in the workspace's slug folder written to in the last `withinMs` that Orca has not
   * listed yet; each is confirmed by the `cwd` of its first line.
   */
  recentInWorkspace(wsPath: string, now: number, withinMs: number, max = 8): { sessionId: string; path: string }[] {
    const candidates: { sessionId: string; path: string; mtimeMs: number }[] = []
    const seen = new Set<string>()
    for (const root of this.projectRoots(now)) {
      const dir = path.join(root, claudeSlug(wsPath))
      for (const name of listDir(dir, this.dirs, this.roots)) {
        if (!name.endsWith('.jsonl') || seen.has(name)) continue
        const p = path.join(dir, name)
        let st: fs.Stats
        try {
          st = fs.statSync(p)
        } catch {
          continue
        }
        if (now - st.mtimeMs > withinMs) continue
        seen.add(name)
        candidates.push({ sessionId: name.slice(0, -6), path: p, mtimeMs: st.mtimeMs })
      }
    }
    // Newest first, so the cap keeps the conversations that matter.
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const out: { sessionId: string; path: string }[] = []
    for (const c of candidates) {
      const head = readHead(c.path, this.roots, 64 * 1024)
      const cwd = head ? firstCwd(head) : null
      if (!cwd || !pathWithin(cwd, wsPath)) continue
      out.push({ sessionId: c.sessionId, path: c.path })
      if (out.length >= max) break
    }
    return out
  }

  private profileRoots: { at: number; list: string[] } = { at: 0, list: [] }

  /**
   * The Claude projects folders to search: `~/.claude/projects`, then each Orca-managed Claude
   * account's (`<orcaData>/claude-profiles/<id>/home/projects`, used by Orca's chats, bots and
   * account switching) whose physical folder differs. Re-listed at most once a minute.
   */
  projectRoots(now: number): string[] {
    if (this.profileRoots.at && now - this.profileRoots.at < 60_000) return this.profileRoots.list
    const list = [this.roots.claudeProjects]
    const seen = new Set<string>()
    const main = canonicalPath(this.roots.claudeProjects, false)
    if (main) seen.add(pathKey(main))
    const base = path.join(this.roots.orcaData, 'claude-profiles')
    for (const id of listDir(base, this.dirs, this.roots).slice(0, 32)) {
      const p = path.join(base, id, 'home', 'projects')
      if (!isAllowedPath(p, this.roots)) continue
      let real: string | null = null
      try {
        if (fs.statSync(p).isDirectory()) real = canonicalPath(p, false)
      } catch {
        real = null
      }
      if (!real || seen.has(pathKey(real))) continue
      seen.add(pathKey(real))
      list.push(p)
    }
    this.profileRoots = { at: now, list }
    return list
  }
}

export class CodexIndex {
  private readonly dirs = new Map<string, DirCache>()
  private readonly byId = new Map<string, string>()
  /** Line-0 parent per rollout path, with the file identity it was read from. */
  private readonly parentOf = new Map<string, { parent: string | null; cwd: string | null; ino: number; mtimeMs: number }>()
  private readonly children = new Map<string, Set<string>>()
  /** Indexed rollout paths per day folder, so files that disappear are dropped from every map. */
  private readonly filesByDir = new Map<string, Map<string, string>>()
  private lastRefresh = 0
  private lastDeep = 0
  constructor(private readonly roots: Roots) {}

  /** Lists the most recent `days` day folders of each root, newest first. */
  private dayDirs(days: number): string[] {
    const out: string[] = []
    for (const root of this.roots.codexSessions) {
      const years = listDir(root, this.dirs, this.roots).filter((n) => /^\d{4}$/.test(n)).sort().reverse()
      let taken = 0
      for (const y of years) {
        const months = listDir(path.join(root, y), this.dirs, this.roots).filter((n) => /^\d{2}$/.test(n)).sort().reverse()
        for (const m of months) {
          const ds = listDir(path.join(root, y, m), this.dirs, this.roots).filter((n) => /^\d{2}$/.test(n)).sort().reverse()
          for (const d of ds) {
            if (taken >= days) break
            out.push(path.join(root, y, m, d))
            taken++
          }
          if (taken >= days) break
        }
        if (taken >= days) break
      }
    }
    return out
  }

  private indexDir(dir: string, readHeads: boolean): void {
    const prev = this.filesByDir.get(dir)
    const seen = new Map<string, string>()
    for (const name of listDir(dir, this.dirs, this.roots)) {
      if (!name.endsWith('.jsonl')) continue
      const id = codexIdFromName(name)
      if (!id) continue
      const p = path.join(dir, name)
      seen.set(p, id)
      this.byId.set(id, p)
      if (!readHeads) continue
      let st: fs.Stats
      try {
        st = fs.statSync(p)
      } catch {
        this.forgetParent(p)
        continue
      }
      const known = this.parentOf.get(p)
      if (known && known.ino === st.ino && known.mtimeMs === st.mtimeMs) continue
      // New or replaced file: drop any stale parent link and read line 0 again.
      this.forgetParent(p)
      const head = readHead(p, this.roots, 16 * 1024)
      let parent: string | null = null
      let cwd: string | null = null
      if (head) {
        const nl = head.indexOf(0x0a)
        const line0 = head.subarray(0, nl >= 0 ? nl : head.length)
        cwd = jsonStringAfter(line0, '"cwd":"')
        const key = Buffer.from('"parent_thread_id":"')
        const i = line0.indexOf(key)
        if (i >= 0) {
          const s = i + key.length
          const q = line0.indexOf(0x22, s)
          if (q > s && q - s <= 64) parent = line0.toString('latin1', s, q).toLowerCase()
        }
      }
      this.parentOf.set(p, { parent, cwd, ino: st.ino, mtimeMs: st.mtimeMs })
      if (parent && parent !== id) {
        let set = this.children.get(parent)
        if (!set) this.children.set(parent, (set = new Set()))
        set.add(p)
      }
    }
    if (prev) for (const [p, id] of prev) if (!seen.has(p)) this.forget(p, id)
    if (seen.size) this.filesByDir.set(dir, seen)
    else this.filesByDir.delete(dir)
  }

  /** Drops a rollout that is no longer on disk from every index. */
  private forget(p: string, id: string): void {
    if (this.byId.get(id) === p) this.byId.delete(id)
    this.forgetParent(p)
  }

  private forgetParent(p: string): void {
    const old = this.parentOf.get(p)
    if (!old) return
    this.parentOf.delete(p)
    if (old.parent) {
      const set = this.children.get(old.parent)
      set?.delete(p)
      if (set && set.size === 0) this.children.delete(old.parent)
    }
  }

  refresh(now: number, force = false): void {
    if (!force && now - this.lastRefresh < 10_000) return
    this.lastRefresh = now
    const listed = new Set(this.dayDirs(7))
    for (const d of listed) this.indexDir(d, true)
    // Folders indexed earlier but now outside the newest days are rechecked too (a listing is only
    // re-read when the folder's mtime changed), so removed files leave every map.
    for (const d of [...this.filesByDir.keys()]) if (!listed.has(d)) this.indexDir(d, false)
    if (this.byId.size > 20_000) this.byId.clear()
  }

  find(sessionId: string, now: number): string | null {
    const id = sessionId.toLowerCase()
    this.refresh(now)
    const hit = this.byId.get(id)
    if (hit) return hit
    if (now - this.lastDeep > 60_000) {
      this.lastDeep = now
      for (const d of this.dayDirs(400)) this.indexDir(d, false)
      return this.byId.get(id) ?? null
    }
    return null
  }

  subagents(sessionId: string): string[] {
    return [...(this.children.get(sessionId.toLowerCase()) ?? [])]
  }

  /**
   * Main rollouts (no parent) of the last seven day folders whose `session_meta` cwd is the
   * workspace or inside it and that were written in the last `withinMs`, newest first. This finds
   * Codex chats and bots Orca does not list (a bot's rollout can run for days).
   */
  recentInWorkspace(wsPath: string, now: number, withinMs: number, max = 8): { sessionId: string; path: string }[] {
    this.refresh(now)
    const out: { sessionId: string; path: string; mtimeMs: number }[] = []
    for (const [p, meta] of this.parentOf) {
      if (meta.parent || !meta.cwd || !pathWithin(meta.cwd, wsPath)) continue
      let mtimeMs = meta.mtimeMs
      try {
        mtimeMs = fs.statSync(p).mtimeMs
      } catch {
        continue
      }
      if (now - mtimeMs > withinMs) continue
      const id = codexIdFromName(path.basename(p))
      if (id) out.push({ sessionId: id, path: p, mtimeMs })
    }
    out.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return out.slice(0, max).map(({ sessionId, path: p }) => ({ sessionId, path: p }))
  }
}

/** The JSON string value that follows `key` (e.g. `"cwd":"`) in `line`, unescaped; null if cut off. */
export function jsonStringAfter(line: Buffer, key: string): string | null {
  const k = Buffer.from(key)
  const i = line.indexOf(k)
  if (i < 0) return null
  const s = i + k.length
  for (let j = s; j < line.length && j - s <= 4096; j++) {
    const c = line[j]
    if (c === 0x5c) {
      j++
      continue
    }
    if (c === 0x22) {
      try {
        const v = JSON.parse(line.toString('utf8', s - 1, j + 1)) as unknown
        return typeof v === 'string' ? v : null
      } catch {
        return null
      }
    }
  }
  return null
}

// ---------------------------------------------------------------------------------------------
// The file store: opening, polling, backfill and checkpoints

export type StoreOptions = {
  roots: Roots
  now?: () => number
}

export class FileStore {
  readonly roots: Roots
  readonly pool: FdPool
  readonly files = new Map<string, TrackedFile>()
  /** Claude fork/resume dedupe, one bounded guard per project folder (a workspace's sessions). */
  private readonly guards = new Map<string, { guard: DedupeGuard; refs: number }>()
  readonly claude: ClaudeIndex
  readonly codex: CodexIndex
  readonly agy: AgyIndex
  checkpoints = new Map<string, FileCheckpoint>()
  checkpointsDirty = false
  private readonly live = new Map<AgentKind, NeedleScanner>()
  private readonly back = new Map<AgentKind, NeedleScanner>()
  private readonly backfillQueue: TrackedFile[] = []
  stats = { bytesRead: 0, polls: 0, statOnly: 0, truncations: 0, rotations: 0, backfillSlices: 0 }

  constructor(private readonly opts: StoreOptions) {
    this.roots = opts.roots
    this.pool = new FdPool(opts.roots)
    this.claude = new ClaudeIndex(opts.roots)
    this.codex = new CodexIndex(opts.roots)
    this.agy = new AgyIndex(opts.roots.agySessions, (p) => isAllowedPath(p, opts.roots))
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  private scanner(agent: AgentKind, backfill: boolean): NeedleScanner {
    const map = backfill ? this.back : this.live
    let s = map.get(agent)
    if (!s) map.set(agent, (s = new NeedleScanner(ADAPTERS[agent].needles, backfill ? BACKFILL_CHUNK_BYTES : LIVE_CHUNK_BYTES)))
    return s
  }

  /**
   * Starts tracking a transcript (no I/O until the first poll). `scope` is the workspace that found
   * it: Claude fork dedupe is per workspace identity (slugs of different folders can collide);
   * without a scope the file's project folder is used.
   */
  track(p: string, agent: AgentKind, sessionId: string, parentSessionId: string | null, scope?: string): TrackedFile {
    const existing = this.files.get(p)
    if (existing) {
      existing.lastSeenMs = this.now()
      if (parentSessionId && !existing.parentSessionId) existing.parentSessionId = parentSessionId
      return existing
    }
    const guardKey = agent === 'claude' ? (scope ? 'ws:' + scope : this.guardKeyOf(p)) : ''
    if (guardKey) {
      const g = this.guards.get(guardKey)
      if (g) g.refs++
      else this.guards.set(guardKey, { guard: new DedupeGuard(), refs: 1 })
    }
    const f: TrackedFile = {
      path: p,
      agent,
      sessionId,
      parentSessionId,
      ownerId: nextOwnerId++,
      cursor: newCursor(0),
      tail: null as unknown as StreamParser,
      bf: null,
      bfDone: null,
      rates: new StreamRates(),
      histRates: null,
      guardKey,
      size: -1,
      mtimeMs: 0,
      ino: -1,
      headHash: '',
      opened: false,
      missing: false,
      lastGrowthMs: 0,
      liveGrowthMs: 0,
      lastIdentityCheckMs: 0,
      skippedOversize: 0,
      lastSeenMs: this.now(),
      dirty: false
    }
    f.tail = this.newParser(f, 'tail', undefined)
    this.files.set(p, f)
    return f
  }

  untrack(p: string): void {
    const f = this.files.get(p)
    if (!f) return
    this.saveCheckpoint(f)
    this.pool.close(p)
    this.files.delete(p)
    const i = this.backfillQueue.indexOf(f)
    if (i >= 0) this.backfillQueue.splice(i, 1)
    const g = f.guardKey ? this.guards.get(f.guardKey) : undefined
    if (g && --g.refs <= 0) this.guards.delete(f.guardKey)
  }

  /** The project folder a Claude transcript belongs to (subagent files resolve to their session's). */
  private guardKeyOf(p: string): string {
    const rel = path.relative(this.roots.claudeProjects, p)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return 'claude:' + rel.split(path.sep)[0]
    return 'dir:' + path.dirname(p)
  }

  /** Number of live Claude dedupe scopes (for tests and memory checks). */
  get guardScopes(): number {
    return this.guards.size
  }

  private newParser(f: TrackedFile, phase: 'tail' | 'backfill', cp: FileCheckpoint | undefined, partner?: StreamParser): StreamParser {
    // Steps go straight into the file's bucketed rate state (tail = phase 0, backfill = phase 1).
    // A backfill parser writes to the history's state while it runs, and to `rates` once promoted.
    const ph = phase === 'tail' ? 0 : 1
    const target = () => (phase === 'backfill' && f.histRates ? f.histRates : f.rates)
    const sink = {
      push: (ev: UsageEvent) => {
        target().add(ev, this.now(), ph)
        f.dirty = true
      },
      amend: (ev: UsageEvent, oldEnd: number, oldOut: number) => {
        target().amend(ev, oldEnd, oldOut, this.now(), ph)
        f.dirty = true
      }
    }
    return ADAPTERS[f.agent].createParser({
      phase,
      sink,
      partner,
      guard: f.guardKey ? this.guards.get(f.guardKey)?.guard : undefined,
      ownerId: f.ownerId,
      checkpoint: cp,
      baseTotals: cp ? fromTuple(cp.buckets) : undefined
    })
  }

  private resetFile(f: TrackedFile): void {
    f.cursor = newCursor(0)
    f.bf = null
    f.bfDone = null
    f.rates = new StreamRates()
    f.histRates = null
    f.size = -1
    f.opened = false
    f.skippedOversize = 0
    f.tail = this.newParser(f, 'tail', undefined)
    const i = this.backfillQueue.indexOf(f)
    if (i >= 0) this.backfillQueue.splice(i, 1)
    this.checkpoints.delete(f.path)
    this.checkpointsDirty = true
    f.dirty = true
  }

  /** First open: checkpoint resume, small-file full scan, or attach-at-EOF with backfill. */
  private openFile(f: TrackedFile, fd: number, st: fs.Stats, now: number): void {
    const read = readerFor(fd)
    f.ino = st.ino
    f.headHash = headDigest(read, st.size)
    f.opened = true
    f.lastIdentityCheckMs = now
    const cp = this.checkpoints.get(f.path)
    if (cp && cp.ino === st.ino && cp.headHash === f.headHash && cp.offset <= st.size) {
      f.tail = this.newParser(f, 'tail', cp)
      if (cp.model) f.tail.model = cp.model
      if (cp.contextTokens) f.tail.contextTokens = cp.contextTokens
      if (cp.contextWindow) f.tail.contextWindow = cp.contextWindow
      if (typeof cp.rateLimitPct === 'number') f.tail.rateLimitPct = cp.rateLimitPct
      if (cp.lastEventMs) f.tail.lastEventMs = cp.lastEventMs
      if (f.tail instanceof ClaudeParser && !cp.lastMsgs && Array.isArray(cp.lastMsgIds) && cp.lastMsgIds.length)
        this.recoverClaudeIds(f.tail, read, cp.offset, cp.lastMsgIds)
      this.restoreSummary(f, cp)
      // The newest Claude steps come back with their live objects, so a block written after the
      // restart grows the same step exactly as uninterrupted tailing would.
      if (f.tail instanceof ClaudeParser) for (const ev of f.tail.restoredEvents()) f.rates.adopt(ev)
      f.cursor = newCursor(cp.offset)
      f.size = cp.offset
      return
    }
    f.tail = this.newParser(f, 'tail', undefined)
    if (st.size <= COLD_SYNC_BYTES) {
      f.cursor = newCursor(0)
      f.size = 0
      return
    }
    // Attach at EOF: the last 256 KiB seed the live windows now; the rest is backfilled. The attach
    // point is always a line start, so the tail owns any unterminated last line (pending until its
    // newline lands) and the backfill ends on a confirmed boundary.
    let start = alignToNextLine(read, st.size - ATTACH_TAIL_BYTES, st.size)
    if (start < 0) start = lastLineStart(read, st.size)
    if (start < 0) {
      // The last line is longer than the search window: never commit past its unknown start. The
      // backfill scans to EOF, keeps that line pending and hands the cursor to the tail.
      f.cursor = newCursor(st.size)
      f.size = st.size
      f.histRates = new StreamRates()
      // The history parser runs isolated from the tail (no shared boundary tables): it reaches the
      // attach point in exactly the state a sequential read would have, and the tail is replayed
      // onto it afterwards.
      const bfParser = this.newParser(f, 'backfill', undefined, undefined)
      f.bf = { parser: bfParser, cursor: newCursor(0), target: st.size, ownsTail: true }
      this.backfillQueue.push(f)
      return
    }
    f.cursor = newCursor(start)
    f.size = start
    if (start > 0) {
      f.histRates = new StreamRates()
      // The history parser runs isolated from the tail (no shared boundary tables): it reaches the
      // attach point in exactly the state a sequential read would have, and the tail is replayed
      // onto it afterwards.
      const bfParser = this.newParser(f, 'backfill', undefined, undefined)
      f.bf = { parser: bfParser, cursor: newCursor(0), target: start }
      this.backfillQueue.push(f)
    }
  }

  /**
   * A checkpoint in the spec's `lastMsgIds: string[]` form has no counted usage: rescan a bounded
   * window before the offset to learn what was counted for those ids (totals stay as stored).
   */
  private recoverClaudeIds(tail: ClaudeParser, read: ReadAt, offset: number, ids: readonly string[]): void {
    // What was counted for an id is its per-bucket maximum over every line of it before the offset
    // (delta-on-max), wherever those lines are: a near, smaller block must not hide a far, larger
    // one. One needle scan of the history; only usage lines of the wanted ids are decoded.
    const want = new Set(ids.filter((x) => typeof x === 'string'))
    if (!want.size || offset <= 0) return
    const found = new Map<string, Buckets>()
    const sc = new NeedleScanner(claudeAdapter.needles, LIVE_CHUNK_BYTES)
    sc.scan(read, newCursor(0), offset, (buf, s, e) => {
      try {
        const o = JSON.parse(buf.toString('utf8', s, e)) as { type?: unknown; message?: { id?: unknown; usage?: Record<string, unknown> } }
        const id = o?.message?.id
        const u = o?.message?.usage
        if (o?.type !== 'assistant' || typeof id !== 'string' || !want.has(id) || !u) return
        const d = u.output_tokens_details as { thinking_tokens?: unknown } | undefined
        const b: Buckets = {
          inFresh: nonNeg(u.input_tokens),
          cacheRead: nonNeg(u.cache_read_input_tokens),
          cacheWrite: nonNeg(u.cache_creation_input_tokens),
          out: nonNeg(u.output_tokens),
          think: nonNeg(d?.thinking_tokens)
        }
        const p = found.get(id)
        found.set(
          id,
          p
            ? {
                inFresh: Math.max(p.inFresh, b.inFresh),
                cacheRead: Math.max(p.cacheRead, b.cacheRead),
                cacheWrite: Math.max(p.cacheWrite, b.cacheWrite),
                out: Math.max(p.out, b.out),
                think: Math.max(p.think, b.think)
              }
            : b
        )
      } catch {
        /* not a usage line we can read */
      }
    })
    for (const [id, b] of found) tail.seedCounted(id, b)
  }


  /** Restores the rate summary a checkpoint carries: recent buckets, last turn, peak, last steps. */
  private restoreSummary(f: TrackedFile, cp: FileCheckpoint): void {
    const rc: RatesCheckpoint = {
      w: cp.window,
      wb: cp.windowBlocks,
      ws: cp.windowSeconds,
      turn: cp.turn,
      segs: cp.segments,
      peak: cp.peak,
      peakFinal: cp.peakFinal,
      steps: cp.steps
    }
    f.rates.restore(rc)
  }

  /**
   * One poll of a tracked file. Unchanged files cost one `fstat` and read no bytes.
   * Returns true when anything new was counted.
   */
  poll(f: TrackedFile, now: number, opts: { identityCheck?: boolean } = {}): boolean {
    this.stats.polls++
    const fd = this.pool.acquire(f.path, now)
    if (fd === null) {
      f.missing = true
      return false
    }
    let st: fs.Stats
    try {
      st = fs.fstatSync(fd)
    } catch {
      this.pool.close(f.path)
      f.missing = true
      return false
    }
    f.missing = false
    const wasOpened = f.opened
    if (!f.opened) this.openFile(f, fd, st, now)
    else if (opts.identityCheck || now - f.lastIdentityCheckMs >= 10_000) {
      f.lastIdentityCheckMs = now
      if (this.rotated(f, fd)) {
        this.stats.rotations++
        this.pool.close(f.path)
        this.resetFile(f)
        return this.poll(f, now)
      }
    }
    f.mtimeMs = st.mtimeMs
    if (st.size < f.cursor.committed) {
      this.stats.truncations++
      this.resetFile(f)
      const fd2 = this.pool.acquire(f.path, now)
      if (fd2 === null) return false
      this.openFile(f, fd2, st, now)
    }
    if (f.bf?.ownsTail) {
      // The backfill still owns this file's only line start; nothing to tail yet.
      f.tail.flushPending(now, st.mtimeMs)
      return false
    }
    if (st.size === f.size && f.cursor.pendingStart < 0) {
      this.stats.statOnly++
      f.tail.flushPending(now, st.mtimeMs)
      return false
    }
    const before = f.rates.version + f.tail.totals().out
    const sc = this.scanner(f.agent, false)
    const parser = f.tail
    const res = sc.scan(readerFor(fd), f.cursor, st.size, (buf, s, e, nd) => {
      try {
        parser.onLine(buf, s, e, nd)
      } catch {
        parser.parseErrors++
      }
    })
    this.stats.bytesRead += res.bytesRead
    f.skippedOversize += res.skippedOversize
    if (st.size !== f.size) {
      f.lastGrowthMs = now
      if (wasOpened && st.size > f.size) f.liveGrowthMs = now
      this.pool.grew(f.path, now)
    }
    f.size = st.size
    const changed = f.rates.version + f.tail.totals().out !== before || res.lines > 0
    if (changed) f.dirty = true
    if (!f.bf && changed) this.checkpointsDirty = true
    return changed
  }

  /**
   * Inode changed, or the head bytes changed. A head first seen shorter than 64 bytes is checked as
   * a prefix and, once the file is long enough, upgraded to the full 64-byte digest so a later
   * same-inode, same-length rewrite is still caught.
   */
  private rotated(f: TrackedFile, fd: number): boolean {
    try {
      const st = fs.statSync(f.path)
      if (st.ino !== f.ino) return true
      const read = readerFor(fd)
      const known = Number(f.headHash.split(':')[1] ?? 0)
      if (known < 64) {
        if (st.size < known) return false // truncation: handled by the size check
        if (prefixDigest(read, known) !== f.headHash) return true
        if (st.size > known) f.headHash = headDigest(read, st.size)
        return false
      }
      return headDigest(read, st.size) !== f.headHash
    } catch {
      return true
    }
  }

  get backfilling(): boolean {
    return this.backfillQueue.length > 0
  }

  /**
   * Scans one backfill slice (8 MiB) of the first queued file. Returns true while work remains.
   * The caller schedules the next slice with `setImmediate` so requests never wait behind it.
   */
  backfillStep(now: number): boolean {
    const f = this.backfillQueue[0]
    if (!f) return false
    const bf = f.bf
    if (!bf) {
      this.backfillQueue.shift()
      return this.backfillQueue.length > 0
    }
    const fd = this.pool.acquire(f.path, now)
    if (fd === null) {
      this.backfillQueue.shift()
      return this.backfillQueue.length > 0
    }
    const parser = bf.parser
    const read = readerFor(fd)
    const deadline = performance.now() + BACKFILL_SLICE_MS
    const sink = (buf: Buffer, s: number, e: number, nd: number) => {
      try {
        parser.onLine(buf, s, e, nd)
      } catch {
        parser.parseErrors++
      }
    }
    let used = 0
    this.stats.backfillSlices++
    f.dirty = true
    if (!bf.replay) {
      const res = this.scanner(f.agent, true).scan(read, bf.cursor, bf.target, sink, BACKFILL_SLICE_BYTES, deadline)
      used = res.bytesRead
      this.stats.bytesRead += res.bytesRead
      f.skippedOversize += res.skippedOversize
      if (!(res.done || bf.cursor.committed >= bf.target)) return true
      if (bf.ownsTail) {
        // Hand over: the tail resumes exactly where the backfill stopped (a pending line stays
        // pending; nothing past the last confirmed newline is committed).
        f.cursor = { ...bf.cursor }
        f.size = bf.target
        this.promote(f, parser)
        return this.backfillQueue.length > 0
      }
      // The history parser now holds the exact state at the attach point. The tail's committed
      // lines are replayed onto it (in slices, under the same budget), so the merge equals one
      // sequential scan of [0, committed) for totals, dedupe and rates alike.
      ADAPTERS[f.agent].finish?.(f.tail, parser)
      bf.replay = newCursor(bf.target)
    }
    const replay = bf.replay as ScanCursor
    if (replay.committed < f.cursor.committed && used < BACKFILL_SLICE_BYTES && performance.now() < deadline) {
      const res = this.scanner(f.agent, false).scan(read, replay, f.cursor.committed, sink, BACKFILL_SLICE_BYTES - used, deadline)
      this.stats.bytesRead += res.bytesRead
    }
    if (replay.committed >= f.cursor.committed) this.promote(f, parser)
    return this.backfillQueue.length > 0
  }

  /** The history parser (and its rate state), now caught up with the tail, becomes the tail. */
  private promote(f: TrackedFile, parser: StreamParser): void {
    f.tail = parser
    if (f.histRates) f.rates = f.histRates
    f.histRates = null
    f.bfDone = null
    f.bf = null
    this.backfillQueue.shift()
    this.checkpointsDirty = true
    // No more history to read: let the 256 KiB backfill buffers go.
    if (this.backfillQueue.length === 0) this.back.clear()
  }

  /** Codex subagent rollouts know their parent from line 0; adopt it when discovery missed it. */
  adoptCodexParents(): void {
    for (const f of this.files.values()) {
      if (f.agent !== 'codex' || f.parentSessionId) continue
      const pid = (f.bf?.parser as CodexParser | undefined)?.parentThreadId ?? (f.bfDone as CodexParser | null)?.parentThreadId ?? (f.tail as CodexParser).parentThreadId
      if (pid && pid !== f.sessionId) f.parentSessionId = pid
    }
  }

  saveCheckpoint(f: TrackedFile): void {
    if (!f.opened || f.bf || f.ino < 0 || f.cursor.committed <= 0) return
    const tail = f.tail
    const totals = fileTotals(f)
    const pcp = tail.checkpoint()
    // Codex: what was accounted (backfill merged) and the raw counters the next delta starts from.
    if (tail instanceof CodexParser) pcp.codexAcc = toTuple(totals)
    const now = this.now()
    const rc = f.rates.toCheckpoint(now)
    const turnTps = f.rates.lastTurnSpeed()
    const cp: FileCheckpoint = {
      path: f.path,
      ino: f.ino,
      headHash: f.headHash,
      offset: f.cursor.committed,
      buckets: toTuple(totals),
      ...pcp,
      lastMsgIds: pcp.lastMsgs?.map((r) => String(r[0])),
      codexSeg: undefined,
      model: tail.model || undefined,
      contextTokens: tail.contextTokens || undefined,
      contextWindow: tail.contextWindow || undefined,
      rateLimitPct: tail.rateLimitPct ?? undefined,
      lastEventMs: tail.lastEventMs || undefined,
      turn: rc.turn,
      turnTps: turnTps === null ? undefined : Math.round(turnTps * 10) / 10,
      peak: rc.peak,
      peakFinal: rc.peakFinal,
      window: rc.w,
      windowBlocks: rc.wb,
      windowSeconds: rc.ws,
      segments: rc.segs,
      steps: rc.steps,
      producer: tail.producer || f.bfDone?.producer || undefined,
      t: now
    }
    this.checkpoints.set(f.path, cp)
    this.checkpointsDirty = true
  }

  /** Checkpoints of every reconciled file, newest first, capped at 96. */
  checkpointList(): FileCheckpoint[] {
    for (const f of this.files.values()) if (f.dirty || !this.checkpoints.has(f.path)) this.saveCheckpoint(f)
    const list = [...this.checkpoints.values()].sort((a, b) => b.t - a.t).slice(0, CHECKPOINT_CAP)
    this.checkpoints = new Map(list.map((c) => [c.path, c]))
    return list
  }

  /** Releases descriptors and large buffers (lease ended). In-memory state stays warm. */
  pause(): void {
    this.pool.closeAll()
    for (const s of this.live.values()) s.release()
    for (const s of this.back.values()) s.release()
  }
}

export { zeroBuckets }
