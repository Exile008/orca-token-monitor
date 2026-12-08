// Token Monitor right-sidebar panel: one scrolling column for 260–340 px.
// First paint comes from the persisted last snapshot (no worker round trip); the live lease then
// replaces it. No render timers: anything that ticks is a RelativeTime.

import {
  Badge,
  Box,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  KeyValue,
  Progress,
  RelativeTime,
  Row,
  Select,
  Skeleton,
  Stack,
  Table,
  Text,
  atom,
  host,
  on,
  plugin,
  read,
  set,
  type KeyValueItem,
  type PanelContext,
  type TableRow
} from 'orca'
import { LEASE_TIMEOUT_MS, SNAPSHOT_VERSION, type SnapAgent, type TelemetrySnapshot } from './protocol.ts'
import { agentLabel, cacheHit, contextPct, fmtPct, fmtRate, fmtTokens, gross, shortModel } from './format.ts'

export const selectedSessionAtom = atom('selectedSession', 'all', { persist: 'workspace' })
export const lastSnapshotAtom = atom<TelemetrySnapshot | null>('lastSnapshot.v1', null, { persist: 'workspace' })
/** The snapshot from the live lease (this panel run only). */
const liveAtom = atom<TelemetrySnapshot | null>(null)
/** Focused workspace id; undefined until known. */
const workspaceAtom = atom<string | null | undefined>(undefined)

const BACKOFF_MS = [250, 1000, 4000] as const
const PERSIST_EVERY_MS = 15_000

let lastPersistAt = 0
let forcePersist = false
let currentWs: string | null = null
let selectRequestSeq = 0

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isNumOrNull = (v: unknown) => v === null || isNum(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const isTuple = (v: unknown, n: number) => Array.isArray(v) && v.length === n && v.every(isNum)
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * Full runtime check of everything the view reads. Persisted atoms and posts cross a storage or
 * IPC boundary, so their static type proves nothing; anything malformed is treated as absent.
 */
export function isSnapshot(s: unknown): s is TelemetrySnapshot {
  if (!isObj(s) || s.v !== SNAPSHOT_VERSION) return false
  if (!(s.ws === null || isStr(s.ws)) || !isStr(s.sel)) return false
  if (!isBool(s.isRemote) || !isBool(s.degraded) || !isBool(s.backfilling)) return false
  if (s.mode !== 'LIVE' && s.mode !== 'LAST_TURN' && s.mode !== 'IDLE') return false
  if (!isNumOrNull(s.tps) || !isNumOrNull(s.peak) || !isNumOrNull(s.gen) || !isNumOrNull(s.quota)) return false
  if (!isStr(s.spark) || !isNum(s.working) || !isNum(s.g) || !isNum(s.sessionN) || !isTuple(s.b, 5)) return false
  if (!(s.ctx === null || isTuple(s.ctx, 2))) return false
  if (!Array.isArray(s.agents) || !Array.isArray(s.sessions)) return false
  for (const a of s.agents) {
    if (!isObj(a) || !isStr(a.k) || !isStr(a.m) || !isNumOrNull(a.tps) || !isNumOrNull(a.last)) return false
    if (!(a.b === null || isTuple(a.b, 5)) || !isNum(a.g) || !isNum(a.pct) || !isBool(a.w) || !isNum(a.subN)) return false
    if (!Array.isArray(a.subs) || !a.subs.every((x) => isObj(x) && isStr(x.m) && isNum(x.out) && isNumOrNull(x.tps))) return false
  }
  for (const x of s.sessions)
    if (!isObj(x) || !isStr(x.id) || !isStr(x.k) || !isStr(x.t) || !isNumOrNull(x.tps) || !isNum(x.g) || !isNum(x.u) || !isBool(x.w)) return false
  return true
}

function applySnapshot(s: TelemetrySnapshot): void {
  if (!isSnapshot(s) || s.ws !== currentWs || s.sel !== read(selectedSessionAtom)) return
  const prev = read(liveAtom)
  set(liveAtom, s)
  const now = Date.now()
  const wentIdle = prev !== null && prev.working > 0 && s.working === 0
  if (forcePersist || wentIdle || now - lastPersistAt >= PERSIST_EVERY_MS) {
    forcePersist = false
    lastPersistAt = now
    set(lastSnapshotAtom, s)
  }
}

function requestSelect(): void {
  const seq = ++selectRequestSeq
  plugin
    .request('telemetry.select', { workspaceId: currentWs, selectedSessionId: read(selectedSessionAtom) })
    .then((r) => {
      if (seq === selectRequestSeq && r && r.snapshot) applySnapshot(r.snapshot)
    })
    .catch(() => {
      /* the lease loop recovers the worker */
    })
}

export function selectSession(id: string): void {
  if (id === read(selectedSessionAtom)) return
  set(selectedSessionAtom, id)
  set(liveAtom, null)
  forcePersist = true
  requestSelect()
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

/** Holds one `telemetry.attach` in flight while the panel is open; backs off if the worker is gone. */
async function leaseLoop(signal: AbortSignal): Promise<void> {
  let failures = 0
  while (!signal.aborted) {
    const started = Date.now()
    try {
      await plugin.request(
        'telemetry.attach',
        { workspaceId: currentWs, selectedSessionId: read(selectedSessionAtom) },
        { timeoutMs: LEASE_TIMEOUT_MS, signal }
      )
      failures = 0
      // A lease normally lasts 95 s; never spin if one comes back early.
      if (Date.now() - started < 1000) await sleep(1000, signal)
    } catch {
      if (signal.aborted) break
      await sleep(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)], signal)
      failures++
      requestSelect()
    }
  }
}

