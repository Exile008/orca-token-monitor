// Token Monitor worker: lives only while a panel holds a `telemetry.attach` lease.
//
// - The panel keeps one `telemetry.attach` request in flight; the worker answers it after 95 s and
//   the panel reissues at once. While it is pending Orca's idle reaper leaves the worker alone; when
//   the panel closes its signal aborts and the worker stops every timer, flushes checkpoints and
//   closes every descriptor. Five minutes later Orca reaps the process.
// - No `contributes.events`, no status bar item: with the panel closed nothing starts this worker.
// - Every handler, timer and parse is wrapped: an uncaught throw would kill the process (V7).
// - Snapshots go out at most 20 per 10 s (latest wins per panel), each at most 4 KB.

import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import {
  LEASE_HOLD_MS,
  type AttachInput,
  type AttachOutput,
  type PokeInput,
  type PokeOutput,
  type SelectInput,
  type SelectOutput,
  type TelemetrySnapshot
} from './protocol.ts'
import { Engine, type HostLike, type WorkspaceState } from './engine.ts'
import { CHECKPOINT_KEY, defaultRoots, parseCheckpoints, type Roots } from './resolver.ts'

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

export type ServiceDeps = {
  host: HostLike
  storage: { get(key: string): Promise<unknown>; set(key: string, value: JsonValue): Promise<void> }
  post: (snapshot: TelemetrySnapshot, panel: string) => void
  log: (message: string) => void
  roots?: Roots
  now?: () => number
  holdMs?: number
}

type Lease = {
  panel: string
  ws: string | null
  sel: string
  resolve: (out: AttachOutput) => void
  timer: ReturnType<typeof setTimeout>
  signal: AbortSignal
  onAbort: () => void
}

const POST_CAPACITY = 20
const POST_WINDOW_MS = 10_000
const CHECKPOINT_DEBOUNCE_MS = 30_000
const LEASE_GRACE_MS = 3_000

/** Size of `v` as it travels: JSON-escaped UTF-8 (a control character costs six bytes). */
const jsonSize = (v: string) => Buffer.byteLength(JSON.stringify(v), 'utf8')
function cleanId(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 && jsonSize(v) <= 1024 ? v : null
}
function cleanSel(v: unknown): string {
  return typeof v === 'string' && v.length > 0 && jsonSize(v) <= 256 ? v : 'all'
}

export class TelemetryService {
  readonly engine: Engine
  private readonly deps: ServiceDeps
  private readonly now: () => number
  readonly leases = new Map<string, Lease>()
  private readonly prefs = new Map<string, { ws: string | null; sel: string }>()
  private readonly pokeDirty = new Set<string>()
  private rowsDirty = false
  private tickTimer: ReturnType<typeof setTimeout> | null = null
  private tickDueAt = 0
  private ticking = false
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private backfillHandle: ReturnType<typeof setImmediate> | null = null
  private lastBackfillPublish = 0
  private checkpointTimer: ReturnType<typeof setTimeout> | null = null
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  /** When each recent post went out: at most 20 inside any rolling 10 s, across all panels. */
  private postTimes: number[] = []
  private readonly pending = new Map<string, TelemetrySnapshot>()
  private readonly lastKey = new Map<string, string>()
  private rev = 0
  private readonly ready: Promise<void>
  /** True once the persisted checkpoints have been read; nothing is written before that. */
  private loaded = false
  private saveAfterLoad = false
  private lastSave: Promise<void> = Promise.resolve()
  private writesInFlight = 0
  private stopped = false
  posts = 0

  constructor(deps: ServiceDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.engine = new Engine(deps.host, deps.roots ?? defaultRoots(), this.now)
    this.ready = this.loadCheckpoints()
  }

  private async loadCheckpoints(): Promise<void> {
    try {
      const v = await this.deps.storage.get(CHECKPOINT_KEY)
      const map = parseCheckpoints(v)
      for (const [k, c] of map) if (!this.engine.store.checkpoints.has(k)) this.engine.store.checkpoints.set(k, c)
    } catch (e) {
      this.safeLog('checkpoint load failed: ' + errMsg(e))
    } finally {
      this.loaded = true
    }
    // A save that had to run before the load wrote only this run's entries: write the merge now.
    if (this.saveAfterLoad) {
      this.saveAfterLoad = false
      this.engine.store.checkpointsDirty = true
      this.guard(() => this.saveCheckpoints())
    }
  }

  private safeLog(m: string): void {
    try {
      this.deps.log(m)
    } catch {
      /* logging must never throw */
    }
  }

  // -------------------------------------------------------------------------------------------
  // Requests

