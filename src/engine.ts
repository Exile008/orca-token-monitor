// Workspace discovery (Host API -> sessions -> transcript files) and snapshot building.
// Host calls are awaited here, never inside a request handler; file reads are short synchronous
// calls on small files or bounded slices.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { conversationsForWorkspace } from './adapters/antigravity.ts'
import { codexIdFromName } from './adapters/codex.ts'
import { addBuckets, grossTotal, toTuple, zeroBuckets, type AgentKind, type Buckets } from './adapters/types.ts'
import { ACTIVE_MS, combinedSpeed, computeStreamRates, scopeTurn, type StreamRates } from './streamrates.ts'
import { pathKey } from './paths.ts'
import { parseTerminalTokens, TerminalRate, turnTps, type TermTurn } from './termrates.ts'

/** A file's rate states: its live state plus, while a backfill runs, the history's. */
const statesOf = (f: TrackedFile): StreamRates[] => (f.histRates ? [f.rates, f.histRates] : [f.rates])
function turnSpeed(states: StreamRates[]): number | null {
  const t = scopeTurn(states)
  return t && t.durMs > 0 ? t.out / Math.max(0.5, t.durMs / 1000) : null
}
import { FileStore, fileDegraded, fileTotals, type Roots, type TrackedFile } from './resolver.ts'
import { SNAPSHOT_MAX_BYTES, SNAPSHOT_VERSION, type SnapAgent, type SnapSession, type SnapSub, type StepTuple, type TelemetrySnapshot } from './protocol.ts'

/** The slice of `orca.host` the engine uses (a stand-in in tests). */
export type HostLike = { call(method: string, params?: unknown): Promise<unknown>; has?(method: string): boolean }

export type WsRow = { id: string; path: string; name: string; branch: string | null; hostId: string | null; kind: string }
export type LiveAgent = {
  agent: string
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId: string | null
  title: string
  terminalId?: string | null
}
export type SessionRow = { sessionId: string; agent: string; title: string; updatedAt: number; totalTokens: number; running: boolean }

export type WorkspaceState = {
  id: string
  row: WsRow | null
  path: string | null
  isRemote: boolean
  agents: LiveAgent[]
  sessions: SessionRow[]
  /** Sessions found on disk that Orca has not listed yet (title stays empty). */
  extraSessions: Map<string, { agent: string; updatedAt: number; title: string }>
  files: Set<string>
  discoveredAt: number
  discovering: boolean
  lastActiveMs: number
}

const DAY = 86_400_000
const MAX_WORKSPACES = 4
const MAX_SESSION_FILES = 16

export function agentKind(agent: string | null | undefined): AgentKind | null {
  const a = (agent ?? '').toLowerCase()
  if (a === 'claude' || a === 'claude-code') return 'claude'
  if (a === 'codex') return 'codex'
  if (a === 'antigravity' || a === 'agy') return 'antigravity'
  return null
}


/** The workspace path inside an id like `<repoId>::<path>` or `<repoId>::<path>::workspace:<uuid>`. */
export function pathFromWorkspaceId(id: string): string | null {
  const parts = id.split('::')
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]
    // POSIX, Windows drive (`D:\…`, `D:/…`) and UNC (`\\server\share`) paths.
    if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')) return p
  }
  return null
}

/**
 * The workspace-list ids an id can stand for, most specific first: the id itself, a bot
 * conversation key (`person:<folder>:<bot>:<account>`) as its folder workspace (`folder:<folder>`),
 * and a paired-host id (`<hostId>|<id>`) without its host prefix.
 */
export function workspaceIdForms(id: string): string[] {
  const out = [id]
  const person = /^person:([^:]+):[^:]+:[^:]+$/.exec(id)
  if (person) {
    try {
      out.push('folder:' + decodeURIComponent(person[1]))
    } catch {
      /* not an encoded key */
    }
  }
  const bar = id.indexOf('|')
  if (bar > 0 && bar < id.length - 1) out.push(id.slice(bar + 1))
  return out
}

export function matchWorkspaceRow(rows: readonly WsRow[], id: string): WsRow | null {
  const forms = workspaceIdForms(id)
  for (const f of forms) for (const r of rows) if (r.id === f) return r
  for (const f of forms) for (const r of rows) if (r.id && (f.endsWith(r.id) || r.id.endsWith(f))) return r
  const p = pathFromWorkspaceId(id)
  if (p) {
    const k = pathKey(p)
    for (const r of rows) if (r.path && pathKey(r.path) === k) return r
  }
  return null
}

export const isLocalHost = (hostId: string | null): boolean => hostId === null || hostId === 'local'

/** A transcript that grew this recently counts as a working agent when no terminal reports one. */
export const INFERRED_WORKING_MS = 6_000

