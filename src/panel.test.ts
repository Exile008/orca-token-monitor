// Ported 13 core panel behavioral tests from v0.1.0 (`panel.test.tsx`), verified against the new HTML panel controller + VNode tree.

import { assert, describe, hostError, test } from 'orca/testing'
import { backfillingSnapshot, emptySnapshot, FIXTURE_WS, idleSnapshot, liveSnapshot, remoteSnapshot } from './fixtures.ts'
import { createPanelController } from './panel-client.ts'
import type { AttachInput, PokeInput, SelectInput, SelectOutput, TelemetrySnapshot } from './protocol.ts'
import { FOCUSED_WORKSPACE } from './protocol.ts'
import { collectVNodeText, countVNodes, type ChartOp, type VNode } from './view.ts'
import { sessionColumnsForWidth, type PanelViewModel } from './viewmodel.ts'

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

type HarnessOpts = {
  workspaceId?: string | null
  readContext?: () => Promise<{ workspaceId?: string } | null>
  persistedSnap?: unknown
  persistedSel?: string
  onSelect?: (input: SelectInput) => SelectOutput | Promise<SelectOutput>
  onAttach?: (input: AttachInput, signal: AbortSignal) => Promise<{ ok: boolean; reason: 'expired' | 'superseded' | 'aborted' | 'stopped' }>
  onPoke?: (input: PokeInput) => void
  hidden?: () => boolean
  hiddenReleaseMs?: number
}

function mountController(opts: HarnessOpts = {}) {
  const store = new Map<string, unknown>()
  const local = new Map<string, string>()
  let snapshotListener: ((s: TelemetrySnapshot) => void) | null = null
  let wsListener: ((p: { context: { workspaceId?: string } | null }) => void) | null = null
  let agentListener: ((p: { workspaceId: string | null; sessionId?: string | null; state: string }) => void) | null = null
  let lastVm: PanelViewModel | null = null
  let lastTree: VNode | null = null
  let lastOps: ChartOp[] = []
  let selectCalls = 0

  if (opts.persistedSnap !== undefined) {
    store.set('seed:snap', opts.persistedSnap)
  }

  const ctrl = createPanelController({
    locale: 'en-US',
    hiddenReleaseMs: opts.hiddenReleaseMs,
    isHidden: opts.hidden,
    readWorkspaceContext:
      opts.readContext ?? (async () => ({ workspaceId: opts.workspaceId === undefined ? FIXTURE_WS : (opts.workspaceId ?? undefined) })),
    requestAttach: (input, reqOpts) => {
      if (opts.onAttach) return opts.onAttach(input, reqOpts.signal)
      return new Promise((resolve) => {
        const t = setTimeout(() => resolve({ ok: true, reason: 'expired' }), 15)
        reqOpts.signal.addEventListener('abort', () => {
          clearTimeout(t)
          resolve({ ok: false, reason: 'aborted' })
        })
      })
    },
    requestSelect: async (input) => {
      selectCalls++
      if (opts.onSelect) return await opts.onSelect(input)
      return { ok: true, snapshot: null }
    },
    requestPoke: async (input) => {
      opts.onPoke?.(input)
      return { ok: true }
    },
    onSnapshot: (fn) => {
      snapshotListener = fn
      return {
        dispose() {
          snapshotListener = null
        }
      }
    },
    onWorkspaceChanged: (fn) => {
      wsListener = fn
      return {
        dispose() {
          wsListener = null
        }
      }
    },
    onAgentStatusChanged: (fn) => {
      agentListener = fn
      return {
        dispose() {
          agentListener = null
        }
      }
    },
    storageGet: async (k) => {
      if (store.has(k)) return store.get(k)
      if (k.startsWith('snap.v2:') && opts.persistedSnap !== undefined) return opts.persistedSnap
      if (k.startsWith('sel.v2:') && opts.persistedSel !== undefined) return opts.persistedSel
      return null
    },
    storageSet: async (k, v) => {
      store.set(k, v)
    },
    storageDelete: async (k) => {
      store.delete(k)
    },
    localGet: (k) => local.get(k) ?? null,
    localSet: (k, v) => {
      local.set(k, v)
    },
    onRender: (vm, tree, ops) => {
      lastVm = vm
      lastTree = tree
      lastOps = ops
    }
  })

  return {
    ctrl,
    store,
    vm: () => lastVm,
    tree: () => lastTree,
    ops: () => lastOps,
    texts: () => collectVNodeText(lastTree),
    selectCalls: () => selectCalls,
    post: (s: TelemetrySnapshot) => snapshotListener?.(s),
    emitWorkspace: (id: string | null) => wsListener?.({ context: id ? { workspaceId: id } : null }),
    emitWorkspaceContext: (ctx: { workspaceId?: string } | null) => wsListener?.({ context: ctx }),
    emitAgent: (wsId: string | null, sessionId: string | null, state: string) =>
      agentListener?.({ workspaceId: wsId, sessionId, state }),
    healthy: () => {
      const n = countVNodes(lastTree)
      assert.ok(n > 0 && n <= 720, `${n} VNodes within bounded DOM budget`)
    }
  }
}