  attach(input: AttachInput, ctx: PanelRequestContext): Promise<AttachOutput> {
    const panel = ctx.panel.id
    const ws = cleanId(input?.workspaceId)
    const sel = cleanSel(input?.selectedSessionId)
    const prev = this.leases.get(panel)
    if (prev) this.finish(prev, 'superseded')
    if (ctx.signal.aborted || this.stopped) return Promise.resolve({ ok: false, reason: this.stopped ? 'stopped' : 'aborted' })
    return new Promise<AttachOutput>((resolve) => {
      const lease: Lease = {
        panel,
        ws,
        sel,
        resolve,
        timer: setTimeout(() => this.guard(() => this.finish(lease, 'expired')), this.deps.holdMs ?? LEASE_HOLD_MS),
        signal: ctx.signal,
        onAbort: () => this.guard(() => this.finish(lease, 'aborted'))
      }
      ctx.signal.addEventListener('abort', lease.onAbort, { once: true })
      this.leases.set(panel, lease)
      this.prefs.set(panel, { ws, sel })
      if (this.graceTimer) {
        clearTimeout(this.graceTimer)
        this.graceTimer = null
      }
      if (ws) {
        const st = this.engine.workspace(ws)
        if (!st.discoveredAt) this.pokeDirty.add(ws)
      }
      this.lastKey.delete(panel)
      this.scheduleTick(0)
      if (this.engine.store.backfilling) this.ensureBackfill()
    })
  }

  private finish(lease: Lease, reason: AttachOutput['reason']): void {
    clearTimeout(lease.timer)
    lease.signal.removeEventListener('abort', lease.onAbort)
    if (this.leases.get(lease.panel) === lease) {
      this.leases.delete(lease.panel)
      if (reason === 'aborted') {
        this.pending.delete(lease.panel)
        this.lastKey.delete(lease.panel)
        this.prefs.delete(lease.panel)
      }
      if (this.leases.size === 0 && reason !== 'superseded') {
        if (reason === 'expired') {
          // The panel reissues at once; only stop if it does not.
          if (this.graceTimer) clearTimeout(this.graceTimer)
          this.graceTimer = setTimeout(() => this.guard(() => (this.leases.size === 0 ? this.stopActivity() : undefined)), LEASE_GRACE_MS)
        } else this.stopActivity()
      }
    }
    try {
      lease.resolve({ ok: reason === 'expired' || reason === 'superseded', reason })
    } catch {
      /* already settled */
    }
  }

  select(input: SelectInput, ctx: PanelRequestContext): SelectOutput {
    const panel = ctx.panel.id
    const ws = cleanId(input?.workspaceId)
    const sel = cleanSel(input?.selectedSessionId)
    this.prefs.set(panel, { ws, sel })
    const lease = this.leases.get(panel)
    if (lease) {
      lease.ws = ws
      lease.sel = sel
    }
    if (!ws) return { ok: true, snapshot: null }
    const st = this.engine.workspace(ws)
    if (!st.discoveredAt) this.pokeDirty.add(ws)
    if (this.leases.size > 0) this.scheduleTick(0)
    if (!st.discoveredAt) return { ok: true, snapshot: null }
    const snap = this.engine.snapshot(ws, sel, ++this.rev)
    this.lastKey.set(panel, keyOf(snap))
    this.pending.delete(panel)
    return { ok: true, snapshot: snap }
  }

  poke(input: PokeInput): PokeOutput {
    const ws = cleanId(input?.workspaceId)
    if (input?.kind === 'workspace') {
      this.rowsDirty = true
      if (ws) this.pokeDirty.add(ws)
      if (this.leases.size > 0) this.scheduleTick(50)
      return { ok: true }
    }
    const sid = cleanId(input?.sessionId)
    const state = typeof input?.state === 'string' ? input.state : null
    this.engine.applyAgentHint(ws, sid, state)
    for (const l of this.leases.values()) if (l.ws && (!ws || l.ws === ws || this.engine.workspaces.get(l.ws)?.row?.id === ws)) this.pokeDirty.add(l.ws)
    if (this.leases.size > 0) this.scheduleTick(250)
    return { ok: true }
  }

  // -------------------------------------------------------------------------------------------
  // Tick loop

  private guard(fn: () => unknown): void {
    try {
      const r = fn()
      if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch((e) => this.safeLog('async error: ' + errMsg(e)))
    } catch (e) {
      this.safeLog('error: ' + errMsg(e))
    }
  }