export function setup(ctx: PanelContext): void {
  const { signal } = ctx
  lastPersistAt = 0
  forcePersist = false
  const persisted = read(lastSnapshotAtom)
  currentWs = isSnapshot(persisted) ? persisted.ws : null

  ctx.subscriptions.push(
    plugin.on('telemetry.snapshot', (s) => {
      try {
        applySnapshot(s)
      } catch {
        /* a malformed post must not break the panel */
      }
    })
  )

  const changeWorkspace = (id: string | null) => {
    if (id === currentWs && read(workspaceAtom) !== undefined) return
    currentWs = id
    set(workspaceAtom, id)
    set(liveAtom, null)
    requestSelect()
  }

  ctx.subscriptions.push(
    on('workspace.changed', (p) => {
      const id = p?.context?.workspaceId ?? null
      changeWorkspace(id)
      plugin.request('telemetry.poke', { kind: 'workspace', workspaceId: id }).catch(() => undefined)
    })
  )

  // Agent status changes arrive in bursts: forward at most one hint per 300 ms.
  let pokeTimer: ReturnType<typeof setTimeout> | null = null
  let lastHint: { workspaceId: string | null; sessionId: string | null; state: string | null } | null = null
  ctx.subscriptions.push(
    on('agent.status.changed', (p) => {
      lastHint = { workspaceId: p.workspaceId ?? p.workspaceListId ?? null, sessionId: p.sessionId ?? null, state: p.state }
      if (pokeTimer) return
      pokeTimer = setTimeout(() => {
        pokeTimer = null
        if (signal.aborted || !lastHint) return
        plugin.request('telemetry.poke', { kind: 'agent', ...lastHint }).catch(() => undefined)
      }, 300)
    })
  )
  ctx.subscriptions.push({
    dispose: () => {
      if (pokeTimer) clearTimeout(pokeTimer)
    }
  })

  host
    .call('workspace.readContext')
    .then((c) => changeWorkspace(c?.workspaceId ?? null))
    .catch(() => changeWorkspace(currentWs))
    .finally(() => {
      leaseLoop(signal).catch(() => undefined)
    })
}

// ---------------------------------------------------------------------------------------------
// View

const modeLabel = (m: TelemetrySnapshot['mode']) => (m === 'LIVE' ? 'LIVE' : m === 'LAST_TURN' ? 'LAST TURN' : 'IDLE')

function sessionLabel(k: string, title: string, id: string): string {
  return `${agentLabel(k)} · ${title || id.slice(0, 8)}`
}

function TopBar(props: { snap: TelemetrySnapshot; stale: boolean }) {
  const { snap } = props
  const sel = read(selectedSessionAtom)
  const options = [{ value: 'all', label: `All sessions (${snap.sessionN})` }]
  for (const s of snap.sessions) options.push({ value: s.id, label: `[${agentLabel(s.k)}] ${s.t || s.id.slice(0, 8)}` })
  if (sel !== 'all' && !options.some((o) => o.value === sel)) options.push({ value: sel, label: `Session ${sel.slice(0, 8)}` })
  return (
    <Row justify="between" align="center" gap="xs">
      <Box grow>
        <Select label="Session" labelHidden value={sel} options={options} onChange={selectSession} />
      </Box>
      {props.stale ? <Badge tone="neutral">stale</Badge> : null}
      <Badge tone={snap.working > 0 ? 'accent' : 'neutral'}>{snap.working > 0 ? `● ${snap.working} active` : 'Idle'}</Badge>
    </Row>
  )
}