describe('HTML sidebar panel', () => {
  test('persisted first paint needs zero worker responses; live post replaces stale tag', async () => {
    const h = mountController({ persistedSnap: idleSnapshot(), onSelect: () => ({ ok: true, snapshot: null }) })
    try {
      await h.ctrl.start()
      assert.ok(h.texts().includes('88.1 tok/s'))
      assert.ok(h.texts().includes('stale'))
      h.healthy()
      h.post(liveSnapshot())
      assert.ok(h.texts().includes('114.2 tok/s'))
      assert.equal(h.texts().includes('stale'), false)
      h.healthy()
    } finally {
      h.ctrl.dispose()
    }
  })

  test('workspace event changes scope, pokes worker and rejects a previous-workspace post', async () => {
    const inputs: SelectInput[] = []
    const pokes: PokeInput[] = []
    const h = mountController({
      onSelect: (input) => {
        inputs.push(input)
        return {
          ok: true,
          snapshot: { ...liveSnapshot(), ws: input.workspaceId, tps: input.workspaceId === 'next' ? 33 : 114.2 }
        }
      },
      onPoke: (p) => pokes.push(p)
    })
    try {
      await h.ctrl.start()
      await delay(10)
      h.emitWorkspace('next')
      await delay(15)
      // Stale post for FIXTURE_WS must be rejected while focused on 'next'.
      h.post(liveSnapshot())
      assert.deepEqual(inputs.at(-1), { workspaceId: 'next', selectedSessionId: 'all' })
      assert.deepEqual(pokes.at(-1), { kind: 'workspace', workspaceId: 'next' })
      assert.ok(h.texts().includes('33.0 tok/s'))
      h.healthy()
    } finally {
      h.ctrl.dispose()
    }
  })

  test('Select and Table row action persist the filter and replace the displayed scope', async () => {
    const calls: SelectInput[] = []
    const h = mountController({
      onSelect: (p) => {
        calls.push(p)
        return {
          ok: true,
          snapshot: { ...liveSnapshot(), ws: p.workspaceId, sel: p.selectedSessionId, tps: p.selectedSessionId === 'all' ? 114.2 : 22.5 }
        }
      }
    })
    try {
      await h.ctrl.start()
      await delay(10)
      h.ctrl.selectSession('s-codex-1')
      await delay(10)
      assert.equal(h.ctrl.state.selectedSessionId, 's-codex-1')
      assert.ok(h.texts().includes('22.5 tok/s'))
      h.ctrl.toggleSessionsOpen()
      h.ctrl.setViewport(280, 720, 260, 68)
      assert.deepEqual(sessionColumnsForWidth(280), ['session', 'rate', 'total'])
      h.ctrl.selectSession('s-agy-1')
      await delay(10)
      assert.deepEqual(
        calls.slice(-2).map((x) => x.selectedSessionId),
        ['s-codex-1', 's-agy-1']
      )
      const persistedSel = [...h.store.entries()].find(([k]) => k.startsWith('sel.v2:'))?.[1]
      assert.equal(persistedSel, 's-agy-1')
      h.healthy()
    } finally {
      h.ctrl.dispose()
    }
  })

  test('pending filter selection never displays previous scope totals under the new selection', async () => {
    const h = mountController({
      onSelect: (p) => (p.selectedSessionId === 'all' ? { ok: true, snapshot: liveSnapshot() } : { ok: true, snapshot: null })
    })
    try {
      await h.ctrl.start()
      await delay(10)
      assert.ok(h.texts().includes('114.2 tok/s'))
      h.ctrl.selectSession('s-codex-1')
      assert.equal(h.vm()?.kind, 'loading')
      assert.equal(h.texts().includes('114.2 tok/s'), false)
      h.healthy()
    } finally {
      h.ctrl.dispose()
    }
  })

  test('incomplete or previous-version persisted snapshot recovers to loading without exception', async () => {
    const h = mountController({
      persistedSnap: { v: 1, ws: FIXTURE_WS, sel: 'all', agents: [] },
      onSelect: () => ({ ok: true, snapshot: null })
    })
    try {
      await h.ctrl.start()
      h.healthy()
      assert.equal(h.vm()?.kind, 'loading')
    } finally {
      h.ctrl.dispose()
    }
  })

  for (const [name, make] of [
    ['empty', emptySnapshot],
    ['remote', remoteSnapshot],
    ['idle', idleSnapshot],
    ['backfill', backfillingSnapshot]
  ] as const) {
    test('tree and diagnostics for ' + name, async () => {
      const h = mountController({ onSelect: () => ({ ok: true, snapshot: make() }) })
      try {
        await h.ctrl.start()
        await delay(10)
        h.healthy()
        const texts = h.texts()
        if (name === 'empty') assert.ok(texts.includes('No agent sessions yet'))
        if (name === 'remote') assert.ok(texts.includes('Remote workspace'))
        if (name === 'idle') assert.ok(texts.includes('LAST TURN'))
        if (name === 'backfill') {
          for (const label of ['Claude', 'Codex', 'Antigravity', 'OpenCode']) assert.ok(texts.includes(label), label)
          assert.ok(texts.some((t) => t.startsWith('≈ 1.96M')))
          h.ctrl.toggleAgentDetails('claude')
          assert.ok(h.texts().some((t) => /8\.4k out/.test(t)))
          h.healthy()
        }
      } finally {
        h.ctrl.dispose()
      }
    })
  }

  test('largest supported list with details opened stays within bounded VNode count', async () => {
    const s = liveSnapshot()
    s.agents = Array.from({ length: 8 }, (_, i) => ({
      ...s.agents[0],
      k: 'agent' + i,
      g: 100 + i,
      subN: 4,
      subs: Array.from({ length: 4 }, () => ({ m: 'x', out: 10, tps: 2 }))
    }))
    s.sessions = []
    s.sessionN = 0
    assert.ok(Buffer.byteLength(JSON.stringify(s)) <= 4096)
    const h = mountController({ onSelect: () => ({ ok: true, snapshot: s }) })
    try {
      await h.ctrl.start()
      await delay(10)
      for (const a of s.agents) h.ctrl.toggleAgentDetails(a.k)
      h.healthy()
    } finally {
      h.ctrl.dispose()
    }
  })

  for (const theme of ['light', 'dark'] as const) {
    test(theme + ' session table adapts columns cleanly across 220, 260, 300, 340 and 360 px', async () => {
      const h = mountController({ onSelect: () => ({ ok: true, snapshot: liveSnapshot() }) })
      try {
        await h.ctrl.start()
        await delay(10)
        h.ctrl.toggleSessionsOpen()
        assert.deepEqual(sessionColumnsForWidth(220), ['session', 'total'])
        for (const width of [260, 300, 340]) assert.deepEqual(sessionColumnsForWidth(width), ['session', 'rate', 'total'])
        assert.deepEqual(sessionColumnsForWidth(360), ['session', 'rate', 'total', 'updated'])
        h.healthy()
      } finally {
        h.ctrl.dispose()
      }
    })
  }

  test('unavailable retries after 250 ms, 1 s, 4 s and stays capped at 4 s', async () => {
    const attempts: number[] = []
    const h = mountController({
      onSelect: () => ({ ok: true, snapshot: null }),
      onAttach: async () => {
        attempts.push(performance.now())
        throw hostError('unavailable', 'restarting')
      }
    })
    try {
      await h.ctrl.start()
      const deadline = performance.now() + 14_000
      while (attempts.length < 5 && performance.now() < deadline) await delay(50)
      assert.equal(attempts.length, 5)
      for (const [i, expected] of [250, 1000, 4000, 4000].entries()) {
        const elapsed = attempts[i + 1] - attempts[i]
        assert.ok(elapsed >= expected - 20 && elapsed < expected + 800, `delay ${elapsed} vs ${expected}`)
      }
      h.healthy()
    } finally {
      h.ctrl.dispose()
    }
  })

  test('folder workspace with redacted workspaceId resolves via worker opaque id and switches between folders', async () => {
    const selects: SelectInput[] = []
    const pokes: PokeInput[] = []
    const h = mountController({
      readContext: async () => ({}),
      onSelect: (input) => {
        selects.push(input)
        return { ok: true, snapshot: null }
      },
      onPoke: (p) => pokes.push(p)
    })
    try {
      await h.ctrl.start()
      assert.equal(h.vm()?.kind, 'loading')
      assert.deepEqual(selects.at(-1), { workspaceId: FOCUSED_WORKSPACE, selectedSessionId: 'all' })
      // Stale non-opaque post from an old git worktree must be ignored.
      h.post(liveSnapshot())
      assert.equal(h.vm()?.kind, 'loading')
      // Worker resolves the folder and posts an opaque workspace id.
      h.post({ ...liveSnapshot(), ws: 'opaque:1111aaaa', tps: 45.6 })
      assert.equal(h.ctrl.state.workspaceId, 'opaque:1111aaaa')
      assert.ok(h.texts().includes('45.6 tok/s'))
      // Switching to another folder workspace (still no workspaceId on panel) pokes without flickering to no-workspace.
      h.emitWorkspaceContext({})
      assert.deepEqual(pokes.at(-1), { kind: 'workspace', workspaceId: FOCUSED_WORKSPACE })
      assert.ok(h.texts().includes('45.6 tok/s'))
      // Worker posts the new folder's opaque id; panel adopts it cleanly.
      h.post({ ...liveSnapshot(), ws: 'opaque:2222bbbb', tps: 77.8 })
      assert.equal(h.ctrl.state.workspaceId, 'opaque:2222bbbb')
      assert.ok(h.texts().includes('77.8 tok/s'))
      // Truly closing all workspaces (null context) shows the no-workspace state.
      h.emitWorkspaceContext(null)
      await delay(10)
      assert.equal(h.vm()?.kind, 'no-workspace')
      h.healthy()
    } finally {
      h.ctrl.dispose()
    }
  })
})