function asArray(v: unknown, key: string): unknown[] {
  if (v && typeof v === 'object' && Array.isArray((v as Record<string, unknown>)[key])) return (v as Record<string, unknown[]>)[key]
  return []
}
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

export class Engine {
  readonly store: FileStore
  readonly workspaces = new Map<string, WorkspaceState>()
  private rows: WsRow[] = []
  private rowsAt = 0
  rev = 0
  constructor(
    private readonly host: HostLike,
    roots: Roots,
    private readonly clock: () => number = Date.now
  ) {
    this.store = new FileStore({ roots, now: clock })
  }

  workspace(id: string): WorkspaceState {
    let ws = this.workspaces.get(id)
    if (!ws) {
      ws = {
        id,
        row: null,
        path: null,
        isRemote: false,
        agents: [],
        sessions: [],
        extraSessions: new Map(),
        files: new Set(),
        discoveredAt: 0,
        discovering: false,
        lastActiveMs: this.clock()
      }
      this.workspaces.set(id, ws)
      this.evictWorkspaces()
    }
    return ws
  }

  private evictWorkspaces(): void {
    if (this.workspaces.size <= MAX_WORKSPACES) return
    const list = [...this.workspaces.values()].sort((a, b) => a.lastActiveMs - b.lastActiveMs)
    for (const ws of list.slice(0, this.workspaces.size - MAX_WORKSPACES)) {
      for (const p of ws.files) if (!this.fileUsedElsewhere(p, ws)) this.store.untrack(p)
      this.workspaces.delete(ws.id)
    }
  }

  private fileUsedElsewhere(p: string, except: WorkspaceState): boolean {
    for (const w of this.workspaces.values()) if (w !== except && w.files.has(p)) return true
    return false
  }

  async refreshRows(force = false): Promise<void> {
    const now = this.clock()
    if (!force && now - this.rowsAt < 60_000 && this.rows.length) return
    try {
      const res = await this.host.call('workspace.list', {})
      this.rows = asArray(res, 'workspaces').map((r) => {
        const o = r as Record<string, unknown>
        return {
          id: str(o.id),
          path: str(o.path),
          name: str(o.name),
          branch: typeof o.branch === 'string' ? o.branch : null,
          hostId: typeof o.hostId === 'string' ? o.hostId : null,
          kind: str(o.kind)
        }
      })
      this.rowsAt = now
    } catch {
      /* keep the previous rows */
    }
  }

  /** Agents Orca reports working, plus conversations whose transcript is growing with no terminal. */
  workingCount(ws: WorkspaceState): number {
    return ws.agents.filter((a) => a.state === 'working').length + this.inferredWorking(ws).size
  }

  /**
   * Sessions of the workspace whose transcript grew in the last few seconds while no Orca terminal
   * agent stands for them: Orca's chat conversations and bots run without a terminal, so
   * `agents.list` never reports them working. The growth must be an append seen live (never the
   * first read), so attaching to an idle transcript does not look like work.
   */
  inferredWorking(ws: WorkspaceState, sel = 'all'): Set<string> {
    const out = new Set<string>()
    // Only once Orca's agent list is known, and never while a working terminal agent cannot be
    // tied to its session (its transcript may be the growing one).
    if (ws.isRemote || !ws.discoveredAt) return out
    if (ws.agents.some((a) => !a.sessionId && a.state === 'working')) return out
    const now = this.clock()
    const known = new Set<string>()
    for (const a of ws.agents) if (a.sessionId) known.add(a.sessionId)
    for (const p of ws.files) {
      const f = this.store.files.get(p)
      if (!f || !f.liveGrowthMs || now - f.liveGrowthMs > INFERRED_WORKING_MS) continue
      const sid = f.parentSessionId ?? f.sessionId
      if (known.has(sid) || known.has(f.sessionId)) continue
      if (sel !== 'all' && sid !== sel && f.sessionId !== sel) continue
      out.add(sid)
    }
    return out
  }

  // -------------------------------------------------------------------------------------------
  // Remote workspaces: estimates from agent terminals

  /** Per terminal: the sampled working-line counter. */
  readonly termRates = new Map<string, TerminalRate>()
  /** Set once Orca refuses `terminal.read` (capability not granted), so it is not retried. */
  private termReadDenied = false

  private termRateFor(ws: WorkspaceState, a: LiveAgent): TerminalRate | null {
    return a.terminalId ? (this.termRates.get(ws.id + '\u0000' + a.terminalId) ?? null) : null
  }