function Hero(props: { snap: TelemetrySnapshot }) {
  const { snap } = props
  const rate = snap.tps === null ? '—' : `${fmtRate(snap.tps)} tok/s`
  const peak = snap.peak !== null ? fmtRate(snap.peak) : null
  return (
    <Box background="card" border radius="md" padding="sm" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Heading level={2}>{rate}</Heading>
        <Badge tone={snap.mode === 'LIVE' ? 'success' : 'neutral'}>{modeLabel(snap.mode)}</Badge>
      </Row>
      {snap.working > 0 && snap.gen ? (
        <Text size="xs" muted>
          Generating · <RelativeTime at={snap.gen} format="duration" />
          {peak ? ` · Peak ${peak} tok/s` : ''}
        </Text>
      ) : peak ? (
        <Text size="xs" muted>
          Peak step: {peak} tok/s (end-to-end incl. TTFT)
        </Text>
      ) : null}
      {snap.spark ? <Code>{snap.spark}</Code> : null}
    </Box>
  )
}

function Summary(props: { snap: TelemetrySnapshot }) {
  const { snap } = props
  const b = snap.b
  const pre = snap.backfilling ? '≈ ' : ''
  const hit = cacheHit(b)
  const items: KeyValueItem[] = [
    { label: 'Output', value: pre + fmtTokens(b[3]) + (b[4] > 0 ? ` (${fmtTokens(b[4])} think)` : '') },
    { label: 'Fresh input', value: pre + fmtTokens(b[0]) },
    { label: 'Cache read', value: pre + fmtTokens(b[1]) }
  ]
  if (b[2] > 0) items.push({ label: 'Cache write', value: pre + fmtTokens(b[2]) })
  if (hit !== null) items.push({ label: 'Cache hit', value: fmtPct(hit), tone: hit >= 0.7 ? 'success' : undefined })
  items.push({ label: 'Gross total', value: pre + fmtTokens(Math.max(snap.g, gross(b))) })
  if (snap.quota !== null) items.push({ label: 'Quota used', value: `${snap.quota}%` })
  const pct = contextPct(snap.ctx)
  return (
    <Box background="card" border radius="md" padding="sm" gap="xs">
      <KeyValue label="Token summary" items={items} />
      {snap.ctx ? (
        <Row justify="between" gap="xs">
          <Text size="xs" muted>
            Context
          </Text>
          <Text size="xs" muted>
            {pct !== null ? `${fmtTokens(snap.ctx[0])} / ${fmtTokens(snap.ctx[1])} (${pct}%)` : fmtTokens(snap.ctx[0])}
          </Text>
        </Row>
      ) : null}
      {pct !== null ? <Progress label="Context window occupancy" labelHidden value={pct} /> : null}
    </Box>
  )
}

function AgentItem(props: { a: SnapAgent; backfilling: boolean }) {
  const { a } = props
  const label = agentLabel(a.k)
  const pre = props.backfilling && a.b ? '≈ ' : ''
  const title = `${pre}${fmtTokens(a.g)} tok (${a.pct}%)${a.subN > 0 ? ` · +${a.subN} subagents` : ''}`
  const items: KeyValueItem[] = a.b
    ? [
        { label: 'Out', value: fmtTokens(a.b[3]) + (a.b[4] > 0 ? ` (${fmtTokens(a.b[4])} think)` : '') },
        { label: 'Fresh in', value: fmtTokens(a.b[0]) },
        { label: 'Cache read', value: fmtTokens(a.b[1]) },
        { label: 'Cache write', value: fmtTokens(a.b[2]) },
        { label: 'Cache hit', value: fmtPct(cacheHit(a.b)) },
        { label: 'Last turn tok/s', value: fmtRate(a.last) }
      ]
    : [
        { label: 'Total', value: fmtTokens(a.g) },
        { label: 'Speed', value: '— (no local transcript)' }
      ]
  return (
    <Box border radius="md" padding="xs" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Row align="center" gap="xs">
          <Badge tone={a.w ? 'accent' : 'neutral'}>{label}</Badge>
          <Text size="xs" muted truncate>
            {shortModel(a.m)}
          </Text>
        </Row>
        <Text size="xs" weight="semibold">
          {a.tps === null ? '—' : `${fmtRate(a.tps)} tok/s`}
        </Text>
      </Row>
      <Progress label={`${label} token share`} labelHidden value={a.pct} />
      <Collapsible title={title} defaultOpen={false}>
        <Stack gap="xs">
          <KeyValue items={items} />
          {a.subs.map((s) => (
            <Text size="xs" muted truncate>
              {`${shortModel(s.m) || 'subagent'} · ${fmtTokens(s.out)} out · ${s.tps === null ? '—' : fmtRate(s.tps) + ' tok/s'}`}
            </Text>
          ))}
          {a.subN > a.subs.length ? (
            <Text size="xs" muted>
              {`+${a.subN - a.subs.length} more`}
            </Text>
          ) : null}
        </Stack>
      </Collapsible>
    </Box>
  )
}

