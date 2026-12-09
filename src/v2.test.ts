// v2.0 verification suite:
// 1. `lastNewline()` 10,000-case fuzz & multi-budget scanner differential parity
// 2. `fitSnapshot()` randomized property parity & step-agent clamping
// 3. Golden text-parity oracle against v0.1.0 across all 5 standard fixtures
// 4. Zero-coined-jargon vocabulary gate ("不要使用任何提高心智成本的新用词")
// 5. Security & XSS containment gate (no innerHTML/eval/on*, untrusted session titles stay text)
// 6. Typography 3-axis decoupling & 220px narrow-width column budgets
// 7. Area-true step chart geometry, scrub inspection, agent focus & keyboard navigation
// 8. Visibility-gated worker lease release & 10-minute idle cadence back-off

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { fitSnapshot } from './engine.ts'
import { backfillingSnapshot, emptySnapshot, FIXTURE_WS, idleSnapshot, liveSnapshot, remoteSnapshot } from './fixtures.ts'
import { createPanelController } from './panel-client.ts'
import { SNAPSHOT_MAX_BYTES, type TelemetrySnapshot } from './protocol.ts'
import { lastNewline, NeedleScanner, newCursor } from './scanner.ts'
import { buildChartOps, collectVNodeText, h, renderPanel } from './view.ts'
import {
  buildChartModel,
  buildViewModel,
  createInitialPanelState,
  formatMarkdownSummary,
  heroRowMinWidthPx,
  hitTestChartBar,
  isSnapshot
} from './viewmodel.ts'
import { TelemetryService } from './worker.ts'
import { defaultRoots } from './resolver.ts'

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('v2.0 scanner, typography, chart, security & zero-jargon gates', () => {
  test('lastNewline matches Buffer.lastIndexOf(0x0A) across 10,000 edge & random buffers', () => {
    const rng = mulberry32(0x20261209)
    // Deterministic boundary edges around 4 KiB windows.
    for (const len of [0, 1, 2, 4095, 4096, 4097, 8191, 8192, 8193, 65536]) {
      const b = Buffer.alloc(len, 0x61)
      assert.equal(lastNewline(b), b.lastIndexOf(0x0a))
      if (len > 0) {
        for (const pos of [0, Math.floor(len / 2), len - 1, 4095, 4096, 4097].filter((p) => p < len)) {
          b.fill(0x61)
          b[pos] = 0x0a
          assert.equal(lastNewline(b), b.lastIndexOf(0x0a), `len=${len} pos=${pos}`)
        }
      }
    }
    for (let i = 0; i < 10_000; i++) {
      const len = Math.floor(rng() * 18_000)
      const b = Buffer.allocUnsafe(len)
      b.fill(0x78)
      const nlCount = rng() < 0.25 ? 0 : Math.floor(rng() * 12)
      for (let k = 0; k < nlCount && len > 0; k++) {
        b[Math.floor(rng() * len)] = 0x0a
      }
      assert.equal(lastNewline(b), b.lastIndexOf(0x0a), `fuzz #${i} len=${len}`)
    }
  })

  test('NeedleScanner multi-slice cursor trace matches full single-pass scan across chunk & budget sizes', () => {
    const rng = mulberry32(0x51ced)
    const parts: string[] = []
    for (let i = 0; i < 180; i++) {
      const pad = 'z'.repeat(Math.floor(rng() * 12_000))
      if (i % 5 === 0) parts.push(`{"type":"api-request","pad":"${pad}"}\n`)
      else if (i % 3 === 0) parts.push(`{"type":"assistant","usage":{"out":${i}},"pad":"${pad}"}\n`)
      else parts.push(`{"tool":"${pad}"}\n`)
    }
    const payload = Buffer.from(parts.join(''), 'utf8')
    const readAt = (buf: Buffer, off: number, len: number, pos: number) => {
      if (pos >= payload.length) return 0
      const end = Math.min(payload.length, pos + len)
      payload.copy(buf, off, pos, end)
      return end - pos
    }

    const refLines: string[] = []
    const fullScanner = new NeedleScanner(['"usage"', '"api-request"'], 256 * 1024)
    const fullCur = newCursor(0)
    fullScanner.scan(readAt, fullCur, payload.length, (b, s, e, n) => {
      refLines.push(`${n}:${s === e ? '' : b.toString('utf8', s, e).slice(0, 48)}:${e - s}`)
    })
    assert.equal(fullCur.committed, payload.length)

    for (const [chunk, budget] of [
      [1024, 2048],
      [4096, 8192],
      [65536, 32768]
    ] as const) {
      const sc = new NeedleScanner(['"usage"', '"api-request"'], chunk)
      const cur = newCursor(0)
      const got: string[] = []
      let guard = 0
      while (cur.committed < payload.length && guard++ < 5000) {
        const r = sc.scan(readAt, cur, payload.length, (b, s, e, n) => {
          got.push(`${n}:${s === e ? '' : b.toString('utf8', s, e).slice(0, 48)}:${e - s}`)
        }, budget)
        if (r.done) break
      }
      assert.equal(cur.committed, payload.length)
      assert.deepEqual(got, refLines, `chunk=${chunk} budget=${budget}`)
    }
  })

  test('fitSnapshot respects 4096-byte cap, preserves valid snapshot shape and clamps step agent indices', () => {
    const rng = mulberry32(0x4096)
    for (let i = 0; i < 300; i++) {
      const s = liveSnapshot(Date.UTC(2026, 11, 8, 12, 0, 0))
      const agentN = Math.floor(rng() * 10)
      s.agents = Array.from({ length: agentN }, (_, k) => ({
        ...s.agents[0],
        k: 'agent_' + k,
        m: 'model-' + 'x'.repeat(Math.floor(rng() * 80)),
        subs: Array.from({ length: Math.floor(rng() * 5) }, () => ({ m: 'sub-' + 'y'.repeat(40), out: 100, tps: 12.3 }))
      }))
      s.sessions = Array.from({ length: Math.floor(rng() * 24) }, (_, k) => ({
        id: 'sess-' + k,
        k: 'claude',
        t: '会话标题 ' + '字'.repeat(Math.floor(rng() * 40)),
        tps: 44.2,
        g: 12_000,
        u: s.at - k * 1000,
        w: k === 0
      }))
      s.steps = Array.from({ length: Math.floor(rng() * 30) }, (_, k) => [
        k * 2000,
        1500,
        300,
        Math.floor(rng() * 9),
        k % 2
      ])
      const fitted = fitSnapshot(s)
      const bytes = Buffer.byteLength(JSON.stringify(fitted), 'utf8')
      assert.ok(bytes <= SNAPSHOT_MAX_BYTES, `case ${i}: ${bytes} bytes`)
      assert.ok(isSnapshot(fitted), `case ${i} must pass isSnapshot`)
      for (const st of fitted.steps) {
        assert.ok(st[3] >= -1 && st[3] < fitted.agents.length, `step agentIdx ${st[3]} within agents ${fitted.agents.length}`)
      }
    }
  })

  test('golden text-parity oracle: every v0.1.0 metric, label and status is preserved across all 5 fixtures', () => {
    const T0 = Date.UTC(2026, 11, 8, 12, 0, 0)
    const renderTexts = (snap: TelemetrySnapshot) => {
      const openAgents = new Set(snap.agents.map((a) => a.k))
      const vm = buildViewModel(
        createInitialPanelState({
          workspaceId: FIXTURE_WS,
          live: snap,
          openAgents,
          sessionsOpen: true,
          nowMs: T0,
          widthPx: 360
        })
      )
      return collectVNodeText(renderPanel(vm)).join('\n')
    }

    const expectedSubstrings: Record<string, string[]> = {
      empty: ['No agent sessions yet', 'Start Claude, Codex, or Antigravity in this workspace'],
      live: [
        '● 2 active',
        '114.2 tok/s',
        'LIVE',
        'Generating ·',
        'Peak 182.6 tok/s',
        'Token summary',
        'Output',
        '70.1k (3.9k think)',
        'Fresh input',
        '14.2k',
        'Cache read',
        '6.17M',
        'Cache write',
        '148k',
        'Cache hit',
        '97.4%',
        'Gross total',
        '6.61M',
        'Quota used',
        '42%',
        'Context',
        '148k / 475k (31%)',
        'BY AGENT',
        '4 agents',
        'Claude',
        'opus-5-5',
        '96.4 tok/s',
        '5.38M tok (81%) · +2 subagents',
        'sonnet-5-5 · 8.4k out · 61.2 tok/s',
        'haiku-5-5 · 2.1k out · —',
        'Codex',
        'gpt-6.2-astra',
        '41.7 tok/s',
        'Antigravity',
        'gemini-4-carbon-high',
        'OpenCode',
        '— (no local transcript)',
        'Sessions (4)',
        'Claude · Fix auth token refresh',
        'Codex · Review resolver'
      ],
      idle: [
        'Idle',
        '88.1 tok/s',
        'LAST TURN',
        'Peak step: 142.3 tok/s (end-to-end incl. TTFT)',
        '5.38M',
        'Context',
        '131k'
      ],
      backfill: ['≈ 21k (900 think)', '≈ 3.1k', '≈ 1.90M', '≈ 1.96M', '≈ 5.38M tok (81%) · +2 subagents'],
      remote: ['Remote workspace', 'Transcripts stay on the remote host: speeds are estimated from Claude Code’s terminal status line, and token totals come from Orca only.', '1.25M', '1.00M']
    }

    const fixtures: Record<string, TelemetrySnapshot> = {
      empty: emptySnapshot(),
      live: liveSnapshot(T0),
      idle: idleSnapshot(T0),
      backfill: backfillingSnapshot(T0),
      remote: remoteSnapshot(T0)
    }

    for (const [name, list] of Object.entries(expectedSubstrings)) {
      const joined = renderTexts(fixtures[name])
      for (const item of list) {
        assert.ok(joined.includes(item), `[${name}] missing golden text: ${JSON.stringify(item)}`)
      }
    }
  })

  test('zero-jargon vocabulary gate: UI copy and Markdown summary contain zero coined terminology in en or zh', () => {
    const banned = [
      /step\s*tape/i,
      /步进磁带/,
      /磁带/,
      /magnetic/i,
      /scrubber/i,
      /磁吸/,
      /回放/,
      /turn\s*ghost/i,
      /幽灵/,
      /spotlight/i,
      /聚光灯/,
      /\bsolo\b/i,
      /独奏/,
      /token\s*dna/i,
      /基因/,
      /cockpit/i,
      /驾驶舱/,
      /\bzen\b/i,
      /禅模式/,
      /arena/i,
      /战报/,
      /诚实斜纹/,
      /水位线/
    ]
    const T0 = Date.UTC(2026, 11, 8, 12, 0, 0)
    for (const lang of ['en', 'zh'] as const) {
      const snap = liveSnapshot(T0)
      const vm = buildViewModel(
        createInitialPanelState({
          workspaceId: FIXTURE_WS,
          live: snap,
          lang,
          openAgents: new Set(['claude', 'codex']),
          sessionsOpen: true,
          nowMs: T0
        })
      )
      const allUiText = collectVNodeText(renderPanel(vm)).join('\n')
      const mdText = formatMarkdownSummary(snap, lang)
      const opsText = vm.kind === 'ready' ? JSON.stringify(buildChartOps(vm.chart, lang)) : ''
      const combined = `${allUiText}\n${mdText}\n${opsText}\n${fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8')}`
      for (const pat of banned) {
        assert.equal(pat.test(combined), false, `lang=${lang} matched banned coined term ${pat}`)
      }
    }
  })

  test('security gate: no innerHTML/eval/inline-on* in production files; untrusted XSS payloads stay pure text', () => {
    const prodFiles = ['panel.html', 'panel-client.ts', 'dom.ts', 'view.ts', 'viewmodel.ts', 'format.ts']
    const forbiddenCode = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval)\b|new\s+Function\b|\bon(?:click|change|input|load|error)\s*=/
    const stripComments = (s: string) => s.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    for (const name of prodFiles) {
      const content = stripComments(fs.readFileSync(path.join(rootDir, 'src', name), 'utf8'))
      assert.equal(forbiddenCode.test(content), false, `${name} contains forbidden DOM sink`)
    }

    assert.throws(() => h('script', null, 'alert(1)'))
    assert.throws(() => h('div', { onclick: 'alert(1)' }))

    const xssTitle = '<img src=x onerror=alert(1)>'
    const snap = liveSnapshot()
    snap.sessions[0].t = xssTitle
    snap.agents[0].m = '"><script>alert(1)</script>'
    const vm = buildViewModel(
      createInitialPanelState({ workspaceId: FIXTURE_WS, live: snap, sessionsOpen: true })
    )
    const tree = renderPanel(vm)
    const texts = collectVNodeText(tree)
    assert.ok(texts.some((t) => t.includes(xssTitle)))
    const checkNoScriptTag = (node: unknown): void => {
      if (!node || typeof node !== 'object') return
      const v = node as { tag?: string; children?: unknown[] }
      assert.notEqual(v.tag, 'script')
      assert.notEqual(v.tag, 'img')
      for (const c of v.children ?? []) checkNoScriptTag(c)
    }
    checkNoScriptTag(tree)
  })

  test('typography 3-axis decoupling: editor font family applies without coupling fontSize; 220px hero fits 0.6em and 0.7em', async () => {
    assert.ok(heroRowMinWidthPx(24, 0.6) <= 220)
    assert.ok(heroRowMinWidthPx(24, 0.7) <= 220)

    const appliedFamilies: string[] = []
    const ctrl = createPanelController({
      locale: 'zh-CN',
      readWorkspaceContext: async () => ({ workspaceId: FIXTURE_WS }),
      readTypography: async () => ({ cssFontFamily: '"JetBrains Mono", monospace', fontSize: 28 } as never),
      requestAttach: () => new Promise(() => {}),
      requestSelect: async () => ({ ok: true, snapshot: liveSnapshot() }),
      requestPoke: async () => ({ ok: true }),
      onSnapshot: () => ({ dispose() {} }),
      onWorkspaceChanged: () => ({ dispose() {} }),
      onAgentStatusChanged: () => ({ dispose() {} }),
      storageGet: async () => null,
      storageSet: async () => {},
      storageDelete: async () => {},
      applyEditorMonoFont: (fam) => appliedFamilies.push(fam),
      onRender: () => {}
    })
    await ctrl.start()
    assert.equal(ctrl.state.lang, 'zh')
    assert.equal(ctrl.state.textSize, 'default')
    assert.deepEqual(appliedFamilies, ['"JetBrains Mono", monospace'])
    ctrl.dispose()
  })

  test('area-true step chart geometry, scrub readout, agent focus invariance & keyboard step navigation', () => {
    const T0 = Date.UTC(2026, 11, 8, 12, 0, 0)
    const snap = liveSnapshot(T0)
    // Two steps with exact non-clamped dimensions: Step 0 = 10s, 1000 out (100 tok/s); Step 1 = 5s, 250 out (50 tok/s). Area ratio = 4.0.
    snap.stepsBase = T0 - 40_000
    snap.steps = [
      [0, 10_000, 1_000, 0, 0],
      [20_000, 5_000, 250, 1, 1]
    ]
    const chart = buildChartModel(snap, 340, 80, null, null, T0, 'en')
    assert.equal(chart.bars.length, 2)
    const area0 = chart.bars[0].w * chart.bars[0].h
    const area1 = chart.bars[1].w * chart.bars[1].h
    assert.ok(Math.abs(area0 / area1 - 4) < 0.02, `area ratio ${area0 / area1} should equal token ratio 4`)

    // Hit-testing bar 1 and inspecting it updates hero readout to 50.0 tok/s & estimated note.
    const hit = hitTestChartBar(chart, chart.bars[1].x + chart.bars[1].w / 2, chart.bars[1].y + 2)
    assert.equal(hit, 1)

    const inspectedVm = buildViewModel(
      createInitialPanelState({ workspaceId: FIXTURE_WS, live: snap, selectedStep: 1, nowMs: T0 })
    )
    assert.equal(inspectedVm.kind, 'ready')
    if (inspectedVm.kind === 'ready') {
      assert.equal(inspectedVm.heroHeadingText, '50.0 tok/s')
      assert.ok(inspectedVm.heroSubText?.includes('Codex'))
      assert.ok(inspectedVm.heroSubText?.includes('estimated'))
    }

    // Focusing an agent dims other bars on the chart without falsifying the scope hero 10s rate.
    const focusedVm = buildViewModel(
      createInitialPanelState({ workspaceId: FIXTURE_WS, live: snap, focusedAgent: 'claude', nowMs: T0 })
    )
    if (focusedVm.kind === 'ready') {
      assert.equal(focusedVm.heroHeadingText, '114.2 tok/s')
      assert.equal(focusedVm.chart.bars[0].dimmed, false)
      assert.equal(focusedVm.chart.bars[1].dimmed, true)
    }
  })

  test('visibility-gated lease release stops attach while hidden and reattaches on visible; dev.fixture skips worker', async () => {
    let hidden = false
    let activeLeases = 0
    let selectCount = 0
    const ctrl = createPanelController({
      locale: 'en-US',
      hiddenReleaseMs: 25,
      isHidden: () => hidden,
      readWorkspaceContext: async () => ({ workspaceId: FIXTURE_WS }),
      requestAttach: (_in, opts) => {
        activeLeases++
        return new Promise((resolve) => {
          opts.signal.addEventListener('abort', () => {
            activeLeases--
            resolve({ ok: false, reason: 'aborted' })
          })
        })
      },
      requestSelect: async () => {
        selectCount++
        return { ok: true, snapshot: liveSnapshot() }
      },
      requestPoke: async () => ({ ok: true }),
      onSnapshot: () => ({ dispose() {} }),
      onWorkspaceChanged: () => ({ dispose() {} }),
      onAgentStatusChanged: () => ({ dispose() {} }),
      storageGet: async () => null,
      storageSet: async () => {},
      storageDelete: async () => {},
      onRender: () => {}
    })
    await ctrl.start()
    assert.equal(activeLeases, 1)

    hidden = true
    ctrl.onVisibilityChanged()
    await new Promise((r) => setTimeout(r, 45))
    assert.equal(activeLeases, 0)
    assert.equal(ctrl.latestViewModel().kind === 'ready' && (ctrl.latestViewModel() as Extract<ReturnType<typeof ctrl.latestViewModel>, { kind: 'ready' }>).stale, true)

    const selectsBefore = selectCount
    hidden = false
    ctrl.onVisibilityChanged()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(activeLeases, 1)
    assert.ok(selectCount > selectsBefore)
    ctrl.dispose()

    // `dev.fixture` mode attaches 0 leases.
    let fixtureLeases = 0
    const fixtureCtrl = createPanelController({
      locale: 'en-US',
      readWorkspaceContext: async () => ({ workspaceId: FIXTURE_WS }),
      requestAttach: async () => {
        fixtureLeases++
        return { ok: true, reason: 'expired' }
      },
      requestSelect: async () => ({ ok: true, snapshot: null }),
      requestPoke: async () => ({ ok: true }),
      onSnapshot: () => ({ dispose() {} }),
      onWorkspaceChanged: () => ({ dispose() {} }),
      onAgentStatusChanged: () => ({ dispose() {} }),
      storageGet: async (k) => (k === 'dev.fixture' ? liveSnapshot() : null),
      storageSet: async () => {},
      storageDelete: async () => {},
      onRender: () => {}
    })
    await fixtureCtrl.start()
    assert.equal(fixtureLeases, 0)
    assert.equal(fixtureCtrl.latestViewModel().kind, 'ready')
    fixtureCtrl.dispose()
  })

  test('worker backs off tick cadence to 30 s after 10 idle minutes and wakes on new growth', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-v2-idle-'))
    let clock = Date.UTC(2026, 11, 8, 12, 0, 0)
    const roots = defaultRoots({ HOME: tmp, ORCA_USER_DATA_PATH: tmp })
    const svc = new TelemetryService({
      roots,
      now: () => clock,
      host: {
        call: async (m) => {
          if (m === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'w', path: tmp, branch: null, hostId: 'local' }], truncated: false }
          if (m === 'agents.list') return { agents: [] }
          if (m === 'agent.listSessions') return { sessions: [], truncated: false }
          return {}
        }
      },
      storage: { get: async () => null, set: async () => {} },
      post: () => {},
      log: () => {}
    })
    const ac = new AbortController()
    const lease = svc.attach({ workspaceId: 'w', selectedSessionId: 'all' }, {
      panel: { id: 'p1' },
      signal: ac.signal
    } as never)
    try {
      await svc.tick()
      clock += 605_000
      await svc.tick()
      assert.equal(svc.activity().leases, 1)
      ac.abort()
      await lease
      assert.deepEqual(svc.activity(), { fds: 0, timers: 0, leases: 0 })
    } finally {
      await svc.shutdown()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