  /**
   * For a remote workspace, reads the newest lines of each working agent's terminal (at most once
   * a second each) and feeds the working-line token counter. Local workspaces never come here.
   */
  async pollTerminals(ws: WorkspaceState): Promise<boolean> {
    if (!ws.isRemote || this.termReadDenied) return false
    if (this.host.has && !this.host.has('terminal.read')) return false
    let changed = false
    const live = new Set<string>()
    for (const a of ws.agents) {
      if (!a.terminalId) continue
      const key = ws.id + '\u0000' + a.terminalId
      live.add(key)
      let tr = this.termRates.get(key)
      if (a.state !== 'working' && !tr?.active) continue
      const now = this.clock()
      if (tr && now - tr.lastReadMs < 900) continue
      let lines: string[] = []
      try {
        const res = (await this.host.call('terminal.read', { terminalId: a.terminalId, maxLines: 30 })) as { lines?: unknown } | null
        lines = Array.isArray(res?.lines) ? res.lines.filter((l): l is string => typeof l === 'string') : []
      } catch (e) {
        const code = e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : ''
        if (code === 'capability_denied' || code === 'not_permitted' || code === 'unknown_method') {
          this.termReadDenied = true
          return changed
        }
        continue
      }
      if (!tr) {
        tr = new TerminalRate()
        this.termRates.set(key, tr)
      }
      const at = this.clock()
      tr.lastReadMs = at
      if (tr.feed(parseTerminalTokens(lines), at)) changed = true
    }
    // Forget terminals the workspace no longer has.
    const prefix = ws.id + '\u0000'
    for (const k of [...this.termRates.keys()]) if (k.startsWith(prefix) && !live.has(k)) this.termRates.delete(k)
    if (this.termRates.size > 64) for (const k of [...this.termRates.keys()].slice(0, this.termRates.size - 64)) this.termRates.delete(k)
    if (changed) this.rev++
    return changed
  }

  /** Refreshes agents and sessions from Orca and (local only) the transcript files they map to. */
  async discover(ws: WorkspaceState, opts: { forceRows?: boolean } = {}): Promise<void> {
    if (ws.discovering) return
    ws.discovering = true
    try {
      await this.refreshRows(opts.forceRows || !ws.row)
      const row = matchWorkspaceRow(this.rows, ws.id)
      ws.row = row
      ws.path = row?.path || pathFromWorkspaceId(ws.id)
      ws.isRemote = row ? !isLocalHost(row.hostId) : !(ws.path && fs.existsSync(ws.path))

      const ids = [ws.id, ...(row && row.id !== ws.id ? [row.id] : [])]
      for (const workspaceId of ids) {
        try {
          const res = await this.host.call('agents.list', { workspaceId })
          ws.agents = asArray(res, 'agents').map((a) => {
            const o = a as Record<string, unknown>
            const task = o.task as { title?: unknown } | null | undefined
            const state = str(o.state)
            return {
              agent: str(o.agent),
              state: (state === 'working' || state === 'blocked' || state === 'waiting' ? state : 'done') as LiveAgent['state'],
              stateStartedAt: num(o.stateStartedAt),
              sessionId: typeof o.sessionId === 'string' && o.sessionId ? o.sessionId : null,
              title: str(o.title) || str(task?.title),
              terminalId: typeof o.terminalId === 'string' && o.terminalId ? o.terminalId : null
            }
          })
          break
        } catch {
          /* try the other id form */
        }
      }
      for (const workspaceId of ids) {
        try {
          const res = await this.host.call('agent.listSessions', { workspaceId, limit: 50 })
          ws.sessions = asArray(res, 'sessions').map((s) => {
            const o = s as Record<string, unknown>
            return {
              sessionId: str(o.sessionId),
              agent: str(o.agent),
              title: str(o.title),
              updatedAt: num(o.updatedAt),
              totalTokens: num(o.totalTokens),
              running: o.running === true
            }
          })
          break
        } catch {
          /* try the other id form */
        }
      }
      if (!ws.isRemote && ws.path) this.mapFiles(ws)
      ws.discoveredAt = this.clock()
      this.rev++
    } finally {
      ws.discovering = false
    }
  }

