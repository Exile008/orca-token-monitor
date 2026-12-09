// Token Monitor HTML panel controller: lease lifecycle, visibility-gated worker release,
// workspace-scoped persistence, editor numeral font verification, and delegated input handling.
// `createPanelController` is pure-interface so Node tests verify every lifecycle edge without a browser.

import { paintChartOps, patchRoot } from './dom.ts'
import { detectLang } from './format.ts'
import {
  FOCUSED_WORKSPACE,
  LEASE_TIMEOUT_MS,
  type AttachInput,
  type AttachOutput,
  type PokeInput,
  type SelectInput,
  type SelectOutput,
  type TelemetrySnapshot
} from './protocol.ts'
import { buildChartOps, renderPanel, type ChartOp, type VNode } from './view.ts'
import {
  buildViewModel,
  createInitialPanelState,
  formatMarkdownSummary,
  hitTestChartBar,
  isSnapshot,
  type PanelState,
  type PanelViewModel,
  type TextSize
} from './viewmodel.ts'

export const BACKOFF_MS = [250, 1000, 4000] as const
export const PERSIST_EVERY_MS = 15_000
export const HIDDEN_RELEASE_MS = 60_000
const MAX_STORED_WORKSPACES = 8
const PREFS_KEY = 'prefs.v2'
const WS_INDEX_KEY = 'wsIndex.v2'
const FIXTURE_KEY = 'dev.fixture'

type Disposable = { dispose(): void }

export type ControllerDeps = {
  locale: string
  now?: () => number
  hiddenReleaseMs?: number
  readWorkspaceContext: () => Promise<{ workspaceId?: string } | null>
  readTypography?: () => Promise<{ cssFontFamily?: string } | null>
  requestAttach: (input: AttachInput, opts: { timeoutMs: number; signal: AbortSignal }) => Promise<AttachOutput>
  requestSelect: (input: SelectInput) => Promise<SelectOutput>
  requestPoke: (input: PokeInput) => Promise<unknown>
  onSnapshot: (fn: (s: TelemetrySnapshot) => void) => Disposable
  onWorkspaceChanged: (fn: (p: { context: { workspaceId?: string } | null }) => void) => Disposable
  onAgentStatusChanged: (
    fn: (p: { workspaceId: string | null; workspaceListId?: string; sessionId?: string | null; state: string }) => void
  ) => Disposable
  onTypographyChanged?: (fn: (p: { cssFontFamily?: string }) => void) => Disposable
  onThemeChanged?: (fn: () => void) => Disposable
  storageGet: (key: string) => Promise<unknown>
  storageSet: (key: string, value: unknown) => Promise<unknown>
  storageDelete: (key: string) => Promise<unknown>
  localGet?: (key: string) => string | null
  localSet?: (key: string, val: string) => void
  isHidden?: () => boolean
  copyText?: (text: string) => Promise<'copied' | 'saved' | 'failed'>
  applyEditorMonoFont?: (cssFontFamily: string) => void
  onRender: (vm: PanelViewModel, vnode: VNode, ops: ChartOp[], animateChart: boolean) => void
}

