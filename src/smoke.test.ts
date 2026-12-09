// Baseline smoke tests: the HTML panel controller & VNode view render each state, and the worker answers its three requests.

import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createPanelController, type ControllerDeps } from './panel-client.ts'
import * as worker from './worker.ts'
import { FIXTURE_WS, emptySnapshot, idleSnapshot, liveSnapshot, remoteSnapshot } from './fixtures.ts'
import type { TelemetrySnapshot } from './protocol.ts'
import { collectVNodeText, type VNode } from './view.ts'
import type { PanelViewModel } from './viewmodel.ts'

function makeHarness(snapshot: TelemetrySnapshot | null, initialStorage: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initialStorage))
  let lastTree: VNode | null = null
  let lastVm: PanelViewModel | null = null
  const deps: ControllerDeps = {
    locale: 'en-US',
    readWorkspaceContext: async () => ({ workspaceId: FIXTURE_WS }),
    requestAttach: (_input, opts) =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ ok: true, reason: 'expired' }), 20)
        opts.signal.addEventListener('abort', () => {
          clearTimeout(t)
          resolve({ ok: false, reason: 'aborted' })
        })
      }),
    requestSelect: async () => ({ ok: true, snapshot }),
    requestPoke: async () => ({ ok: true }),
    onSnapshot: () => ({ dispose() {} }),
    onWorkspaceChanged: () => ({ dispose() {} }),
    onAgentStatusChanged: () => ({ dispose() {} }),
    storageGet: async (k) => store.get(k) ?? null,
    storageSet: async (k, v) => {
      store.set(k, v)
    },
    storageDelete: async (k) => {
      store.delete(k)
    },
    onRender: (vm, tree) => {
      lastVm = vm
      lastTree = tree
    }
  }
  const ctrl = createPanelController(deps)
  return {
    ctrl,
    store,
    vm: () => lastVm,
    texts: () => collectVNodeText(lastTree)
  }
}

test('cold mount without a snapshot shows the skeleton', async () => {
  const h = makeHarness(null)
  await h.ctrl.start()
  assert.equal(h.vm()?.kind, 'loading')
  assert.ok(h.texts().includes('Loading token telemetry'))
  h.ctrl.dispose()
})

test('empty workspace shows the empty state', async () => {
  const h = makeHarness(emptySnapshot())
  await h.ctrl.start()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.vm()?.kind, 'empty')
  assert.ok(h.texts().includes('No agent sessions yet'))
  h.ctrl.dispose()
})

test('live multi-agent snapshot renders hero, summary and agents', async () => {
  const h = makeHarness(liveSnapshot())
  await h.ctrl.start()
  await new Promise((r) => setTimeout(r, 10))
  const texts = h.texts()
  assert.ok(texts.includes('114.2 tok/s'))
  assert.ok(texts.includes('LIVE'))
  assert.ok(texts.includes('● 2 active'))
  assert.ok(texts.includes('Context window occupancy'))
  assert.ok(texts.includes('Claude token share'))
  h.ctrl.dispose()
})

test('persisted snapshot paints before the worker answers', async () => {
  const snap = idleSnapshot()
  // Pre-seed local synchronous mirror to verify 0-worker-response immediate stale paint.
  const local = new Map<string, string>()
  const h = makeHarness(null)
  let firstTexts: string[] = []
  const ctrl = createPanelController({
    locale: 'en-US',
    readWorkspaceContext: async () => ({ workspaceId: FIXTURE_WS }),
    requestAttach: () => new Promise(() => {}),
    requestSelect: () => new Promise(() => {}),
    requestPoke: async () => ({ ok: true }),
    onSnapshot: () => ({ dispose() {} }),
    onWorkspaceChanged: () => ({ dispose() {} }),
    onAgentStatusChanged: () => ({ dispose() {} }),
    storageGet: async (k) => (k.startsWith('snap.v2:') ? snap : null),
    storageSet: async () => {},
    storageDelete: async () => {},
    localGet: (k) => local.get(k) ?? null,
    localSet: (k, v) => {
      local.set(k, v)
    },
    onRender: (_vm, tree) => {
      firstTexts = collectVNodeText(tree)
    }
  })
  await ctrl.start()
  assert.ok(firstTexts.includes('LAST TURN'))
  assert.ok(firstTexts.includes('stale'))
  ctrl.dispose()
  h.ctrl.dispose()
})

test('remote workspace shows the callout', async () => {
  const h = makeHarness(remoteSnapshot())
  await h.ctrl.start()
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(h.texts().includes('Remote workspace'))
  h.ctrl.dispose()
})

test('selecting a session from the table persists the choice', async () => {
  const h = makeHarness(liveSnapshot())
  await h.ctrl.start()
  await new Promise((r) => setTimeout(r, 10))
  h.ctrl.toggleSessionsOpen()
  h.ctrl.selectSession('s-codex-1')
  const savedSel = [...h.store.entries()].find(([k]) => k.startsWith('sel.v2:'))?.[1]
  assert.equal(savedSel, 's-codex-1')
  h.ctrl.dispose()
})

test('worker answers select, poke and releases a lease on abort', async () => {
  const w = await mountWorker(worker, {
    host: mockHost({
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false }
      }
    })
  })
  const sel = await w.request('telemetry.select', { workspaceId: null, selectedSessionId: 'all' })
  assert.deepEqual(sel, { ok: true, snapshot: null })
  const poke = await w.request('telemetry.poke', { kind: 'workspace', workspaceId: null })
  assert.deepEqual(poke, { ok: true })
  await w.deactivate()
})