  /** Maps the workspace's sessions to transcript files and tracks them. Synchronous, small reads. */
  private mapFiles(ws: WorkspaceState): void {
    const now = this.clock()
    const wsPath = ws.path as string
    const store = this.store
    const wanted = new Map<string, string>()
    for (const a of ws.agents) if (a.sessionId) wanted.set(a.sessionId, a.agent)
    const recent = [...ws.sessions].filter((s) => s.running || now - s.updatedAt < 7 * DAY).sort((a, b) => b.updatedAt - a.updatedAt)
    for (const s of recent) {
      if (wanted.size >= MAX_SESSION_FILES) break
      if (!wanted.has(s.sessionId) && s.sessionId) wanted.set(s.sessionId, s.agent)
    }
    const files = new Set<string>()
    const brain = store.agy.brainConversations()
    for (const [sid, agent] of wanted) {
      const kind = agentKind(agent)
      if (kind === 'claude') {
        const p = store.claude.find(sid, wsPath, now)
        if (!p) continue
        files.add(store.track(p, 'claude', sid, null, ws.id).path)
        for (const sub of store.claude.subagents(p, sid)) files.add(store.track(sub, 'claude', `${sid}:${path.basename(sub, '.jsonl')}`, sid, ws.id).path)
      } else if (kind === 'codex') {
        const p = store.codex.find(sid, now)
        if (!p) continue
        files.add(store.track(p, 'codex', sid, null, ws.id).path)
        for (const sub of store.codex.subagents(sid)) files.add(store.track(sub, 'codex', codexIdFromName(path.basename(sub)) ?? sub, sid, ws.id).path)
      } else if (kind === 'antigravity') {
        const p = brain.get(sid)
        if (p) files.add(store.track(p, 'antigravity', sid, null, ws.id).path)
      }
    }
    // Claude sessions Orca has not listed: written in the last 15 minutes or, in a folder workspace
    // (bots, chat folders) or one Orca lists no session for, in the last three days. A bot's history
    // can be filled with its scheduled runs of another agent, pushing its Claude chats out of the
    // 50 sessions Orca lists.
    const extraWindow = ws.sessions.length === 0 || ws.row?.kind === 'folder' ? 3 * DAY : 15 * 60_000
    for (const r of store.claude.recentInWorkspace(wsPath, now, extraWindow)) {
      if (wanted.has(r.sessionId)) continue
      files.add(store.track(r.path, 'claude', r.sessionId, null, ws.id).path)
      for (const sub of store.claude.subagents(r.path, r.sessionId))
        files.add(store.track(sub, 'claude', `${r.sessionId}:${path.basename(sub, '.jsonl')}`, r.sessionId, ws.id).path)
      if (!ws.extraSessions.has(r.sessionId)) ws.extraSessions.set(r.sessionId, { agent: 'claude', updatedAt: 0, title: '' })
    }
    // Codex rollouts of this folder Orca has not listed (Codex chats and bots), same window.
    for (const r of store.codex.recentInWorkspace(wsPath, now, extraWindow)) {
      if (wanted.has(r.sessionId) || [...wanted.keys()].some((k) => k.toLowerCase() === r.sessionId)) continue
      files.add(store.track(r.path, 'codex', r.sessionId, null, ws.id).path)
      for (const sub of store.codex.subagents(r.sessionId)) files.add(store.track(sub, 'codex', codexIdFromName(path.basename(sub)) ?? sub, r.sessionId, ws.id).path)
      if (!ws.extraSessions.has(r.sessionId)) ws.extraSessions.set(r.sessionId, { agent: 'codex', updatedAt: 0, title: '' })
    }
    // Antigravity conversations of this folder (and their subagents) from the summaries DB.
    if (brain.size > 0) {
      const convs = conversationsForWorkspace(store.agy.conversations(now), wsPath)
        .filter((c) => wanted.has(c.id) || now - c.lastModified < 7 * DAY || c.lastModified === 0)
        .slice(0, 8)
      const ids = new Set(convs.map((c) => c.id))
      for (const c of convs) {
        const p = brain.get(c.id)
        if (!p) continue
        const parent = c.parent && ids.has(c.parent) ? c.parent : null
        files.add(store.track(p, 'antigravity', c.id, parent, ws.id).path)
        if (!parent && !wanted.has(c.id) && !ws.sessions.some((s) => s.sessionId === c.id))
          ws.extraSessions.set(c.id, { agent: 'antigravity', updatedAt: c.lastModified, title: c.title })
      }
    }
    store.adoptCodexParents()
    for (const p of ws.files) if (!files.has(p) && !this.fileUsedElsewhere(p, ws)) store.untrack(p)
    ws.files = files
  }

  /** Polls every tracked file of the workspace (fstat gate first). */
  poll(ws: WorkspaceState): boolean {
    if (ws.isRemote) return false
    const now = this.clock()
    let changed = false
    const working = this.workingCount(ws) > 0
    for (const p of ws.files) {
      const f = this.store.files.get(p)
      if (!f) continue
      const stale = working && f.lastGrowthMs > 0 && now - f.lastGrowthMs > 5_000 && now - f.lastIdentityCheckMs > 5_000
      try {
        if (this.store.poll(f, now, { identityCheck: stale })) changed = true
      } catch {
        f.missing = true
      }
    }
    if (changed) this.rev++
    return changed
  }