function wsHash(wsId: string | null): string {
  if (!wsId) return 'none'
  let h = 0x811c9dc5
  for (let i = 0; i < wsId.length; i++) {
    h ^= wsId.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

const snapKeyOf = (wsId: string | null) => `snap.v2:${wsHash(wsId)}`
const selKeyOf = (wsId: string | null) => `sel.v2:${wsHash(wsId)}`

function isRedactedWorkspace(wsId: string | null | undefined): boolean {
  return wsId === FOCUSED_WORKSPACE || (typeof wsId === 'string' && wsId.startsWith('opaque:'))
}

function workspaceIdFromContext(ctx: { workspaceId?: string } | null | undefined): string | null {
  if (!ctx) return null
  return typeof ctx.workspaceId === 'string' && ctx.workspaceId.length > 0 ? ctx.workspaceId : FOCUSED_WORKSPACE
}

type StoredPrefs = { textSize?: TextSize; compact?: boolean }

function parsePrefs(raw: unknown): StoredPrefs {
  if (!raw || typeof raw !== 'object') return {}
  const o = raw as Record<string, unknown>
  const textSize = o.textSize === 'small' || o.textSize === 'default' || o.textSize === 'large' ? o.textSize : undefined
  const compact = typeof o.compact === 'boolean' ? o.compact : undefined
  return { textSize, compact }
}

export type PanelController = {
  readonly state: PanelState
  start(): Promise<void>
  dispose(): void
  selectSession(sessionId: string): void
  setTextSize(size: TextSize): void
  toggleCompact(): void
  focusAgent(kind: string | null): void
  toggleAgentDetails(kind: string): void
  toggleSessionsOpen(): void
  inspectStep(stepIndex: number | null): void
  stepByKey(delta: -1 | 1): void
  setViewport(widthPx: number, heightPx: number, chartWidthPx: number, chartHeightPx: number): void
  onVisibilityChanged(): void
  copySummary(): Promise<'copied' | 'saved' | 'failed'>
  latestViewModel(): PanelViewModel
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

export function createPanelController(deps: ControllerDeps): PanelController {
  const now = deps.now ?? Date.now
  const state: PanelState = createInitialPanelState({ lang: detectLang(deps.locale), nowMs: now() })
  const rootAbort = new AbortController()
  const subs: Disposable[] = []
  let leaseAbort: AbortController | null = null
  let leaseRunning = false
  let fixtureLocked = false
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null
  let pokeTimer: ReturnType<typeof setTimeout> | null = null
  let lastHint: { workspaceId: string | null; sessionId: string | null; state: string | null } | null = null
  let lastPersistAt = 0
  let forcePersist = false
  let selectSeq = 0
  let wsList: string[] = []
  let lastVm: PanelViewModel = buildViewModel(state)

  function render(animateChart = false): void {
    try {
      state.nowMs = now()
      const vm = buildViewModel(state)
      lastVm = vm
      const tree = renderPanel(vm)
      const ops = vm.kind === 'ready' ? buildChartOps(vm.chart, vm.lang) : []
      deps.onRender(vm, tree, ops, animateChart)
    } catch {
      /* never blank the last good render on an unexpected error */
    }
  }

  async function rememberWorkspaceKey(hash: string): Promise<void> {
    wsList = [hash, ...wsList.filter((x) => x !== hash)]
    const evicted = wsList.slice(MAX_STORED_WORKSPACES)
    wsList = wsList.slice(0, MAX_STORED_WORKSPACES)
    await deps.storageSet(WS_INDEX_KEY, wsList).catch(() => undefined)
    for (const old of evicted) {
      await deps.storageDelete(`snap.v2:${old}`).catch(() => undefined)
      await deps.storageDelete(`sel.v2:${old}`).catch(() => undefined)
    }
  }

  function persistSnapshot(s: TelemetrySnapshot): void {
    if (!s.ws) return
    const k = snapKeyOf(s.ws)
    try {
      deps.localSet?.(k, JSON.stringify(s))
    } catch {
      /* opaque iframe mode refuses localStorage */
    }
    void deps.storageSet(k, s).catch(() => undefined)
    void rememberWorkspaceKey(wsHash(s.ws))
  }

  function savePrefs(): void {
    const p: StoredPrefs = { textSize: state.textSize, compact: state.compact }
    try {
      deps.localSet?.(PREFS_KEY, JSON.stringify(p))
    } catch {
      /* ignore */
    }
    void deps.storageSet(PREFS_KEY, p).catch(() => undefined)
  }

  function applySnapshot(s: unknown): void {
    if (fixtureLocked || !isSnapshot(s)) return
    const redactedAdopt = isRedactedWorkspace(state.workspaceId) && typeof s.ws === 'string' && s.ws.startsWith('opaque:')
    if (redactedAdopt && s.ws !== state.workspaceId) {
      state.workspaceId = s.ws
      state.selectedSessionId = s.sel
      state.live = null
      state.persisted = null
      state.selectedStep = null
      state.focusedAgent = null
      forcePersist = true
    } else if (s.ws !== state.workspaceId || s.sel !== state.selectedSessionId) {
      return
    }
    const prev = state.live
    const prevRev = prev?.rev ?? -1
    state.live = s
    state.persisted = s
    if (state.selectedStep !== null && s.steps.length === 0) state.selectedStep = null
    if (state.focusedAgent !== null && !s.agents.some((a) => a.k === state.focusedAgent)) state.focusedAgent = null
    const t = now()
    const wentIdle = prev !== null && prev.working > 0 && s.working === 0
    if (forcePersist || wentIdle || t - lastPersistAt >= PERSIST_EVERY_MS) {
      forcePersist = false
      lastPersistAt = t
      persistSnapshot(s)
    }
    render(prev !== null && s.rev !== prevRev)
  }

  function requestSelect(): void {
    if (fixtureLocked || rootAbort.signal.aborted) return
    const seq = ++selectSeq
    const ws = state.workspaceId ?? null
    const sel = state.selectedSessionId
    deps
      .requestSelect({ workspaceId: ws, selectedSessionId: sel })
      .then((r) => {
        if (seq === selectSeq && r && r.snapshot) applySnapshot(r.snapshot)
      })
      .catch(() => {
        /* leaseLoop recovers the worker */
      })
  }

  async function loadWorkspaceCache(wsId: string | null): Promise<void> {
    if (!wsId || wsId === FOCUSED_WORKSPACE) {
      state.persisted = null
      state.selectedSessionId = 'all'
      return
    }
    let cachedSel: unknown = null
    let cachedSnap: unknown = null
    try {
      const lSel = deps.localGet?.(selKeyOf(wsId))
      if (lSel) cachedSel = JSON.parse(lSel)
      const lSnap = deps.localGet?.(snapKeyOf(wsId))
      if (lSnap) cachedSnap = JSON.parse(lSnap)
    } catch {
      /* fall through to orca.storage */
    }
    const [sSel, sSnap] = await Promise.all([
      deps.storageGet(selKeyOf(wsId)).catch(() => null),
      deps.storageGet(snapKeyOf(wsId)).catch(() => null)
    ])
    const finalSel = typeof sSel === 'string' && sSel.length > 0 ? sSel : typeof cachedSel === 'string' && cachedSel.length > 0 ? cachedSel : 'all'
    const rawSnap = sSnap ?? cachedSnap
    state.selectedSessionId = finalSel
    state.persisted = isSnapshot(rawSnap) && rawSnap.ws === wsId && rawSnap.sel === finalSel ? rawSnap : null
  }

  async function changeWorkspace(id: string | null): Promise<void> {
    if (fixtureLocked) return
    if (id === state.workspaceId) return
    state.workspaceId = id
    state.live = null
    state.selectedStep = null
    state.focusedAgent = null
    await loadWorkspaceCache(id)
    render(false)
    requestSelect()
  }

  function stopLease(): void {
    if (leaseAbort) {
      leaseAbort.abort()
      leaseAbort = null
    }
    leaseRunning = false
  }

  function ensureLease(): void {
    if (fixtureLocked || leaseRunning || rootAbort.signal.aborted) return
    if (deps.isHidden?.()) return
    const ac = new AbortController()
    leaseAbort = ac
    leaseRunning = true
    void (async () => {
      let failures = 0
      while (!ac.signal.aborted && !rootAbort.signal.aborted) {
        const started = now()
        try {
          await deps.requestAttach(
            { workspaceId: state.workspaceId ?? null, selectedSessionId: state.selectedSessionId },
            { timeoutMs: LEASE_TIMEOUT_MS, signal: ac.signal }
          )
          failures = 0
          if (now() - started < 1000) await sleep(1000, ac.signal)
        } catch {
          if (ac.signal.aborted || rootAbort.signal.aborted) break
          const wait = BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]
          failures++
          await sleep(wait, ac.signal)
          if (!ac.signal.aborted) requestSelect()
        }
      }
    })().finally(() => {
      if (leaseAbort === ac) {
        leaseAbort = null
        leaseRunning = false
      }
    })
  }

  function onVisibilityChanged(): void {
    if (fixtureLocked || rootAbort.signal.aborted) return
    const hidden = Boolean(deps.isHidden?.())
    if (hidden) {
      if (!hiddenTimer) {
        hiddenTimer = setTimeout(() => {
          hiddenTimer = null
          if (deps.isHidden?.()) {
            stopLease()
            state.live = null
            render(false)
          }
        }, deps.hiddenReleaseMs ?? HIDDEN_RELEASE_MS)
      }
    } else {
      if (hiddenTimer) {
        clearTimeout(hiddenTimer)
        hiddenTimer = null
      }
      if (!leaseRunning) {
        ensureLease()
        requestSelect()
      }
    }
  }

  async function start(): Promise<void> {
    // 0. Fast local mirror paint before async storage round-trip.
    try {
      const rawPrefs = deps.localGet?.(PREFS_KEY)
      if (rawPrefs) {
        const p = parsePrefs(JSON.parse(rawPrefs))
        if (p.textSize) state.textSize = p.textSize
        if (p.compact !== undefined) state.compact = p.compact
      }
    } catch {
      /* ignore */
    }
    render(false)

    // 1. Check deterministic screenshot fixture mode (`dev.fixture`) and persisted preferences.
    const [fixtureRaw, storedPrefs, storedIndex] = await Promise.all([
      deps.storageGet(FIXTURE_KEY).catch(() => null),
      deps.storageGet(PREFS_KEY).catch(() => null),
      deps.storageGet(WS_INDEX_KEY).catch(() => null)
    ])
    if (Array.isArray(storedIndex)) wsList = storedIndex.filter((x): x is string => typeof x === 'string').slice(0, MAX_STORED_WORKSPACES)
    const p = parsePrefs(storedPrefs)
    if (p.textSize) state.textSize = p.textSize
    if (p.compact !== undefined) state.compact = p.compact

    if (isSnapshot(fixtureRaw)) {
      fixtureLocked = true
      state.workspaceId = fixtureRaw.ws
      state.selectedSessionId = fixtureRaw.sel
      state.live = fixtureRaw
      state.persisted = fixtureRaw
      render(false)
      return
    }

    // 2. Editor typography (family for numerals only; never font size).
    if (deps.readTypography && deps.applyEditorMonoFont) {
      deps
        .readTypography()
        .then((t) => {
          if (t?.cssFontFamily) deps.applyEditorMonoFont?.(t.cssFontFamily)
        })
        .catch(() => undefined)
    }
    if (deps.onTypographyChanged && deps.applyEditorMonoFont) {
      subs.push(
        deps.onTypographyChanged((t) => {
          if (t?.cssFontFamily) deps.applyEditorMonoFont?.(t.cssFontFamily)
        })
      )
    }
    if (deps.onThemeChanged) {
      subs.push(deps.onThemeChanged(() => render(false)))
    }

    // 3. Subscriptions: worker posts, workspace focus, coalesced agent hints.
    subs.push(
      deps.onSnapshot((s) => {
        try {
          applySnapshot(s)
        } catch {
          /* malformed post must never break panel */
        }
      })
    )
    subs.push(
      deps.onWorkspaceChanged((ev) => {
        const id = workspaceIdFromContext(ev?.context)
        if (id === FOCUSED_WORKSPACE && isRedactedWorkspace(state.workspaceId)) {
          deps.requestPoke({ kind: 'workspace', workspaceId: FOCUSED_WORKSPACE }).catch(() => undefined)
          return
        }
        void changeWorkspace(id)
        deps.requestPoke({ kind: 'workspace', workspaceId: id }).catch(() => undefined)
      })
    )
    subs.push(
      deps.onAgentStatusChanged((ev) => {
        lastHint = { workspaceId: ev.workspaceId ?? ev.workspaceListId ?? null, sessionId: ev.sessionId ?? null, state: ev.state }
        if (pokeTimer) return
        pokeTimer = setTimeout(() => {
          pokeTimer = null
          if (rootAbort.signal.aborted || !lastHint) return
          deps.requestPoke({ kind: 'agent', ...lastHint }).catch(() => undefined)
        }, 300)
      })
    )

    // 4. Initial workspace resolution + first cached paint + live lease.
    try {
      const ctx = await deps.readWorkspaceContext()
      const wsId = workspaceIdFromContext(ctx)
      if (state.workspaceId === undefined) {
        state.workspaceId = wsId
        await loadWorkspaceCache(wsId)
        render(false)
      }
    } catch {
      if (state.workspaceId === undefined) {
        state.workspaceId = null
        render(false)
      }
    }

    if (!rootAbort.signal.aborted) {
      requestSelect()
      onVisibilityChanged()
      if (!deps.isHidden?.()) ensureLease()
    }
  }

  function selectSession(sessionId: string): void {
    const clean = sessionId || 'all'
    if (clean === state.selectedSessionId) return
    state.selectedSessionId = clean
    state.live = null
    state.persisted = null
    state.selectedStep = null
    forcePersist = true
    if (state.workspaceId) {
      const k = selKeyOf(state.workspaceId)
      try {
        deps.localSet?.(k, JSON.stringify(clean))
      } catch {
        /* ignore */
      }
      void deps.storageSet(k, clean).catch(() => undefined)
    }
    render(false)
    // Reissue lease with new selection or update via select immediately.
    requestSelect()
  }

  function setTextSize(size: TextSize): void {
    if (state.textSize === size) return
    state.textSize = size
    savePrefs()
    render(false)
  }

  function toggleCompact(): void {
    state.compact = !state.compact
    savePrefs()
    render(false)
  }

  function focusAgent(kind: string | null): void {
    const next = !kind || state.focusedAgent === kind ? null : kind
    state.focusedAgent = next
    render(false)
  }

  function toggleAgentDetails(kind: string): void {
    const next = new Set(state.openAgents)
    if (next.has(kind)) next.delete(kind)
    else next.add(kind)
    state.openAgents = next
    render(false)
  }

  function toggleSessionsOpen(): void {
    const cur = state.sessionsOpen !== null ? state.sessionsOpen : lastVm.kind === 'ready' ? lastVm.sessionsOpen : false
    state.sessionsOpen = !cur
    render(false)
  }

  function inspectStep(stepIndex: number | null): void {
    if (state.selectedStep === stepIndex) return
    state.selectedStep = stepIndex
    render(false)
  }

  function stepByKey(delta: -1 | 1): void {
    if (lastVm.kind !== 'ready' || lastVm.chart.bars.length === 0) return
    const bars = lastVm.chart.bars
    if (state.selectedStep === null) {
      inspectStep(delta < 0 ? bars[bars.length - 1].index : bars[0].index)
      return
    }
    const pos = bars.findIndex((b) => b.index === state.selectedStep)
    const nextPos = pos < 0 ? bars.length - 1 : Math.max(0, Math.min(bars.length - 1, pos + delta))
    inspectStep(bars[nextPos].index)
  }

  function setViewport(widthPx: number, heightPx: number, chartWidthPx: number, chartHeightPx: number): void {
    const w = Math.max(180, Math.round(widthPx))
    const h = Math.max(120, Math.round(heightPx))
    const cw = Math.max(120, Math.round(chartWidthPx))
    const ch = Math.max(48, Math.round(chartHeightPx))
    if (w === state.widthPx && h === state.heightPx && cw === state.chartWidthPx && ch === state.chartHeightPx) return
    state.widthPx = w
    state.heightPx = h
    state.chartWidthPx = cw
    state.chartHeightPx = ch
    render(false)
  }

  async function copySummary(): Promise<'copied' | 'saved' | 'failed'> {
    if (lastVm.kind !== 'ready' || !deps.copyText) return 'failed'
    const md = formatMarkdownSummary(lastVm.snap, state.lang)
    const res = await deps.copyText(md).catch(() => 'failed' as const)
    if (res === 'copied' || res === 'saved') {
      state.copyStatus = res
      render(false)
      if (copyResetTimer) clearTimeout(copyResetTimer)
      copyResetTimer = setTimeout(() => {
        copyResetTimer = null
        state.copyStatus = 'idle'
        render(false)
      }, 1800)
    }
    return res
  }

  function dispose(): void {
    rootAbort.abort()
    stopLease()
    if (hiddenTimer) clearTimeout(hiddenTimer)
    if (copyResetTimer) clearTimeout(copyResetTimer)
    if (pokeTimer) clearTimeout(pokeTimer)
    for (const s of subs) {
      try {
        s.dispose()
      } catch {
        /* ignore */
      }
    }
    subs.length = 0
  }

  return {
    state,
    start,
    dispose,
    selectSession,
    setTextSize,
    toggleCompact,
    focusAgent,
    toggleAgentDetails,
    toggleSessionsOpen,
    inspectStep,
    stepByKey,
    setViewport,
    onVisibilityChanged,
    copySummary,
    latestViewModel: () => lastVm
  }
}

// -------------------------------------------------------------------------------------------------
// Browser bootstrap (runs only inside Orca's HTML panel frame)

function verifyAndApplyEditorMono(cssFontFamily: string): void {
  try {
    const trimmed = cssFontFamily.trim()
    if (!trimmed) {
      document.documentElement.style.removeProperty('--tm-editor-mono')
      return
    }
    const firstFamily = trimmed.split(',')[0]?.trim() ?? ''
    if (firstFamily && document.fonts && typeof document.fonts.check === 'function') {
      if (!document.fonts.check(`13px ${firstFamily}`)) {
        document.documentElement.style.removeProperty('--tm-editor-mono')
        return
      }
    }
    // Verify equal advance on '0', '1', and 'M' so proportional display fonts never misalign columns.
    const probe = document.createElement('canvas').getContext('2d')
    if (probe) {
      probe.font = `13px ${trimmed}`
      const w0 = probe.measureText('00000').width
      const w1 = probe.measureText('11111').width
      const wM = probe.measureText('MMMMM').width
      const hi = Math.max(w0, w1, wM)
      const lo = Math.min(w0, w1, wM)
      if (hi <= 0 || (hi - lo) / hi > 0.015) {
        document.documentElement.style.removeProperty('--tm-editor-mono')
        return
      }
    }
    document.documentElement.style.setProperty('--tm-editor-mono', trimmed)
  } catch {
    document.documentElement.style.removeProperty('--tm-editor-mono')
  }
}

function tryExecCopy(text: string): boolean {
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-9999px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function interpolateOps(prev: readonly ChartOp[], next: readonly ChartOp[], t: number): ChartOp[] {
  if (t >= 1 || prev.length !== next.length) return [...next]
  const ease = 1 - Math.pow(1 - t, 3)
  return next.map((op, i) => {
    const p = prev[i]
    if (op.kind === 'bar' && p && p.kind === 'bar' && p.palette === op.palette) {
      return {
        ...op,
        x: p.x + (op.x - p.x) * ease,
        y: p.y + (op.y - p.y) * ease,
        w: p.w + (op.w - p.w) * ease,
        h: p.h + (op.h - p.h) * ease
      }
    }
    return op
  })
}

function bootBrowserPanel(): void {
  const app = document.getElementById('app')
  if (!app || typeof orca === 'undefined') return
  document.documentElement.lang = orca.locale || 'en'
  const syncDpr = () => {
    const dpr = Math.max(1, window.devicePixelRatio || 1)
    document.documentElement.style.setProperty('--tm-dpr', String(dpr))
  }
  syncDpr()

  let currentOps: ChartOp[] = []
  let prevOps: ChartOp[] = []
  let tweenRaf = 0
  let canvasDeviceW = 0
  let canvasDeviceH = 0
  let canvasCssW = 326
  let canvasCssH = 68
  let observedCanvas: HTMLCanvasElement | null = null

  const drawCurrent = (ops: readonly ChartOp[]) => {
    const canvas = document.getElementById('tm-rate-canvas')
    if (!(canvas instanceof HTMLCanvasElement)) return
    const dpr = Math.max(1, window.devicePixelRatio || 1)
    const rect = canvas.getBoundingClientRect()
    const cw = rect.width > 0 ? rect.width : canvasCssW
    const ch = rect.height > 0 ? rect.height : canvasCssH
    const dw = canvasDeviceW > 0 && observedCanvas === canvas ? canvasDeviceW : Math.round(cw * dpr)
    const dh = canvasDeviceH > 0 && observedCanvas === canvas ? canvasDeviceH : Math.round(ch * dpr)
    paintChartOps(canvas, ops, cw, ch, dw, dh)
  }

  const canvasObserver = new ResizeObserver((entries) => {
    syncDpr()
    for (const entry of entries) {
      if (entry.target instanceof HTMLCanvasElement) {
        const cr = entry.contentRect
        canvasCssW = cr.width || canvasCssW
        canvasCssH = cr.height || canvasCssH
        const dp = entry.devicePixelContentBoxSize?.[0]
        const dpr = Math.max(1, window.devicePixelRatio || 1)
        canvasDeviceW = dp ? dp.inlineSize : Math.round(canvasCssW * dpr)
        canvasDeviceH = dp ? dp.blockSize : Math.round(canvasCssH * dpr)
      }
    }
    ctrl.setViewport(window.innerWidth, window.innerHeight, canvasCssW, canvasCssH)
    drawCurrent(currentOps)
  })

  const ctrl = createPanelController({
    locale: orca.locale || 'en',
    readWorkspaceContext: () =>
      orca.host.has('workspace.readContext') ? orca.host.call('workspace.readContext', {}) : Promise.resolve(null),
    readTypography: () =>
      orca.host.has('editor.readTypography') ? orca.host.call('editor.readTypography', {}) : Promise.resolve(null),
    requestAttach: (input, opts) => orca.plugin.request('telemetry.attach', input, opts),
    requestSelect: (input) => orca.plugin.request('telemetry.select', input),
    requestPoke: (input) => orca.plugin.request('telemetry.poke', input),
    onSnapshot: (fn) => orca.plugin.on('telemetry.snapshot', fn),
    onWorkspaceChanged: (fn) => orca.on('workspace.changed', fn),
    onAgentStatusChanged: (fn) => orca.on('agent.status.changed', fn),
    onTypographyChanged: (fn) => orca.on('editor.typography.changed', fn),
    onThemeChanged: (fn) => orca.on('theme', fn),
    storageGet: (k) => orca.storage.get(k),
    storageSet: (k, v) => orca.storage.set(k, v as never),
    storageDelete: (k) => orca.storage.delete(k),
    localGet: (k) => window.localStorage.getItem(k),
    localSet: (k, v) => window.localStorage.setItem(k, v),
    isHidden: () => document.visibilityState === 'hidden',
    applyEditorMonoFont: verifyAndApplyEditorMono,
    copyText: async (text) => {
      if (tryExecCopy(text)) return 'copied'
      if (orca.files?.saveAs) {
        const res = await orca.files.saveAs({ suggestedName: 'token-monitor.md', mimeType: 'text/markdown', data: text })
        return res.status === 'saved' ? 'saved' : 'failed'
      }
      return 'failed'
    },
    onRender: (_vm, tree, ops, animateChart) => {
      patchRoot(app, tree)
      const canvas = document.getElementById('tm-rate-canvas')
      if (canvas instanceof HTMLCanvasElement && canvas !== observedCanvas) {
        if (observedCanvas) canvasObserver.unobserve(observedCanvas)
        observedCanvas = canvas
        try {
          canvasObserver.observe(canvas, { box: 'device-pixel-content-box' })
        } catch {
          canvasObserver.observe(canvas)
        }
      }
      if (tweenRaf) {
        cancelAnimationFrame(tweenRaf)
        tweenRaf = 0
      }
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
      const fromOps = prevOps
      currentOps = ops
      prevOps = ops
      if (!animateChart || reducedMotion || fromOps.length === 0 || ops.length === 0) {
        drawCurrent(ops)
        return
      }
      // Strictly finite 200 ms transition, then 0 idle frames.
      const startAt = performance.now()
      const stepFrame = (ts: number) => {
        const t = Math.min(1, (ts - startAt) / 200)
        drawCurrent(interpolateOps(fromOps, currentOps, t))
        if (t < 1) tweenRaf = requestAnimationFrame(stepFrame)
        else tweenRaf = 0
      }
      tweenRaf = requestAnimationFrame(stepFrame)
    }
  })

  window.addEventListener('resize', () => {
    syncDpr()
    ctrl.setViewport(window.innerWidth, window.innerHeight, canvasCssW, canvasCssH)
  })
  document.addEventListener('visibilitychange', () => ctrl.onVisibilityChanged())
  window.addEventListener('pagehide', () => ctrl.dispose(), { once: true })

  // Delegated UI events (clicks, select changes, canvas scrubbing, keyboard navigation).
  app.addEventListener('change', (ev) => {
    const t = ev.target
    if (t instanceof HTMLSelectElement && t.dataset.action === 'select-session') {
      ctrl.selectSession(t.value)
    }
  })

  app.addEventListener('click', (ev) => {
    const el = (ev.target as Element | null)?.closest?.('[data-action]') as HTMLElement | null
    if (!el) return
    const action = el.dataset.action
    if (action === 'set-size') {
      const sz = el.dataset.size
      if (sz === 'small' || sz === 'default' || sz === 'large') ctrl.setTextSize(sz)
    } else if (action === 'copy-summary') {
      void ctrl.copySummary()
    } else if (action === 'toggle-compact') {
      ctrl.toggleCompact()
    } else if (action === 'focus-agent') {
      ctrl.focusAgent(el.dataset.agent || null)
    } else if (action === 'toggle-agent' && el.dataset.agent) {
      ctrl.toggleAgentDetails(el.dataset.agent)
    } else if (action === 'toggle-sessions') {
      ctrl.toggleSessionsOpen()
    } else if (action === 'select-row' && el.dataset.id) {
      const id = el.dataset.id
      ctrl.selectSession(ctrl.state.selectedSessionId === id ? 'all' : id)
    }
  })

  const pointerInspect = (ev: PointerEvent) => {
    const canvas = ev.target
    if (!(canvas instanceof HTMLCanvasElement) || canvas.id !== 'tm-rate-canvas') return
    const vm = ctrl.latestViewModel()
    if (vm.kind !== 'ready') return
    const rect = canvas.getBoundingClientRect()
    ctrl.inspectStep(hitTestChartBar(vm.chart, ev.clientX - rect.left, ev.clientY - rect.top))
  }
  app.addEventListener('pointermove', pointerInspect)
  app.addEventListener('pointerdown', pointerInspect)
  app.addEventListener('pointerout', (ev) => {
    const canvas = ev.target
    if (canvas instanceof HTMLCanvasElement && canvas.id === 'tm-rate-canvas') {
      ctrl.inspectStep(null)
    }
  })

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (ctrl.state.selectedStep !== null) {
        ctrl.inspectStep(null)
        ev.preventDefault()
      } else if (ctrl.state.focusedAgent !== null) {
        ctrl.focusAgent(null)
        ev.preventDefault()
      }
      return
    }
    const t = ev.target
    if (t instanceof HTMLCanvasElement && t.id === 'tm-rate-canvas') {
      if (ev.key === 'ArrowLeft') {
        ctrl.stepByKey(-1)
        ev.preventDefault()
      } else if (ev.key === 'ArrowRight') {
        ctrl.stepByKey(1)
        ev.preventDefault()
      }
    } else if (t instanceof HTMLElement && t.dataset.action === 'select-row' && (ev.key === 'Enter' || ev.key === ' ')) {
      const id = t.dataset.id
      if (id) {
        ctrl.selectSession(ctrl.state.selectedSessionId === id ? 'all' : id)
        ev.preventDefault()
      }
    }
  })

  ctrl.setViewport(window.innerWidth || 350, window.innerHeight || 720, canvasCssW, canvasCssH)
  void ctrl.start()
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && 'orca' in window) {
  bootBrowserPanel()
}
