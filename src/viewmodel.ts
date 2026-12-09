// Pure view model for the Token Monitor HTML panel. Runs in both Chromium and Node tests with zero DOM dependency.
// Vocabulary rule: use only plain, everyday terms already familiar to users — no coined jargon.

import { ACTIVE_MS } from './streamrates.ts'
import {
  agentLabel,
  cacheHit,
  contextPct,
  fmtAgo,
  fmtDuration,
  fmtPct,
  fmtRate,
  fmtTokens,
  gross,
  midEllipsis,
  shortModel,
  type UiLang
} from './format.ts'
import { SNAPSHOT_VERSION, type BucketTuple, type SnapAgent, type TelemetrySnapshot } from './protocol.ts'

export type TextSize = 'small' | 'default' | 'large'
export type WidthTier = 'narrow' | 'regular' | 'wide'
export type SessionColumnKey = 'session' | 'rate' | 'total' | 'updated'
export type AgentPaletteKey = 'claude' | 'codex' | 'antigravity' | 'other'

export type PanelState = {
  workspaceId: string | null | undefined
  selectedSessionId: string
  live: TelemetrySnapshot | null
  persisted: TelemetrySnapshot | null
  textSize: TextSize
  compact: boolean
  focusedAgent: string | null
  selectedStep: number | null
  openAgents: ReadonlySet<string>
  sessionsOpen: boolean | null
  copyStatus: 'idle' | 'copied' | 'saved'
  widthPx: number
  heightPx: number
  chartWidthPx: number
  chartHeightPx: number
  nowMs: number
  lang: UiLang
}