  /** Applies an `agent.status.changed` hint at once; discovery confirms it later. */
  applyAgentHint(wsId: string | null | undefined, sessionId: string | null | undefined, state: string | null | undefined): boolean {
    if (!sessionId || !state) return false
    const s = state === 'working' || state === 'blocked' || state === 'waiting' ? state : 'done'
    let hit = false
    for (const ws of this.workspaces.values()) {
      if (wsId && ws.id !== wsId && !(ws.row && ws.row.id === wsId)) continue
      for (const a of ws.agents)
        if (a.sessionId === sessionId && a.state !== s) {
          a.state = s
          a.stateStartedAt = this.clock()
          hit = true
        }
    }
    if (hit) this.rev++
    return hit
  }

  // -------------------------------------------------------------------------------------------
  // Snapshot

  snapshot(wsId: string | null, sel: string, rev: number, publicWsId?: string | null): TelemetrySnapshot {
    const now = this.clock()
    const ws = wsId ? this.workspaces.get(wsId) : undefined
    const base: TelemetrySnapshot = {
      v: SNAPSHOT_VERSION,
      rev,
      ws: publicWsId !== undefined ? publicWsId : wsId,
      sel,
      at: now,
      isRemote: ws?.isRemote ?? false,
      degraded: false,
      backfilling: false,
      mode: 'IDLE',
      tps: null,
      live: 0,
      peak: null,
      lastTurnTps: null,
      gen: null,
      spark: '',
      sparkKind: 'none',
      stepsBase: 0,
      steps: [],
      working: 0,
      b: [0, 0, 0, 0, 0],
      g: 0,
      ctx: null,
      quota: null,
      agents: [],
      sessions: [],
      sessionN: 0
    }
    if (!ws) return base
    ws.lastActiveMs = now

    // Sessions: Orca's list, live agents it has not listed yet, and on-disk extras.
    type Sess = { id: string; agent: string; title: string; updatedAt: number; apiTotal: number; working: boolean; stateStartedAt: number }
    const sessions = new Map<string, Sess>()
    for (const s of ws.sessions)
      if (s.sessionId) sessions.set(s.sessionId, { id: s.sessionId, agent: s.agent, title: s.title, updatedAt: s.updatedAt, apiTotal: s.totalTokens, working: false, stateStartedAt: 0 })
    for (const [id, e] of ws.extraSessions)
      if (!sessions.has(id)) sessions.set(id, { id, agent: e.agent, title: e.title, updatedAt: e.updatedAt, apiTotal: 0, working: false, stateStartedAt: 0 })
    const liveNoSession: LiveAgent[] = []
    for (const a of ws.agents) {
      if (!a.sessionId) {
        liveNoSession.push(a)
        continue
      }
      const s = sessions.get(a.sessionId) ?? { id: a.sessionId, agent: a.agent, title: a.title, updatedAt: a.stateStartedAt, apiTotal: 0, working: false, stateStartedAt: 0 }
      s.working = a.state === 'working'
      s.stateStartedAt = a.stateStartedAt
      if (!s.title) s.title = a.title
      if (!s.agent) s.agent = a.agent
      sessions.set(a.sessionId, s)
    }
    // Chats and bots have no terminal: a transcript growing right now marks its session working.
    const inferred = this.inferredWorking(ws)
    for (const sid of inferred) {
      const s = sessions.get(sid)
      if (s) s.working = true
    }
    const inferredInScope = [...inferred].filter((sid) => sel === 'all' || sid === sel).length

    // Files by session.
    const filesBySession = new Map<string, TrackedFile[]>()
    for (const p of ws.files) {
      const f = this.store.files.get(p)
      if (!f) continue
      const key = f.parentSessionId ?? f.sessionId
      let list = filesBySession.get(key)
      if (!list) filesBySession.set(key, (list = []))
      list.push(f)
    }

    // Every session id a tracked file stands for (main and child streams alike).
    const coveredIds = new Set<string>()
    for (const p of ws.files) {
      const f = this.store.files.get(p)
      if (f) coveredIds.add(f.sessionId)
    }
    const inScope = (id: string) => sel === 'all' || id === sel
    const scopeSessions = [...sessions.values()].filter((s) => inScope(s.id))
    // A selected session takes its own file and its children's; a child selected directly (a Codex
    // rollout the host lists on its own) takes its own file even though 'all' rolls it into its parent.
    const scopeFiles: TrackedFile[] = []
    for (const list of filesBySession.values())
      for (const f of list) if (sel === 'all' || f.sessionId === sel || f.parentSessionId === sel) scopeFiles.push(f)

    // Agent rows.
    type AgentAcc = { k: string; b: Buckets | null; g: number; files: TrackedFile[]; working: boolean }
    const agents = new Map<string, AgentAcc>()
    const acc = (k: string): AgentAcc => {
      let a = agents.get(k)
      if (!a) agents.set(k, (a = { k, b: null, g: 0, files: [], working: false }))
      return a
    }
    const totalsCache = new Map<TrackedFile, Buckets>()
    const totalsOf = (f: TrackedFile) => {
      let t = totalsCache.get(f)
      if (!t) totalsCache.set(f, (t = fileTotals(f)))
      return t
    }
    for (const f of scopeFiles) {
      const a = acc(f.agent)
      const t = totalsOf(f)
      a.b = addBuckets(a.b ?? zeroBuckets(), t)
      a.g += grossTotal(t)
      a.files.push(f)
    }
    for (const s of scopeSessions) {
      const k = agentKind(s.agent) ?? (s.agent || 'agent')
      const a = acc(k)
      if (s.working) a.working = true
      // Host totals only for sessions no local file covers (Tier 4, remote, not on disk). A child
      // rollout the host also lists is covered by its file under the parent.
      if (!filesBySession.has(s.id) && !coveredIds.has(s.id)) a.g += s.apiTotal
    }
    if (sel === 'all')
      for (const a of liveNoSession) {
        const r = acc(agentKind(a.agent) ?? (a.agent || 'agent'))
        if (a.state === 'working') r.working = true
      }

    const scopeB = zeroBuckets()
    let scopeG = 0
    for (const a of agents.values()) {
      if (a.b) addBuckets(scopeB, a.b)
      scopeG += a.g
    }

    const working = (sel === 'all' ? ws.agents : ws.agents.filter((a) => a.sessionId === sel)).filter((a) => a.state === 'working')
    const workingSince = working.length ? Math.min(...working.map((a) => a.stateStartedAt || now)) : null
    const allStates = scopeFiles.flatMap(statesOf)
    const rates = computeStreamRates(
      allStates,
      now,
      working.length + inferredInScope,
      workingSince
    )

    // Remote: estimates from the agents' terminals (no transcript is reachable there).
    type Est = { agent: LiveAgent; kind: string; tr: TerminalRate }
    const est: Est[] = []
    if (ws.isRemote)
      for (const a of sel === 'all' ? ws.agents : ws.agents.filter((x) => x.sessionId === sel)) {
        const tr = this.termRateFor(ws, a)
        if (tr) est.push({ agent: a, kind: agentKind(a.agent) ?? (a.agent || 'agent'), tr })
      }
    const estRate = (list: Est[]): number | null => {
      let sum = 0
      let any = false
      for (const e of list) {
        const r = e.tr.rate(now)
        if (r !== null) {
          sum += r
          any = true
        }
      }
      return any ? sum : null
    }
    const newestTurn = (list: Est[]): TermTurn | null => {
      let best: TermTurn | null = null
      for (const e of list) {
        const t = e.tr.lastTurn()
        if (t && (!best || t.endMs > best.endMs)) best = t
      }
      return best
    }
    if (est.length) {
      const liveTps = estRate(est)
      const lastTps = turnTps(newestTurn(est))
      const peaks = est.flatMap((e) => e.tr.allTurns().map((t) => turnTps(t) ?? 0))
      rates.peak = rates.peak ?? (peaks.length ? Math.max(...peaks) : null)
      rates.lastTurnTps = rates.lastTurnTps ?? lastTps
      if (working.length > 0) {
        rates.mode = 'LIVE'
        rates.tps = liveTps
        rates.live = liveTps ?? 0
      } else if (rates.lastTurnTps !== null) {
        rates.mode = 'LAST_TURN'
        rates.tps = rates.lastTurnTps
      }
    }

    // Context and quota from the most recent stream.
    let latest: TrackedFile | null = null
    for (const f of scopeFiles) if (!f.parentSessionId && (!latest || f.tail.lastEventMs > latest.tail.lastEventMs)) latest = f
    let quota: number | null = null
    let quotaAt = 0
    for (const f of scopeFiles)
      if (f.tail.rateLimitPct !== null && f.tail.lastEventMs >= quotaAt) {
        quota = f.tail.rateLimitPct
        quotaAt = f.tail.lastEventMs
      }

    const agentRows: SnapAgent[] = [...agents.values()]
      .filter((a) => a.g > 0 || a.working || a.files.length > 0)
      .map((a) => {
        const subs = a.files.filter((f) => f.parentSessionId).sort((x, y) => y.tail.lastEventMs - x.tail.lastEventMs)
        let newest: TrackedFile | null = null
        for (const f of a.files) if (!newest || f.tail.lastEventMs > newest.tail.lastEventMs) newest = f
        const subRows: SnapSub[] = subs.slice(0, 4).map((f) => ({ m: clip(f.tail.model, 64), out: totalsOf(f).out, tps: round1(combinedSpeed(statesOf(f), now)) }))
        const mine = est.filter((e) => e.kind === a.k)
        const lastTurn = newest ? turnSpeed(statesOf(newest)) : mine.length ? turnTps(newestTurn(mine)) : null
        return {
          k: a.k,
          m: clip(newest?.tail.model ?? '', 64),
          tps: a.files.length ? round1(combinedSpeed(a.files.flatMap(statesOf), now)) : mine.length ? round1(estRate(mine)) : null,
          last: round1(lastTurn),
          b: a.b ? toTuple(a.b) : null,
          g: a.g,
          pct: scopeG > 0 ? Math.round((a.g / scopeG) * 100) : 0,
          w: a.working,
          subs: subRows,
          subN: subs.length
        }
      })
      .sort((x, y) => Number(y.w) - Number(x.w) || y.g - x.g)
      .slice(0, 8)

    const filesForRow = new Map<string, TrackedFile[]>()
    for (const list of filesBySession.values())
      for (const f of list)
        for (const key of f.parentSessionId && f.parentSessionId !== f.sessionId ? [f.sessionId, f.parentSessionId] : [f.sessionId]) {
          let l = filesForRow.get(key)
          if (!l) filesForRow.set(key, (l = []))
          l.push(f)
        }
    const estForSession = (id: string): number | null => {
      const mine = est.filter((e) => e.agent.sessionId === id)
      return mine.length ? round1(estRate(mine)) : null
    }
    const allSessions = [...sessions.values()]
    const sessionRows: SnapSession[] = allSessions
      .map((s) => {
        // The same attribution as selecting this row: its own file(s) and its children's.
        const files = filesForRow.get(s.id) ?? []
        const t = files.reduce((acc2, f) => addBuckets(acc2, totalsOf(f)), zeroBuckets())
        const main = files.find((f) => f.sessionId === s.id) ?? files.find((f) => !f.parentSessionId) ?? null
        const fileUpdated = files.reduce((m, f) => Math.max(m, f.tail.lastEventMs), 0)
        return {
          id: s.id,
          k: agentKind(s.agent) ?? (s.agent || 'agent'),
          t: clip((s.title || '').replace(/\s+/g, ' ').trim(), 96, 32),
          tps: main ? round1(combinedSpeed(statesOf(main), now)) : estForSession(s.id),
          g: files.length ? grossTotal(t) : s.apiTotal,
          u: Math.max(s.updatedAt, fileUpdated),
          w: s.working
        }
      })
      .sort((a, b) => Number(b.w) - Number(a.w) || b.u - a.u)

    const agentIdxByKind = new Map<string, number>()
    agentRows.forEach((a, idx) => agentIdxByKind.set(a.k, idx))
    type RawStep = { start: number; end: number; out: number; agentIdx: number; coarse: number }
    const rawSteps: RawStep[] = []
    for (const f of scopeFiles) {
      const aIdx = agentIdxByKind.get(f.agent) ?? -1
      for (const st of statesOf(f))
        for (const e of st.steps(now))
          if (e.out > 0) rawSteps.push({ start: e.tStartMs, end: e.tEndMs, out: e.out, agentIdx: aIdx, coarse: e.coarse ? 1 : 0 })
    }
    // Remote turns read from terminals: one coarse bar per turn.
    for (const e of est) {
      const aIdx = agentIdxByKind.get(e.kind) ?? -1
      for (const t of e.tr.allTurns()) if (t.out > 0 && t.endMs > t.startMs) rawSteps.push({ start: t.startMs, end: t.endMs, out: t.out, agentIdx: aIdx, coarse: 1 })
    }
    rawSteps.sort((a, b) => a.end - b.end || a.start - b.start)
    const liveSteps = rawSteps.filter((x) => x.end > now - ACTIVE_MS)
    let pickedSteps: RawStep[]
    if (liveSteps.length > 0) {
      pickedSteps = liveSteps.slice(-24)
    } else {
      const turn = scopeTurn(allStates)
      const turnSteps = turn ? rawSteps.filter((x) => x.end >= turn.startMs && x.end <= turn.endMs) : rawSteps
      pickedSteps = (turnSteps.length ? turnSteps : rawSteps).slice(-24)
    }
    const stepsBase = pickedSteps.length ? Math.round(Math.min(...pickedSteps.map((x) => x.start))) : 0
    const stepTuples: StepTuple[] = pickedSteps.map((x) => [
      Math.max(0, Math.round(x.start - stepsBase)),
      Math.max(1, Math.round(x.end - x.start)),
      Math.max(0, Math.round(x.out)),
      x.agentIdx,
      x.coarse
    ])

    const snap: TelemetrySnapshot = {
      ...base,
      degraded: scopeFiles.some(fileDegraded),
      backfilling: scopeFiles.some((f) => f.bf !== null),
      mode: rates.mode,
      tps: round1(rates.tps),
      live: round1(rates.live) ?? 0,
      peak: round1(rates.peak),
      lastTurnTps: round1(rates.lastTurnTps),
      gen: rates.generatingSinceMs,
      spark: rates.spark,
      sparkKind: rates.sparkKind,
      stepsBase,
      steps: stepTuples,
      working: working.length + inferredInScope,
      b: toTuple(scopeB),
      g: scopeG,
      ctx: latest && latest.tail.contextTokens > 0 ? [latest.tail.contextTokens, latest.tail.contextWindow] : null,
      quota: quota === null ? null : Math.round(quota),
      agents: agentRows,
      sessions: sessionRows.slice(0, 20),
      sessionN: allSessions.length
    }
    return fitSnapshot(snap)
  }
}