  private scheduleTick(delayMs: number): void {
    if (this.stopped || this.leases.size === 0) return
    const due = this.now() + delayMs
    if (this.tickTimer && this.tickDueAt <= due) return
    if (this.tickTimer) clearTimeout(this.tickTimer)
    this.tickDueAt = due
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null
      this.guard(() => this.tick())
    }, delayMs)
  }

  private activeWorkspaces(): WorkspaceState[] {
    const ids = new Set<string>()
    for (const l of this.leases.values()) if (l.ws) ids.add(l.ws)
    return [...ids].map((id) => this.engine.workspace(id))
  }

  async tick(): Promise<void> {
    if (this.ticking) {
      this.scheduleTick(200)
      return
    }
    this.ticking = true
    let nextDelay = 10_000
    try {
      await this.ready
      const forceRows = this.rowsDirty
      this.rowsDirty = false
      for (const ws of this.activeWorkspaces()) {
        if (this.leases.size === 0) break
        const now = this.now()
        const working = this.engine.workingCount(ws) > 0
        const due = !ws.discoveredAt || this.pokeDirty.has(ws.id) || now - ws.discoveredAt > (working ? 5_000 : 30_000)
        if (due) {
          this.pokeDirty.delete(ws.id)
          try {
            await this.engine.discover(ws, { forceRows })
          } catch (e) {
            this.safeLog('discover failed: ' + errMsg(e))
          }
        }
        if (this.leases.size === 0) break
        this.engine.poll(ws)
        nextDelay = Math.min(nextDelay, this.cadence(ws))
      }
      if (this.leases.size > 0) {
        this.engine.store.pool.closeIdle(this.now(), 60_000)
        if (this.engine.store.backfilling) this.ensureBackfill()
        this.publish()
        if (this.engine.store.checkpointsDirty) this.scheduleCheckpointSave()
      }
    } catch (e) {
      this.safeLog('tick failed: ' + errMsg(e))
    } finally {
      this.ticking = false
      if (this.leases.size > 0) this.scheduleTick(this.pokeDirty.size ? 50 : nextDelay)
    }
  }

  /** 1 s while an agent works, 2 s shortly after activity, else one stat pass per 10 s. */
  private cadence(ws: WorkspaceState): number {
    if (this.engine.workingCount(ws) > 0) return 1_000
    const now = this.now()
    for (const p of ws.files) {
      const f = this.engine.store.files.get(p)
      if (f && (now - f.lastGrowthMs < 30_000 || now - f.tail.lastEventMs < 40_000)) return 2_000
    }
    return 10_000
  }

  private ensureBackfill(): void {
    if (this.backfillHandle || this.leases.size === 0 || this.stopped) return
    this.backfillHandle = setImmediate(() => {
      this.backfillHandle = null
      this.guard(() => {
        if (this.leases.size === 0) return
        const more = this.engine.store.backfillStep(this.now())
        this.engine.rev++
        const now = this.now()
        if (!more || now - this.lastBackfillPublish > 250) {
          this.lastBackfillPublish = now
          this.publish()
        }
        if (more) this.ensureBackfill()
        else this.scheduleCheckpointSave()
      })
    })
  }

  // -------------------------------------------------------------------------------------------
  // Posting: token bucket, latest wins per panel

  private publish(): void {
    for (const l of this.leases.values()) {
      if (!l.ws) continue
      const ws = this.engine.workspaces.get(l.ws)
      if (!ws || !ws.discoveredAt) continue
      const snap = this.engine.snapshot(l.ws, l.sel, this.rev + 1)
      const key = keyOf(snap)
      if (this.lastKey.get(l.panel) === key) {
        // Back to what this panel already shows: a queued newer value is superseded, never sent.
        this.pending.delete(l.panel)
        continue
      }
      this.rev++
      this.pending.set(l.panel, snap)
    }
    this.flushPosts()
  }

  private flushPosts(): void {
    const now = this.now()
    const times = this.postTimes
    while (times.length && times[0] <= now - POST_WINDOW_MS) times.shift()
    for (const [panel, snap] of [...this.pending]) {
      if (times.length >= POST_CAPACITY) break
      if (!this.leases.has(panel)) {
        this.pending.delete(panel)
        continue
      }
      this.pending.delete(panel)
      this.lastKey.set(panel, keyOf(snap))
      times.push(now)
      try {
        this.deps.post(snap, panel)
        this.posts++
      } catch (e) {
        this.safeLog('post failed: ' + errMsg(e))
      }
    }
    if (this.pending.size > 0 && !this.flushTimer && this.leases.size > 0 && times.length) {
      const wait = times[0] + POST_WINDOW_MS - now + 1
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        this.guard(() => this.flushPosts())
      }, Math.max(50, wait))
    }
  }

  // -------------------------------------------------------------------------------------------
  // Checkpoints and shutdown

  private scheduleCheckpointSave(): void {
    if (this.checkpointTimer || this.stopped) return
    this.checkpointTimer = setTimeout(() => {
      this.checkpointTimer = null
      this.guard(() => this.saveCheckpoints())
    }, CHECKPOINT_DEBOUNCE_MS)
  }

  /**
   * Writes `checkpoints.v1` when anything changed. Before the persisted list has been read, an
   * unchanged store writes nothing (so an early close can never replace history with `[]`); a
   * changed one writes now and again, merged, once the load finishes.
   */
  saveCheckpoints(): Promise<void> {
    const store = this.engine.store
    let dirty = store.checkpointsDirty
    for (const f of store.files.values()) if (f.dirty && f.opened) dirty = true
    if (!dirty) return this.lastSave
    if (!this.loaded) this.saveAfterLoad = true
    const list = store.checkpointList()
    store.checkpointsDirty = false
    for (const f of store.files.values()) f.dirty = false
    const json = JSON.parse(JSON.stringify(list)) as JsonValue
    // Writes are serialized: a newer list never races an older one, so the older can never land
    // last. With nothing in flight the write starts at once (synchronously).
    const failed = (e: unknown) => {
      store.checkpointsDirty = true // keep it for the next save
      this.safeLog('checkpoint save failed: ' + errMsg(e))
    }
    const idle = this.writesInFlight === 0
    this.writesInFlight++
    const done = () => {
      this.writesInFlight--
    }
    if (idle) {
      let started: Promise<void>
      try {
        started = Promise.resolve(this.deps.storage.set(CHECKPOINT_KEY, json))
      } catch (e) {
        started = Promise.reject(e)
      }
      this.lastSave = started.catch(failed).finally(done)
    } else
      this.lastSave = this.lastSave
        .then(() => this.deps.storage.set(CHECKPOINT_KEY, json))
        .catch(failed)
        .finally(done)
    return this.lastSave
  }

  /** No lease left: stop timers and backfill, flush checkpoints, close every descriptor. */
  private stopActivity(): void {
    if (this.tickTimer) clearTimeout(this.tickTimer)
    this.tickTimer = null
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    if (this.graceTimer) clearTimeout(this.graceTimer)
    this.graceTimer = null
    if (this.checkpointTimer) clearTimeout(this.checkpointTimer)
    this.checkpointTimer = null
    if (this.backfillHandle) clearImmediate(this.backfillHandle)
    this.backfillHandle = null
    this.pending.clear()
    this.guard(() => this.saveCheckpoints())
    this.engine.store.pause()
  }

  /** `deactivate()`: answer every lease, flush checkpoints (bounded), release everything. */
  async shutdown(): Promise<void> {
    this.stopped = true
    for (const l of [...this.leases.values()]) this.finish(l, 'stopped')
    this.stopActivity()
    let deadline: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([this.saveCheckpoints(), new Promise<void>((r) => (deadline = setTimeout(r, 1_500)))])
    } catch (e) {
      this.safeLog('checkpoint save failed: ' + errMsg(e))
    } finally {
      if (deadline) clearTimeout(deadline)
    }
    this.engine.store.pause()
  }

  /** Open descriptors and live timers (for tests and the zero-idle contract). */
  activity(): { fds: number; timers: number; leases: number } {
    const timers = [this.tickTimer, this.flushTimer, this.graceTimer, this.checkpointTimer, this.backfillHandle].filter(Boolean).length
    return { fds: this.engine.store.pool.size, timers, leases: this.leases.size }
  }
}

