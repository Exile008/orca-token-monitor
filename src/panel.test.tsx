import { assert, describe, hostError, mockHost, mount, test, type MockRequests, type TestPanel, type TreeSnapshot } from 'orca/testing'
import * as panel from './panel.tsx'
import { backfillingSnapshot, emptySnapshot, FIXTURE_WS, idleSnapshot, liveSnapshot, remoteSnapshot } from './fixtures.ts'
import type { SelectInput, TelemetrySnapshot } from './protocol.ts'

const context = (id: string) => ({ workspaceId: id, branch: 'main', displayName: 'qa', terminals: [] })
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
function panelHost(overrides: MockRequests) {
  return mockHost({ results: { 'workspace.readContext': context(FIXTURE_WS) }, requests: {
    'telemetry.attach': async () => { await delay(10); return { ok: true, reason: 'expired' } },
    'telemetry.poke': { ok: true }, ...overrides
  } })
}
function count(node: TreeSnapshot | string | null): number {
  if (node === null) return 0
  if (typeof node === 'string') return 1
  return 1 + (node.children ?? []).reduce((n, child) => n + count(child), 0)
}
function healthy(view: TestPanel) {
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  const nodes = count(view.tree())
  assert.ok(nodes > 0 && nodes <= 200, nodes + ' serialized nodes including text and collapsed descendants')
}
const selected = (s: TelemetrySnapshot, input: SelectInput) => ({
  ...s, ws: input.workspaceId, sel: input.selectedSessionId, tps: input.selectedSessionId === 'all' ? 114.2 : 22.5
})