function round1(v: number | null): number | null {
  return v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10
}

/** `s` cut to at most `maxChars` code points and `maxBytes` UTF-8 bytes, never inside a character. */
export function clip(s: string, maxBytes: number, maxChars = Number.POSITIVE_INFINITY): string {
  if (s.length <= maxChars && Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  let out = ''
  let bytes = 0
  let chars = 0
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (bytes + b > maxBytes || chars + 1 > maxChars) break
    out += ch
    bytes += b
    chars++
  }
  return out
}

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8')

/** `v` cut so its JSON encoding is at most `maxBytes`. */
function clipJson(v: string, maxBytes: number): string {
  if (jsonBytes(v) <= maxBytes) return v
  let out = ''
  for (const ch of v) {
    if (jsonBytes(out + ch) > maxBytes) break
    out += ch
  }
  return out
}

/**
 * Bounds every variable string, then trims lists until the JSON is at most 4,096 UTF-8 bytes.
 * The final check is on the complete serialized snapshot.
 */
export function fitSnapshot(s: TelemetrySnapshot): TelemetrySnapshot {
  if (s.agents.length > 8) s.agents = s.agents.slice(0, 8)
  if (s.sessions.length > 20) s.sessions = s.sessions.slice(0, 20)
  for (const a of s.agents) {
    a.k = clip(a.k, 32)
    a.m = clip(a.m, 64)
    for (const x of a.subs) x.m = clip(x.m, 48)
  }
  for (const x of s.sessions) {
    x.k = clip(x.k, 32)
    x.t = clip(x.t, 96, 32)
  }
  s.spark = clip(s.spark, 96)
  const rebaseSteps = () => {
    if (!s.steps.length) {
      s.stepsBase = 0
      return
    }
    let minOff = s.steps[0][0]
    for (const st of s.steps) if (st[0] < minOff) minOff = st[0]
    if (minOff > 0) {
      s.stepsBase += minOff
      for (const st of s.steps) st[0] -= minOff
    }
  }
  const clampStepAgents = () => {
    for (const st of s.steps) if (st[3] >= s.agents.length) st[3] = -1
  }
  if (s.steps.length > 24) {
    s.steps = s.steps.slice(-24)
    rebaseSteps()
  }
  clampStepAgents()
  const size = () => jsonBytes(s)
  if (size() <= SNAPSHOT_MAX_BYTES) return s
  while (size() > SNAPSHOT_MAX_BYTES && s.sessions.length > 3) s.sessions = s.sessions.slice(0, s.sessions.length - 2)
  if (size() > SNAPSHOT_MAX_BYTES && s.steps.length > 8) {
    s.steps = s.steps.slice(-8)
    rebaseSteps()
  }
  if (size() > SNAPSHOT_MAX_BYTES) for (const a of s.agents) a.subs = a.subs.slice(0, 1)
  if (size() > SNAPSHOT_MAX_BYTES) for (const x of s.sessions) x.t = clip(x.t, 24, 12)
  if (size() > SNAPSHOT_MAX_BYTES) for (const a of s.agents) a.m = clip(a.m, 24)
  if (size() > SNAPSHOT_MAX_BYTES && s.steps.length > 0) {
    s.steps = []
    s.stepsBase = 0
  }
  while (size() > SNAPSHOT_MAX_BYTES && s.agents.length > 1) {
    s.agents = s.agents.slice(0, -1)
    clampStepAgents()
  }
  while (size() > SNAPSHOT_MAX_BYTES && s.sessions.length > 0) s.sessions = s.sessions.slice(0, -1)
  if (size() > SNAPSHOT_MAX_BYTES) {
    s.agents = []
    clampStepAgents()
  }
  if (size() > SNAPSHOT_MAX_BYTES) s.spark = ''
  // Last resort: the identity fields themselves (escaped control characters can inflate them).
  if (size() > SNAPSHOT_MAX_BYTES) s.sel = clipJson(s.sel, 256)
  if (size() > SNAPSHOT_MAX_BYTES && s.ws !== null) s.ws = clipJson(s.ws, Math.max(0, SNAPSHOT_MAX_BYTES - (size() - jsonBytes(s.ws)) - 8))
  return s
}