export function createInitialPanelState(over: Partial<PanelState> = {}): PanelState {
  return {
    workspaceId: undefined,
    selectedSessionId: 'all',
    live: null,
    persisted: null,
    textSize: 'default',
    compact: false,
    focusedAgent: null,
    selectedStep: null,
    openAgents: new Set<string>(),
    sessionsOpen: null,
    copyStatus: 'idle',
    widthPx: 350,
    heightPx: 720,
    chartWidthPx: 326,
    chartHeightPx: 68,
    nowMs: Date.now(),
    lang: 'en',
    ...over
  }
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isNumOrNull = (v: unknown): v is number | null => v === null || isNum(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const isTuple = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(isNum)
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * Full runtime check of everything the view reads. Persisted values and posts cross a storage or
 * IPC boundary, so anything malformed or from another version is rejected cleanly.
 */
export function isSnapshot(s: unknown): s is TelemetrySnapshot {
  if (!isObj(s) || s.v !== SNAPSHOT_VERSION) return false
  if (!(s.ws === null || isStr(s.ws)) || !isStr(s.sel) || !isNum(s.at)) return false
  if (!isBool(s.isRemote) || !isBool(s.degraded) || !isBool(s.backfilling)) return false
  if (!(s.peer === undefined || s.peer === null || (isStr(s.peer) && s.peer.length <= 64))) return false
  if (s.mode !== 'LIVE' && s.mode !== 'LAST_TURN' && s.mode !== 'IDLE') return false
  if (!isNumOrNull(s.tps) || !isNumOrNull(s.peak) || !isNumOrNull(s.lastTurnTps) || !isNumOrNull(s.gen) || !isNumOrNull(s.quota)) return false
  if (!isStr(s.spark) || !isNum(s.working) || !isNum(s.g) || !isNum(s.sessionN) || !isTuple(s.b, 5)) return false
  if (!isNum(s.stepsBase) || !Array.isArray(s.steps) || s.steps.length > 24) return false
  for (const st of s.steps) {
    if (!isTuple(st, 5) || st[0] < 0 || st[1] <= 0 || st[2] < 0) return false
    if (!Number.isInteger(st[3]) || st[3] < -1 || st[3] > 7 || (st[4] !== 0 && st[4] !== 1)) return false
  }
  if (!(s.ctx === null || isTuple(s.ctx, 2))) return false
  if (!Array.isArray(s.agents) || !Array.isArray(s.sessions)) return false
  for (const a of s.agents) {
    if (!isObj(a) || !isStr(a.k) || !isStr(a.m) || !isNumOrNull(a.tps) || !isNumOrNull(a.last)) return false
    if (!(a.b === null || isTuple(a.b, 5)) || !isNum(a.g) || !isNum(a.pct) || !isBool(a.w) || !isNum(a.subN)) return false
    if (!Array.isArray(a.subs) || !a.subs.every((x) => isObj(x) && isStr(x.m) && isNum(x.out) && isNumOrNull(x.tps))) return false
  }
  for (const x of s.sessions) {
    if (!isObj(x) || !isStr(x.id) || !isStr(x.k) || !isStr(x.t) || !isNumOrNull(x.tps) || !isNum(x.g) || !isNum(x.u) || !isBool(x.w)) return false
  }
  return true
}

export function widthTierOf(widthPx: number): WidthTier {
  if (widthPx < 300) return 'narrow'
  if (widthPx < 480) return 'regular'
  return 'wide'
}

export function sessionColumnsForWidth(widthPx: number): SessionColumnKey[] {
  // In two-column wide mode (480..719 px), the secondary column is ~210..315 px wide, so evaluate on the table's own column width.
  const tableWidth = widthPx >= 480 ? Math.round((Math.min(widthPx, 1000) - 40) * 0.44) : widthPx
  if (tableWidth < 250) return ['session', 'total']
  if (tableWidth < 350) return ['session', 'rate', 'total']
  return ['session', 'rate', 'total', 'updated']
}

export function agentPaletteOf(kind: string): AgentPaletteKey {
  const k = kind.toLowerCase()
  if (k === 'claude') return 'claude'
  if (k === 'codex') return 'codex'
  if (k === 'antigravity') return 'antigravity'
  return 'other'
}

export type PlainCopy = {
  sessionLabel: string
  allSessions: (n: number) => string
  sessionFallback: (shortId: string) => string
  stale: string
  activeCount: (n: number) => string
  idle: string
  modeLive: string
  modeLastTurn: string
  modeIdle: string
  noWorkspaceTitle: string
  noWorkspaceDesc: string
  loadingLabel: string
  emptyTitle: string
  emptyDesc: string
  remoteTitle: string
  remoteDesc: string
  peerTitle: (host: string) => string
  peerDesc: string
  degradedNote: string
  generating: string
  peakInline: (p: string) => string
  peakStepIdle: (p: string) => string
  estimated: string
  chartLabel: string
  axis2mAgo: string
  axis1mAgo: string
  axisNow: string
  axisLastTurn: string
  tokenSummary: string
  inputSection: string
  outputSection: string
  output: string
  thinkSuffix: (t: string) => string
  freshInput: string
  freshInShort: string
  cacheRead: string
  cacheReadShort: string
  cacheWrite: string
  cacheHit: string
  grossTotal: string
  quotaUsed: string
  context: string
  contextOccupancy: string
  byAgent: string
  agentCount: (n: number) => string
  tokenShare: (name: string) => string
  subagentsSuffix: (n: number) => string
  moreSubagents: (n: number) => string
  outShort: string
  lastTurnRate: string
  total: string
  speed: string
  noLocalTranscript: string
  sessionsTitle: (n: number) => string
  workspaceSessions: string
  colSession: string
  colRate: string
  colTotal: string
  colUpdated: string
  copyBtn: string
  copiedBtn: string
  savedBtn: string
  sizeSmallTitle: string
  sizeDefaultTitle: string
  sizeLargeTitle: string
  compactToggle: (compact: boolean) => string
  clearAgentFilter: string
}

const EN_COPY: PlainCopy = {
  sessionLabel: 'Session',
  allSessions: (n) => `All sessions (${n})`,
  sessionFallback: (id) => `Session ${id}`,
  stale: 'stale',
  activeCount: (n) => `● ${n} active`,
  idle: 'Idle',
  modeLive: 'LIVE',
  modeLastTurn: 'LAST TURN',
  modeIdle: 'IDLE',
  noWorkspaceTitle: 'No workspace focused',
  noWorkspaceDesc: "Open a workspace to see its agents' throughput and tokens.",
  loadingLabel: 'Loading token telemetry',
  emptyTitle: 'No agent sessions yet',
  emptyDesc: 'Start Claude, Codex, or Antigravity in this workspace to see live throughput and token attribution.',
  remoteTitle: 'Remote workspace',
  remoteDesc: 'Transcripts stay on the remote host: speeds are estimated from Claude Code’s terminal status line, and token totals come from Orca only.',
  peerTitle: (host) => 'Remote host · ' + host,
  peerDesc: 'Read live over SSH from that host’s own transcripts.',
  degradedNote: 'Some oversized or unrecognized log lines were skipped.',
  generating: 'Generating ·',
  peakInline: (p) => `· Peak ${p} tok/s`,
  peakStepIdle: (p) => `Peak step: ${p} tok/s (end-to-end incl. TTFT)`,
  estimated: 'estimated',
  chartLabel: 'Output rate over recent requests',
  axis2mAgo: '-2m',
  axis1mAgo: '-1m',
  axisNow: 'now',
  axisLastTurn: 'Last turn',
  tokenSummary: 'Token summary',
  inputSection: 'Input',
  outputSection: 'Output',
  output: 'Output',
  thinkSuffix: (t) => ` (${t} think)`,
  freshInput: 'Fresh input',
  freshInShort: 'Fresh in',
  cacheRead: 'Cache read',
  cacheReadShort: 'Cache rd',
  cacheWrite: 'Cache write',
  cacheHit: 'Cache hit',
  grossTotal: 'Gross total',
  quotaUsed: 'Quota used',
  context: 'Context',
  contextOccupancy: 'Context window occupancy',
  byAgent: 'BY AGENT',
  agentCount: (n) => `${n} ${n === 1 ? 'agent' : 'agents'}`,
  tokenShare: (name) => `${name} token share`,
  subagentsSuffix: (n) => ` · +${n} subagents`,
  moreSubagents: (n) => `+${n} more`,
  outShort: 'Out',
  lastTurnRate: 'Last turn tok/s',
  total: 'Total',
  speed: 'Speed',
  noLocalTranscript: '— (no local transcript)',
  sessionsTitle: (n) => `Sessions (${n})`,
  workspaceSessions: 'Workspace sessions',
  colSession: 'Session',
  colRate: 'tok/s',
  colTotal: 'Total',
  colUpdated: 'Updated',
  copyBtn: 'Copy',
  copiedBtn: 'Copied',
  savedBtn: 'Saved',
  sizeSmallTitle: 'Smaller text (12px)',
  sizeDefaultTitle: 'Default text (13px)',
  sizeLargeTitle: 'Larger text (15px)',
  compactToggle: (compact) => (compact ? 'Show details' : 'Hide details'),
  clearAgentFilter: 'Show all'
}

const ZH_COPY: PlainCopy = {
  sessionLabel: '会话',
  allSessions: (n) => `全部会话 (${n})`,
  sessionFallback: (id) => `会话 ${id}`,
  stale: '未刷新',
  activeCount: (n) => `● ${n} 运行中`,
  idle: '空闲',
  modeLive: '实时',
  modeLastTurn: '上一轮',
  modeIdle: '空闲',
  noWorkspaceTitle: '未打开工作区',
  noWorkspaceDesc: '打开一个工作区即可查看智能体的输出速率与 Token 用量。',
  loadingLabel: '正在加载用量数据',
  emptyTitle: '暂无智能体会话',
  emptyDesc: '在当前工作区启动 Claude、Codex 或 Antigravity 后即可查看实时速率与用量明细。',
  remoteTitle: '远程工作区',
  remoteDesc: '会话日志在远程主机上：速率根据 Claude Code 终端状态行估算，用量仅来自 Orca 汇总。',
  peerTitle: (host) => '远程主机 · ' + host,
  peerDesc: '通过 SSH 实时读取该主机上的会话日志。',
  degradedNote: '已跳过部分超长或格式未识别的日志行。',
  generating: '生成中 ·',
  peakInline: (p) => `· 峰值 ${p} tok/s`,
  peakStepIdle: (p) => `单次峰值：${p} tok/s（含首字等待）`,
  estimated: '估算',
  chartLabel: '最近请求输出速率',
  axis2mAgo: '-2分',
  axis1mAgo: '-1分',
  axisNow: '现在',
  axisLastTurn: '上一轮',
  tokenSummary: '用量统计',
  inputSection: '输入',
  outputSection: '输出',
  output: '输出',
  thinkSuffix: (t) => ` (${t} 思考)`,
  freshInput: '新输入',
  freshInShort: '新输入',
  cacheRead: '缓存读取',
  cacheReadShort: '缓存读',
  cacheWrite: '缓存写入',
  cacheHit: '缓存命中',
  grossTotal: '总计',
  quotaUsed: '已用额度',
  context: '上下文',
  contextOccupancy: '上下文占用比例',
  byAgent: '按智能体',
  agentCount: (n) => `${n} 个智能体`,
  tokenShare: (name) => `${name} 用量占比`,
  subagentsSuffix: (n) => ` · +${n} 子任务`,
  moreSubagents: (n) => `另有 ${n} 项`,
  outShort: '输出',
  lastTurnRate: '上一轮 tok/s',
  total: '总计',
  speed: '速率',
  noLocalTranscript: '—（无本地日志）',
  sessionsTitle: (n) => `会话 (${n})`,
  workspaceSessions: '工作区会话列表',
  colSession: '会话',
  colRate: 'tok/s',
  colTotal: '总计',
  colUpdated: '更新',
  copyBtn: '复制',
  copiedBtn: '已复制',
  savedBtn: '已保存',
  sizeSmallTitle: '小字号 (12px)',
  sizeDefaultTitle: '标准字号 (13px)',
  sizeLargeTitle: '大字号 (15px)',
  compactToggle: (compact) => (compact ? '展开详情' : '收起详情'),
  clearAgentFilter: '显示全部'
}

export const copyFor = (lang: UiLang): PlainCopy => (lang === 'zh' ? ZH_COPY : EN_COPY)

export type ChartBar = {
  index: number
  x: number
  y: number
  w: number
  h: number
  startMs: number
  endMs: number
  durMs: number
  out: number
  rate: number
  agentKind: string
  agentName: string
  palette: AgentPaletteKey
  coarse: boolean
  dimmed: boolean
  selected: boolean
}

export type ChartPending = {
  x: number
  y: number
  w: number
  h: number
  palette: AgentPaletteKey
}

export type ChartModel = {
  width: number
  height: number
  plotX: number
  plotY: number
  plotW: number
  plotH: number
  isLiveWindow: boolean
  yMax: number
  peakY: number | null
  peakText: string | null
  lastTurnY: number | null
  lastTurnText: string | null
  leftTick: string
  midTick: string
  rightTick: string
  bars: ChartBar[]
  drawOrder: ChartBar[]
  pending: ChartPending | null
}

export function buildChartModel(
  snap: TelemetrySnapshot,
  widthPx: number,
  heightPx: number,
  focusedAgent: string | null,
  selectedStep: number | null,
  nowMs: number,
  lang: UiLang
): ChartModel {
  const c = copyFor(lang)
  const width = Math.max(120, Math.round(widthPx))
  const height = Math.max(48, Math.round(heightPx))
  const plotX = 4
  const plotY = 8
  const plotW = Math.max(60, width - 8)
  const plotH = Math.max(24, height - 24)
  const plotBottom = plotY + plotH

  const raw = snap.steps.map((st, index) => {
    const startMs = snap.stepsBase + st[0]
    const durMs = st[1]
    const endMs = startMs + durMs
    const out = st[2]
    const rate = out / Math.max(0.5, durMs / 1000)
    const ag = st[3] >= 0 && st[3] < snap.agents.length ? snap.agents[st[3]] : null
    const agentKind = ag ? ag.k : 'agent'
    return {
      index,
      startMs,
      endMs,
      durMs,
      out,
      rate,
      agentKind,
      agentName: agentLabel(agentKind),
      palette: agentPaletteOf(agentKind),
      coarse: st[4] === 1
    }
  })

  const anchorMs = Math.max(snap.at, nowMs)
  const isLiveWindow = snap.mode === 'LIVE' || raw.length === 0 || raw.some((r) => r.endMs > anchorMs - ACTIVE_MS)
  let tMin: number
  let tMax: number
  if (isLiveWindow) {
    tMax = anchorMs
    tMin = anchorMs - ACTIVE_MS
  } else {
    let minS = raw[0].startMs
    let maxE = raw[0].endMs
    for (const r of raw) {
      if (r.startMs < minS) minS = r.startMs
      if (r.endMs > maxE) maxE = r.endMs
    }
    const span = Math.max(4_000, maxE - minS)
    tMin = minS - span * 0.03
    tMax = maxE + span * 0.03
  }
  const tSpan = Math.max(1_000, tMax - tMin)

  let maxRate = 10
  for (const r of raw) if (r.rate > maxRate) maxRate = r.rate
  if (snap.peak !== null && snap.peak > maxRate) maxRate = snap.peak
  if (snap.lastTurnTps !== null && snap.lastTurnTps > maxRate) maxRate = snap.lastTurnTps
  const yMax = maxRate * 1.1

  const yForRate = (rate: number) => plotBottom - Math.min(plotH, Math.max(0, (rate / yMax) * plotH))

  const bars: ChartBar[] = []
  for (const r of raw) {
    if (r.endMs < tMin || r.startMs > tMax) continue
    const x0 = plotX + Math.max(0, ((r.startMs - tMin) / tSpan) * plotW)
    const x1 = plotX + Math.min(plotW, ((r.endMs - tMin) / tSpan) * plotW)
    const w = Math.max(3, x1 - x0)
    const x = Math.min(plotX + plotW - w, x0)
    const h = Math.max(3, Math.min(plotH, (r.rate / yMax) * plotH))
    const y = plotBottom - h
    bars.push({
      index: r.index,
      x,
      y,
      w,
      h,
      startMs: r.startMs,
      endMs: r.endMs,
      durMs: r.durMs,
      out: r.out,
      rate: r.rate,
      agentKind: r.agentKind,
      agentName: r.agentName,
      palette: r.palette,
      coarse: r.coarse,
      dimmed: focusedAgent !== null && r.agentKind !== focusedAgent,
      selected: selectedStep === r.index
    })
  }

  // Draw taller bars first so shorter concurrent subagent bars stay visible in front.
  const drawOrder = [...bars].sort((a, b) => Number(a.selected) - Number(b.selected) || b.h - a.h || a.x - b.x)

  let pending: ChartPending | null = null
  if (isLiveWindow && snap.working > 0 && snap.gen !== null && snap.gen < tMax) {
    const gx0 = plotX + Math.max(0, ((Math.max(tMin, snap.gen) - tMin) / tSpan) * plotW)
    const gw = Math.max(4, plotX + plotW - gx0)
    const activeAg = snap.agents.find((a) => a.w)
    const refRate = snap.tps && snap.tps > 0 ? snap.tps * 0.45 : yMax * 0.22
    const gh = Math.max(5, Math.min(plotH * 0.65, (refRate / yMax) * plotH))
    pending = {
      x: Math.min(plotX + plotW - gw, gx0),
      y: plotBottom - gh,
      w: gw,
      h: gh,
      palette: activeAg ? agentPaletteOf(activeAg.k) : 'claude'
    }
  }

  let leftTick = c.axis2mAgo
  let midTick = c.axis1mAgo
  let rightTick = c.axisNow
  if (!isLiveWindow && raw.length > 0) {
    const lastEnd = raw[raw.length - 1].endMs
    const firstStart = raw[0].startMs
    leftTick = c.axisLastTurn
    midTick = fmtDuration(Math.max(1_000, lastEnd - firstStart))
    rightTick = fmtAgo(lastEnd, anchorMs, lang)
  }

  return {
    width,
    height,
    plotX,
    plotY,
    plotW,
    plotH,
    isLiveWindow,
    yMax,
    peakY: snap.peak !== null && snap.peak > 0 ? yForRate(snap.peak) : null,
    peakText: snap.peak !== null ? fmtRate(snap.peak) : null,
    lastTurnY: snap.lastTurnTps !== null && snap.lastTurnTps > 0 ? yForRate(snap.lastTurnTps) : null,
    lastTurnText: snap.lastTurnTps !== null ? fmtRate(snap.lastTurnTps) : null,
    leftTick,
    midTick,
    rightTick,
    bars,
    drawOrder,
    pending
  }
}

/** Hit-tests a pointer position (in canvas CSS pixels) against bars, frontmost first, with nearby horizontal snap. */
export function hitTestChartBar(chart: ChartModel, cssX: number, cssY: number): number | null {
  if (chart.bars.length === 0) return null
  const frontFirst = [...chart.drawOrder].reverse()
  for (const b of frontFirst) {
    if (cssX >= b.x - 2 && cssX <= b.x + b.w + 2 && cssY >= chart.plotY - 4 && cssY <= chart.plotY + chart.plotH + 12) {
      return b.index
    }
  }
  let bestIdx: number | null = null
  let bestDist = 18
  for (const b of frontFirst) {
    const cx = b.x + b.w / 2
    const dist = Math.abs(cssX - cx)
    if (dist <= bestDist) {
      bestDist = dist
      bestIdx = b.index
    }
  }
  return bestIdx
}

export type BarSegment = {
  key: string
  pct: number
  label: string
  valueText: string
}

export type SummaryViewModel = {
  heading: string
  backfilling: boolean
  inputSegments: BarSegment[]
  outputSegments: BarSegment[]
  items: { key: string; label: string; value: string; tone?: 'success' | 'warning' }[]
  contextText: string | null
  contextPct: number | null
  contextWarn: boolean
  contextLabel: string
}

export type AgentRowViewModel = {
  kind: string
  name: string
  palette: AgentPaletteKey
  modelShort: string
  modelFull: string
  rateText: string
  sharePct: number
  shareAria: string
  working: boolean
  focused: boolean
  expanded: boolean
  summaryTitle: string
  detailItems: { label: string; value: string }[]
  subBars: { active: boolean; sharePct: number }[]
  subLines: string[]
  moreSubsText: string | null
}

export type SessionRowViewModel = {
  id: string
  selected: boolean
  working: boolean
  sessionText: string
  rateText: string
  totalText: string
  updatedText: string
  updatedAt: number
}

export type PanelViewModel =
  | { kind: 'no-workspace'; lang: UiLang; textSize: TextSize; tier: WidthTier; title: string; description: string }
  | { kind: 'loading'; lang: UiLang; textSize: TextSize; tier: WidthTier; label: string }
  | { kind: 'empty'; lang: UiLang; textSize: TextSize; tier: WidthTier; title: string; description: string }
  | {
      kind: 'ready'
      lang: UiLang
      textSize: TextSize
      tier: WidthTier
      compact: boolean
      stale: boolean
      backfilling: boolean
      isRemote: boolean
      remoteTitle: string
      remoteDesc: string
      degraded: boolean
      degradedNote: string
      sessionSelectLabel: string
      selectedSessionId: string
      sessionOptions: { value: string; label: string }[]
      activityText: string
      activityWorking: boolean
      heroHeadingText: string
      heroValueText: string
      heroUnitText: string | null
      heroModeText: string
      heroModeLive: boolean
      heroSubText: string | null
      heroInspecting: boolean
      contextTopPct: number | null
      contextTopWarn: boolean
      chartLabel: string
      chart: ChartModel
      summary: SummaryViewModel
      byAgentHeading: string
      agentCountText: string
      focusedAgent: string | null
      clearAgentFilterText: string
      agents: AgentRowViewModel[]
      sessionsTitle: string
      workspaceSessionsLabel: string
      sessionsOpen: boolean
      sessionColumns: { key: SessionColumnKey; label: string; align: 'start' | 'end' }[]
      sessions: SessionRowViewModel[]
      copyBtnText: string
      compactToggleTitle: string
      sizeTitles: { small: string; default: string; large: string }
      snap: TelemetrySnapshot
    }

export function resolveActiveSnapshot(state: PanelState): { snap: TelemetrySnapshot | null; stale: boolean } {
  const inScope = (x: TelemetrySnapshot | null): x is TelemetrySnapshot =>
    x !== null && isSnapshot(x) && x.sel === state.selectedSessionId && (state.workspaceId === undefined || x.ws === state.workspaceId)
  if (inScope(state.live)) return { snap: state.live, stale: false }
  if (inScope(state.persisted)) return { snap: state.persisted, stale: true }
  return { snap: null, stale: false }
}

function buildSummary(snap: TelemetrySnapshot, tier: WidthTier, c: PlainCopy): SummaryViewModel {
  const b: BucketTuple = snap.b
  const pre = snap.backfilling ? '≈ ' : ''
  const hit = cacheHit(b)
  const freshLabel = tier === 'narrow' ? c.freshInShort : c.freshInput
  const cacheRdLabel = tier === 'narrow' ? c.cacheReadShort : c.cacheRead

  const items: SummaryViewModel['items'] = [
    {
      key: 'out',
      label: c.output,
      value: pre + fmtTokens(b[3]) + (b[4] > 0 ? c.thinkSuffix(fmtTokens(b[4])) : '')
    },
    { key: 'fresh', label: freshLabel, value: pre + fmtTokens(b[0]) },
    { key: 'read', label: cacheRdLabel, value: pre + fmtTokens(b[1]) }
  ]
  if (b[2] > 0) items.push({ key: 'write', label: c.cacheWrite, value: pre + fmtTokens(b[2]) })
  if (hit !== null) items.push({ key: 'hit', label: c.cacheHit, value: fmtPct(hit), tone: hit >= 0.7 ? 'success' : undefined })
  items.push({ key: 'gross', label: c.grossTotal, value: pre + fmtTokens(Math.max(snap.g, gross(b))) })
  if (snap.quota !== null) items.push({ key: 'quota', label: c.quotaUsed, value: `${snap.quota}%`, tone: snap.quota >= 85 ? 'warning' : undefined })

  const inSum = b[0] + b[1] + b[2]
  const inputSegments: BarSegment[] =
    inSum > 0
      ? [
          { key: 'fresh', pct: (b[0] / inSum) * 100, label: c.freshInput, valueText: fmtTokens(b[0]) },
          { key: 'write', pct: (b[2] / inSum) * 100, label: c.cacheWrite, valueText: fmtTokens(b[2]) },
          { key: 'read', pct: (b[1] / inSum) * 100, label: c.cacheRead, valueText: fmtTokens(b[1]) }
        ].filter((s) => s.pct > 0)
      : []

  const outTotal = b[3]
  const think = Math.min(outTotal, Math.max(0, b[4]))
  const answer = Math.max(0, outTotal - think)
  const outputSegments: BarSegment[] =
    outTotal > 0
      ? [
          ...(think > 0 ? [{ key: 'think', pct: (think / outTotal) * 100, label: 'Think', valueText: fmtTokens(think) }] : []),
          ...(answer > 0 ? [{ key: 'answer', pct: (answer / outTotal) * 100, label: c.output, valueText: fmtTokens(answer) }] : [])
        ]
      : []

  const pct = contextPct(snap.ctx)
  const contextText = snap.ctx
    ? pct !== null
      ? `${fmtTokens(snap.ctx[0])} / ${fmtTokens(snap.ctx[1])} (${pct}%)`
      : fmtTokens(snap.ctx[0])
    : null

  return {
    heading: c.tokenSummary,
    backfilling: snap.backfilling,
    inputSegments,
    outputSegments,
    items,
    contextText,
    contextPct: pct,
    contextWarn: pct !== null && pct >= 88,
    contextLabel: c.context
  }
}

function buildAgentRow(a: SnapAgent, snap: TelemetrySnapshot, state: PanelState, c: PlainCopy): AgentRowViewModel {
  const name = agentLabel(a.k)
  const pre = snap.backfilling && a.b ? '≈ ' : ''
  const summaryTitle = `${pre}${fmtTokens(a.g)} tok (${a.pct}%)${a.subN > 0 ? c.subagentsSuffix(a.subN) : ''}`
  const detailItems: { label: string; value: string }[] = a.b
    ? [
        { label: c.outShort, value: fmtTokens(a.b[3]) + (a.b[4] > 0 ? c.thinkSuffix(fmtTokens(a.b[4])) : '') },
        { label: c.freshInShort, value: fmtTokens(a.b[0]) },
        { label: c.cacheRead, value: fmtTokens(a.b[1]) },
        { label: c.cacheWrite, value: fmtTokens(a.b[2]) },
        { label: c.cacheHit, value: fmtPct(cacheHit(a.b)) },
        { label: c.lastTurnRate, value: fmtRate(a.last) }
      ]
    : [
        { label: c.total, value: fmtTokens(a.g) },
        { label: c.speed, value: c.noLocalTranscript }
      ]
  const subSum = a.subs.reduce((s, x) => s + Math.max(1, x.out), 0)
  const subBars = a.subs.map((s) => ({
    active: s.tps !== null && s.tps > 0,
    sharePct: subSum > 0 ? Math.max(10, Math.round((Math.max(1, s.out) / subSum) * 100)) : 25
  }))
  const subLines = a.subs.map((s) => `${midEllipsis(shortModel(s.m), 22) || 'subagent'} · ${fmtTokens(s.out)} out · ${s.tps === null ? '—' : fmtRate(s.tps) + ' tok/s'}`)

  return {
    kind: a.k,
    name,
    palette: agentPaletteOf(a.k),
    modelShort: midEllipsis(shortModel(a.m), 22),
    modelFull: a.m,
    rateText: a.tps === null ? '—' : `${fmtRate(a.tps)} tok/s`,
    sharePct: Math.max(0, Math.min(100, a.pct)),
    shareAria: c.tokenShare(name),
    working: a.w,
    focused: state.focusedAgent === a.k,
    expanded: state.openAgents.has(a.k),
    summaryTitle,
    detailItems,
    subBars,
    subLines,
    moreSubsText: a.subN > a.subs.length ? c.moreSubagents(a.subN - a.subs.length) : null
  }
}

export function buildViewModel(state: PanelState): PanelViewModel {
  const c = copyFor(state.lang)
  const tier = widthTierOf(state.widthPx)
  const { snap, stale } = resolveActiveSnapshot(state)

  if (state.workspaceId === null && !snap) {
    return { kind: 'no-workspace', lang: state.lang, textSize: state.textSize, tier, title: c.noWorkspaceTitle, description: c.noWorkspaceDesc }
  }
  if (!snap) {
    return { kind: 'loading', lang: state.lang, textSize: state.textSize, tier, label: c.loadingLabel }
  }
  if (snap.sessionN === 0 && snap.agents.length === 0 && snap.working === 0) {
    return { kind: 'empty', lang: state.lang, textSize: state.textSize, tier, title: c.emptyTitle, description: c.emptyDesc }
  }

  const sel = state.selectedSessionId
  const sessionOptions = [{ value: 'all', label: c.allSessions(snap.sessionN) }]
  for (const s of snap.sessions) {
    sessionOptions.push({ value: s.id, label: `[${agentLabel(s.k)}] ${s.t || s.id.slice(0, 8)}` })
  }
  if (sel !== 'all' && !sessionOptions.some((o) => o.value === sel)) {
    sessionOptions.push({ value: sel, label: c.sessionFallback(sel.slice(0, 8)) })
  }

  const chart = buildChartModel(snap, state.chartWidthPx, state.chartHeightPx, state.focusedAgent, state.selectedStep, state.nowMs, state.lang)
  const inspectedBar = state.selectedStep !== null ? chart.bars.find((b) => b.index === state.selectedStep) ?? null : null

  let heroValueText: string
  let heroUnitText: string | null
  let heroHeadingText: string
  let heroModeText: string
  let heroModeLive: boolean
  let heroSubText: string | null = null

  if (inspectedBar) {
    heroValueText = fmtRate(inspectedBar.rate)
    heroUnitText = 'tok/s'
    heroHeadingText = `${heroValueText} tok/s`
    heroModeText = fmtAgo(inspectedBar.endMs, Math.max(snap.at, state.nowMs), state.lang) + (inspectedBar.coarse ? ' · ≈' : '')
    heroModeLive = false
    const est = inspectedBar.coarse ? ` · ${c.estimated}` : ''
    heroSubText =
      state.lang === 'zh'
        ? `${inspectedBar.agentName} · 耗时 ${fmtDuration(inspectedBar.durMs)} · 输出 ${fmtTokens(inspectedBar.out)}${est}`
        : `${inspectedBar.agentName} · ${fmtDuration(inspectedBar.durMs)} · ${fmtTokens(inspectedBar.out)} out${est}`
  } else {
    heroValueText = snap.tps === null ? '—' : fmtRate(snap.tps)
    heroUnitText = snap.tps === null ? null : 'tok/s'
    heroHeadingText = snap.tps === null ? '—' : `${heroValueText} tok/s`
    heroModeText = snap.mode === 'LIVE' ? c.modeLive : snap.mode === 'LAST_TURN' ? c.modeLastTurn : c.modeIdle
    heroModeLive = snap.mode === 'LIVE'
    const peak = snap.peak !== null ? fmtRate(snap.peak) : null
    if (snap.working > 0 && snap.gen) {
      const dur = fmtDuration(Math.max(0, state.nowMs - snap.gen))
      heroSubText = `${c.generating} ${dur}${peak ? ' ' + c.peakInline(peak) : ''}`
    } else if (peak) {
      heroSubText = c.peakStepIdle(peak)
    }
  }

  const colKeys = sessionColumnsForWidth(state.widthPx)
  const colMeta: Record<SessionColumnKey, { label: string; align: 'start' | 'end' }> = {
    session: { label: c.colSession, align: 'start' },
    rate: { label: c.colRate, align: 'end' },
    total: { label: c.colTotal, align: 'end' },
    updated: { label: c.colUpdated, align: 'end' }
  }
  const sessionColumns = colKeys.map((key) => ({ key, label: colMeta[key].label, align: colMeta[key].align }))

  const sessions: SessionRowViewModel[] = snap.sessions.map((s) => ({
    id: s.id,
    selected: sel === s.id,
    working: s.w,
    sessionText: `${agentLabel(s.k)} · ${s.t || s.id.slice(0, 8)}`,
    rateText: s.tps === null ? '—' : fmtRate(s.tps),
    totalText: fmtTokens(s.g),
    updatedText: s.u > 0 ? fmtAgo(s.u, state.nowMs, state.lang) : '—',
    updatedAt: s.u
  }))

  const autoCompactHeight = state.heightPx > 0 && state.heightPx < 420
  const effectiveCompact = state.compact || autoCompactHeight
  const sessionsOpen = state.sessionsOpen !== null ? state.sessionsOpen : tier === 'wide'
  const ctxPct = contextPct(snap.ctx)

  return {
    kind: 'ready',
    lang: state.lang,
    textSize: state.textSize,
    tier,
    compact: effectiveCompact,
    stale,
    backfilling: snap.backfilling,
    isRemote: snap.isRemote || !!snap.peer,
    remoteTitle: snap.peer ? c.peerTitle(snap.peer) : c.remoteTitle,
    remoteDesc: snap.peer ? c.peerDesc : c.remoteDesc,
    degraded: snap.degraded,
    degradedNote: c.degradedNote,
    sessionSelectLabel: c.sessionLabel,
    selectedSessionId: sel,
    sessionOptions,
    activityText: snap.working > 0 ? c.activeCount(snap.working) : c.idle,
    activityWorking: snap.working > 0,
    heroHeadingText,
    heroValueText,
    heroUnitText,
    heroModeText,
    heroModeLive,
    heroSubText,
    heroInspecting: inspectedBar !== null,
    contextTopPct: ctxPct,
    contextTopWarn: ctxPct !== null && ctxPct >= 88,
    chartLabel: c.chartLabel,
    chart,
    summary: buildSummary(snap, tier, c),
    byAgentHeading: c.byAgent,
    agentCountText: c.agentCount(snap.agents.length),
    focusedAgent: state.focusedAgent,
    clearAgentFilterText: c.clearAgentFilter,
    agents: snap.agents.map((a) => buildAgentRow(a, snap, state, c)),
    sessionsTitle: c.sessionsTitle(snap.sessionN),
    workspaceSessionsLabel: c.workspaceSessions,
    sessionsOpen,
    sessionColumns,
    sessions,
    copyBtnText: state.copyStatus === 'copied' ? c.copiedBtn : state.copyStatus === 'saved' ? c.savedBtn : c.copyBtn,
    compactToggleTitle: c.compactToggle(effectiveCompact),
    sizeTitles: { small: c.sizeSmallTitle, default: c.sizeDefaultTitle, large: c.sizeLargeTitle },
    snap
  }
}

/** Reserved minimum horizontal pixel budget of the hero row at a given width and digit advance (em). */
export function heroRowMinWidthPx(heroFontPx: number, digitAdvanceEm = 0.6): number {
  const heroDigitsPx = Math.ceil(5 * heroFontPx * digitAdvanceEm)
  const unitAndModePx = 92
  const paddingAndGapsPx = 32
  return heroDigitsPx + unitAndModePx + paddingAndGapsPx
}

/** Exports a plain, readable Markdown summary table with zero jargon. */
export function formatMarkdownSummary(snap: TelemetrySnapshot, lang: UiLang = 'en'): string {
  const c = copyFor(lang)
  const b = snap.b
  const hit = cacheHit(b)
  const pre = snap.backfilling ? '≈ ' : ''
  const rate = snap.tps === null ? '—' : `${fmtRate(snap.tps)} tok/s`
  const mode = snap.mode === 'LIVE' ? c.modeLive : snap.mode === 'LAST_TURN' ? c.modeLastTurn : c.modeIdle
  const lines: string[] = [
    `### Token Monitor (${mode})`,
    '',
    lang === 'zh' ? '| 指标 | 数值 |' : '| Metric | Value |',
    '| :--- | ---: |',
    `| ${lang === 'zh' ? '当前速率' : 'Rate'} | ${rate} |`,
    ...(snap.peak !== null ? [`| ${lang === 'zh' ? '单次峰值' : 'Peak step'} | ${fmtRate(snap.peak)} tok/s |`] : []),
    `| ${c.output} | ${pre}${fmtTokens(b[3])}${b[4] > 0 ? c.thinkSuffix(fmtTokens(b[4])) : ''} |`,
    `| ${c.freshInput} | ${pre}${fmtTokens(b[0])} |`,
    `| ${c.cacheRead} | ${pre}${fmtTokens(b[1])} |`,
    ...(b[2] > 0 ? [`| ${c.cacheWrite} | ${pre}${fmtTokens(b[2])} |`] : []),
    ...(hit !== null ? [`| ${c.cacheHit} | ${fmtPct(hit)} |`] : []),
    `| ${c.grossTotal} | ${pre}${fmtTokens(Math.max(snap.g, gross(b)))} |`
  ]
  if (snap.agents.length > 0) {
    lines.push(
      '',
      lang === 'zh' ? '| 智能体 | 模型 | tok/s | 用量 | 占比 |' : '| Agent | Model | tok/s | Tokens | Share |',
      '| :--- | :--- | ---: | ---: | ---: |'
    )
    for (const a of snap.agents) {
      const m = shortModel(a.m) || '—'
      const r = a.tps === null ? '—' : fmtRate(a.tps)
      lines.push(`| ${agentLabel(a.k)} | ${m} | ${r} | ${fmtTokens(a.g)} | ${a.pct}% |`)
    }
  }
  return lines.join('\n') + '\n'
}