function keyOf(s: TelemetrySnapshot): string {
  const { at: _at, rev: _rev, ...rest } = s
  void _at
  void _rev
  return JSON.stringify(rest)
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

let service: TelemetryService | null = null

export default function activate(orca: OrcaWorkerApi): void {
  service = new TelemetryService({
    host: { call: (method, params) => (orca.host.call as (m: string, p?: unknown) => Promise<unknown>)(method, params) },
    storage: { get: (k) => orca.storage.get(k), set: (k, v) => orca.storage.set(k, v) },
    post: (snapshot, panel) => orca.panels.post('telemetry.snapshot', snapshot, { panel }),
    log: (m) => orca.log(m)
  })
  const svc = service
  orca.panels.handle('telemetry.attach', (input, ctx) => {
    try {
      return svc.attach(input, ctx)
    } catch (e) {
      orca.log('attach failed: ' + errMsg(e))
      return { ok: false, reason: 'stopped' } as AttachOutput
    }
  })
  orca.panels.handle('telemetry.select', (input, ctx) => {
    try {
      return svc.select(input, ctx)
    } catch (e) {
      orca.log('select failed: ' + errMsg(e))
      return { ok: false, snapshot: null }
    }
  })
  orca.panels.handle('telemetry.poke', (input) => {
    try {
      return svc.poke(input)
    } catch (e) {
      orca.log('poke failed: ' + errMsg(e))
      return { ok: false }
    }
  })
}

export async function deactivate(): Promise<void> {
  const svc = service
  service = null
  if (!svc) return
  try {
    await svc.shutdown()
  } catch {
    /* deactivate must not throw */
  }
}