describe('Native sidebar', () => {
  test('persisted first paint needs zero worker responses; live post replaces stale badge', async () => {
    const host = panelHost({ 'telemetry.select': { ok: true, snapshot: null } })
    const persisted = { workspace: { 'lastSnapshot.v1': idleSnapshot() } }
    // mount() waits for pending fake-host calls. Isolate the first render before enabling setup.
    const first = await mount(panel.default, { host, persisted })
    try {
      assert.ok(first.find({ type: 'Heading', text: '88.1 tok/s' }))
      assert.ok(first.find({ type: 'Badge', text: 'stale' }))
      assert.equal(host.calls.filter(c => c.method.includes('request')).length, 0)
      healthy(first)
    } finally { await first.unmount() }
    const v = await mount(panel, { host, persisted })
    try {
      assert.ok(v.find({ type: 'Heading', text: '88.1 tok/s' }))
      assert.ok(v.find({ type: 'Badge', text: 'stale' }))
      healthy(v)
      await v.post('telemetry.snapshot', liveSnapshot())
      assert.ok(v.find({ type: 'Heading', text: '114.2 tok/s' }))
      assert.equal(v.find({ type: 'Badge', text: 'stale' }), null)
      healthy(v)
    } finally { await v.unmount() }
  })
  test('workspace event changes scope, pokes worker and rejects a previous-workspace post', async () => {
    const inputs: SelectInput[] = []
    const pokes: unknown[] = []
    const host = panelHost({
      'telemetry.select': input => {
        inputs.push(input)
        return { ok: true, snapshot: { ...liveSnapshot(), ws: input.workspaceId, tps: input.workspaceId === 'next' ? 33 : 114.2 } }
      },
      'telemetry.poke': p => { pokes.push(p); return { ok: true } }
    })
    const v = await mount(panel, { host })
    try {
      await v.emit('workspace.changed', { context: context('next') })
      await v.post('telemetry.snapshot', liveSnapshot())
      assert.deepEqual(inputs.at(-1), { workspaceId: 'next', selectedSessionId: 'all' })
      assert.deepEqual(pokes.at(-1), { kind: 'workspace', workspaceId: 'next' })
      assert.ok(v.find({ type: 'Heading', text: '33.0 tok/s' }))
      healthy(v)
    } finally { await v.unmount() }
  })
  test('Select and Table onRowAction persist the filter and replace the displayed scope', async () => {
    const calls: SelectInput[] = []
    const host = panelHost({ 'telemetry.select': p => { calls.push(p); return { ok: true, snapshot: selected(liveSnapshot(), p) } } })
    const v = await mount(panel, { host })
    try {
      await v.select({ type: 'Select' }, 's-codex-1')
      assert.equal(v.persisted.workspace.selectedSession, 's-codex-1')
      assert.ok(v.find({ type: 'Heading', text: '22.5 tok/s' }))
      await v.toggle({ type: 'Collapsible', label: 'Sessions (4)' })
      assert.deepEqual(v.columnsOf({ type: 'Table' }, { width: 280 }), ['session', 'rate', 'total'])
      await v.activateRow({ type: 'Table' }, 's-agy-1')
      assert.deepEqual(calls.slice(-2).map(x => x.selectedSessionId), ['s-codex-1', 's-agy-1'])
      assert.equal(v.valueOf({ type: 'Select' }), 's-agy-1')
      assert.equal(v.persisted.workspace.selectedSession, 's-agy-1')
      healthy(v)
    } finally { await v.unmount() }
  })
  test('pending filter selection never displays previous scope totals under the new selection', async () => {
    const host = panelHost({ 'telemetry.select': p => p.selectedSessionId === 'all'
      ? { ok: true, snapshot: liveSnapshot() } : { ok: true, snapshot: null } })
    const v = await mount(panel, { host })
    try {
      await v.select({ type: 'Select' }, 's-codex-1')
      assert.equal(v.persisted.workspace.selectedSession, 's-codex-1')
      healthy(v)
      assert.equal(v.find({ type: 'Heading', text: '114.2 tok/s' })?.text ?? null, null)
    } finally { await v.unmount() }
  })
  test('incomplete persisted snapshot recovers to the loading state without a render exception', async () => {
    const v = await mount(panel, { host: panelHost({ 'telemetry.select': { ok: true, snapshot: null } }),
      persisted: { workspace: { 'lastSnapshot.v1': { v: 1, ws: FIXTURE_WS, sel: 'all', agents: [] } } } })
    try {
      healthy(v)
      assert.ok(v.find({ type: 'Skeleton' }))
    } finally { await v.unmount() }
  })
  for (const [name, make] of [['empty', emptySnapshot], ['remote', remoteSnapshot], ['idle', idleSnapshot], ['backfill', backfillingSnapshot]] as const) {
    test('tree and diagnostics for ' + name, async () => {
      const v = await mount(panel, { host: panelHost({ 'telemetry.select': { ok: true, snapshot: make() } }) })
      try {
        healthy(v)
        if (name === 'empty') assert.ok(v.find({ type: 'EmptyState', label: 'No agent sessions yet' }))
        if (name === 'remote') assert.ok(v.find({ type: 'Callout', label: 'Remote workspace' }))
        if (name === 'idle') assert.ok(v.find({ type: 'Badge', text: 'LAST TURN' }))
        if (name === 'backfill') {
          for (const label of ['Claude', 'Codex', 'Antigravity', 'OpenCode']) assert.ok(v.find({ type: 'Badge', text: label }), label)
          assert.equal(v.find({ type: 'Progress', label: 'Context window occupancy' })?.props.value, 31)
          const items = v.find({ type: 'KeyValue', label: 'Token summary' })?.props.items as { label: string; value: string }[]
          assert.match(items.find(x => x.label === 'Gross total')!.value, /^≈/)
          const detail = { type: 'Collapsible', label: /2 subagents/ }
          await v.toggle(detail)
          assert.ok(v.find({ type: 'Text', text: /8\.4k out/ }))
          healthy(v)
        }
      } finally { await v.unmount() }
    })
  }
  test('largest supported list with details opened remains within 200 serialized nodes', async () => {
    const s = liveSnapshot()
    s.agents = Array.from({ length: 8 }, (_, i) => ({ ...s.agents[0], k: 'agent' + i, g: 100 + i, subN: 4,
      subs: Array.from({ length: 4 }, () => ({ m: 'x', out: 10, tps: 2 })) }))
    s.sessions = []
    s.sessionN = 0
    assert.ok(Buffer.byteLength(JSON.stringify(s)) <= 4096)
    const v = await mount(panel, { host: panelHost({ 'telemetry.select': { ok: true, snapshot: s } }) })
    try {
      for (const elem of v.findAll({ type: 'Collapsible' })) await v.toggle(elem)
      healthy(v)
    } finally { await v.unmount() }
  })
  for (const theme of ['light', 'dark'] as const) {
    test(theme + ' catalog layout keeps required columns at 260, 300 and 340 px', async () => {
      const v = await mount(panel, { theme, host: panelHost({ 'telemetry.select': { ok: true, snapshot: liveSnapshot() } }) })
      try {
        await v.toggle({ type: 'Collapsible', label: 'Sessions (4)' })
        for (const width of [260, 300, 340]) assert.deepEqual(v.columnsOf({ type: 'Table' }, { width }), ['session', 'rate', 'total'])
        assert.deepEqual(v.columnsOf({ type: 'Table' }, { width: 360 }), ['session', 'rate', 'total', 'updated'])
        healthy(v)
      } finally { await v.unmount() }
    })
  }
  test('unavailable retries after 250 ms, 1 s, 4 s and stays capped at 4 s', async () => {
    const attempts: number[] = []
    const host = panelHost({
      'telemetry.select': { ok: true, snapshot: null },
      'telemetry.attach': () => { attempts.push(performance.now()); throw hostError('unavailable', 'restarting') }
    })
    const v = await mount(panel, { host })
    try {
      const deadline = performance.now() + 14_000
      while (attempts.length < 5 && performance.now() < deadline) await delay(50)
      assert.equal(attempts.length, 5)
      for (const [i, expected] of [250, 1000, 4000, 4000].entries()) {
        const elapsed = attempts[i + 1] - attempts[i]
        assert.ok(elapsed >= expected - 10 && elapsed < expected + 750, 'delay ' + elapsed + ' vs ' + expected)
      }
      healthy(v)
    } finally { await v.unmount() }
  })
})

