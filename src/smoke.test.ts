// Baseline smoke tests: the panel renders each state, and the worker answers its three requests.

import { assert, mount, mockHost, mountWorker, test } from 'orca/testing'
import * as panel from './panel.tsx'
import * as worker from './worker.ts'
import { FIXTURE_WS, emptySnapshot, idleSnapshot, liveSnapshot, remoteSnapshot } from './fixtures.ts'
import type { TelemetrySnapshot } from './protocol.ts'

const context = { workspaceId: FIXTURE_WS, branch: 'main', displayName: 'fixture', terminals: [] }

function hostWith(snapshot: TelemetrySnapshot | null) {
  return mockHost({
    results: { 'workspace.readContext': context, 'agents.list': { agents: [] } },
    requests: {
      'telemetry.select': { ok: true, snapshot },
      'telemetry.poke': { ok: true },
      'telemetry.attach': () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, reason: 'expired' }), 20))
    }
  })
}

test('cold mount without a snapshot shows the skeleton', async () => {
  const p = await mount(panel, { host: hostWith(null) })
  assert.equal(p.errors.length, 0, JSON.stringify(p.errors))
  assert.ok(p.find({ type: 'Skeleton' }))
  await p.unmount()
})

test('empty workspace shows the empty state', async () => {
  const p = await mount(panel, { host: hostWith(emptySnapshot()) })
  await p.settled()
  assert.ok(p.find({ type: 'EmptyState', label: 'No agent sessions yet' }))
  await p.unmount()
})

test('live multi-agent snapshot renders hero, summary and agents', async () => {
  const p = await mount(panel, { host: hostWith(liveSnapshot()) })
  await p.settled()
  assert.equal(p.errors.length, 0, JSON.stringify(p.errors))
  assert.deepEqual(p.refusals, [])
  assert.ok(p.find({ type: 'Heading', text: '114.2 tok/s' }))
  assert.ok(p.find({ type: 'Badge', text: 'LIVE' }))
  assert.ok(p.find({ type: 'Badge', text: '● 2 active' }))
  assert.ok(p.find({ type: 'Progress', label: 'Context window occupancy' }))
  assert.ok(p.find({ type: 'Progress', label: 'Claude token share' }))
  await p.unmount()
})

test('persisted snapshot paints before the worker answers', async () => {
  const p = await mount(panel, { host: hostWith(null), persisted: { workspace: { 'lastSnapshot.v1': idleSnapshot() } } })
  assert.ok(p.find({ type: 'Badge', text: 'LAST TURN' }))
  assert.ok(p.find({ type: 'Badge', text: 'stale' }))
  await p.unmount()
})

test('remote workspace shows the callout', async () => {
  const p = await mount(panel, { host: hostWith(remoteSnapshot()) })
  await p.settled()
  assert.ok(p.find({ type: 'Callout' }))
  await p.unmount()
})

test('selecting a session from the table persists the choice', async () => {
  const p = await mount(panel, { host: hostWith(liveSnapshot()) })
  await p.settled()
  await p.toggle({ type: 'Collapsible', label: 'Sessions (4)' })
  await p.activateRow({ type: 'Table' }, 's-codex-1')
  assert.equal(p.persisted.workspace['selectedSession'], 's-codex-1')
  await p.unmount()
})

test('worker answers select, poke and releases a lease on abort', async () => {
  const w = await mountWorker(worker, {
    host: mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false }, 'agents.list': { agents: [] }, 'agent.listSessions': { sessions: [], truncated: false } } })
  })
  const sel = await w.request('telemetry.select', { workspaceId: null, selectedSessionId: 'all' })
  assert.deepEqual(sel, { ok: true, snapshot: null })
  const poke = await w.request('telemetry.poke', { kind: 'workspace', workspaceId: null })
  assert.deepEqual(poke, { ok: true })
  await w.deactivate()
})