function Agents(props: { snap: TelemetrySnapshot }) {
  const { agents } = props.snap
  if (agents.length === 0) return null
  return (
    <Stack gap="xs">
      <Row justify="between">
        <Text size="xs" weight="semibold" muted>
          BY AGENT
        </Text>
        <Text size="xs" muted>
          {`${agents.length} ${agents.length === 1 ? 'agent' : 'agents'}`}
        </Text>
      </Row>
      {agents.map((a) => (
        <AgentItem a={a} backfilling={props.snap.backfilling} />
      ))}
    </Stack>
  )
}

const SESSION_COLUMNS = [
  { key: 'session', label: 'Session', width: 'auto', minWidth: 'sm' },
  { key: 'rate', label: 'tok/s', width: 'xs', align: 'end' },
  { key: 'total', label: 'Total', width: 'xs', align: 'end' },
  { key: 'updated', label: 'Updated', width: 'xs', align: 'end', hideBelow: 'sm' }
] as const

function Sessions(props: { snap: TelemetrySnapshot }) {
  const { sessions, sessionN } = props.snap
  if (sessionN === 0) return null
  const rows: TableRow[] = sessions.map((s) => ({
    key: s.id,
    cells: {
      session: sessionLabel(s.k, s.t, s.id),
      rate: s.tps === null ? '—' : fmtRate(s.tps),
      total: fmtTokens(s.g),
      updated: s.u > 0 ? { type: 'relative', at: s.u, format: 'short' } : null
    }
  }))
  return (
    <Collapsible title={`Sessions (${sessionN})`} defaultOpen={false}>
      <Table label="Workspace sessions" maxHeight="sm" columns={SESSION_COLUMNS} rows={rows} onRowAction={({ key }) => selectSession(key)} />
    </Collapsible>
  )
}

export default function Panel() {
  const live = read(liveAtom)
  const ws = read(workspaceAtom)
  const persisted = read(lastSnapshotAtom)
  const sel = read(selectedSessionAtom)
  // A cached snapshot is shown only for the exact scope selected now: same workspace, same session.
  const inScope = (x: TelemetrySnapshot | null): x is TelemetrySnapshot =>
    x !== null && isSnapshot(x) && x.sel === sel && (ws === undefined || x.ws === ws)
  const snap = inScope(live) ? live : inScope(persisted) ? persisted : null
  if (ws === null && !snap) {
    return <EmptyState icon="gauge" title="No workspace focused" description="Open a workspace to see its agents' throughput and tokens." />
  }
  if (!snap) return <Skeleton shape="block" lines={4} label="Loading token telemetry" />
  if (snap.sessionN === 0 && snap.agents.length === 0 && snap.working === 0) {
    return (
      <EmptyState
        icon="gauge"
        title="No agent sessions yet"
        description="Start Claude, Codex, or Antigravity in this workspace to see live throughput and token attribution."
      />
    )
  }
  return (
    <Stack gap="sm">
      <TopBar snap={snap} stale={live === null} />
      {snap.isRemote ? (
        <Callout tone="warning" title="Remote workspace">
          Live transcript speeds require local files; showing Orca session totals only.
        </Callout>
      ) : null}
      {snap.degraded ? (
        <Text size="xs" tone="warning">
          Some oversized or unrecognized log lines were skipped.
        </Text>
      ) : null}
      <Hero snap={snap} />
      <Summary snap={snap} />
      <Agents snap={snap} />
      <Sessions snap={snap} />
    </Stack>
  )
}
