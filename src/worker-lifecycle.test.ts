import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as worker from './worker.ts'
import type { PanelRequestContext } from 'orca/worker'
import { opaqueWorkspaceId, TelemetryService } from './worker.ts'
import { FOCUSED_WORKSPACE, type TelemetrySnapshot } from './protocol.ts'
import { pathFromWorkspaceId } from './engine.ts'
import { defaultRoots, fileDegraded, fileTotals, FileStore, type Roots } from './resolver.ts'
import { claudeAdapter } from './adapters/claude.ts'
import { codexAdapter } from './adapters/codex.ts'
import { antigravityAdapter } from './adapters/antigravity.ts'
import type { Adapter } from './adapters/types.ts'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const clock = Date.UTC(2026, 11, 8, 12)
const stamp = new Date(clock - 1000).toISOString()
const json = (obj: unknown) => JSON.stringify(obj) + '\n'
const claude = (id: string, o: number) => ({ type: 'assistant', timestamp: stamp, message: { id, usage: { input_tokens: 7, output_tokens: o } } })
const planner = (step_index: number, output_tokens: number) => ({ step_index, type: 'PLANNER_RESPONSE', created_at: stamp, input_tokens: 7, output_tokens })
const count = (n: number, last: number) => ({ type: 'event_msg', timestamp: stamp, payload: { type: 'token_count', info: {
  total_token_usage: { input_tokens: n, cached_input_tokens: 0, output_tokens: n, total_tokens: 2 * n },
  last_token_usage: { input_tokens: last, output_tokens: last, total_tokens: 2 * last }
} } })
function fill(bytes: number) {
  const template = '{"tool":""}\n'
  assert.ok(bytes >= template.length)
  return json({ tool: 'x'.repeat(bytes - template.length) })
}
async function scratch(fn: (roots: Roots) => void | Promise<void>) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-lifecycle-'))
  const roots = defaultRoots({ HOME: tmp, ORCA_USER_DATA_PATH: path.join(tmp, 'orca') })
  fs.mkdirSync(roots.orcaData)
  try { await fn(roots) } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}
function context(signal: AbortSignal, id = 'panel'): PanelRequestContext {
  return { signal, panel: { id, surface: 'panel', contributionId: 'token-monitor' } }
}
const storage = () => ({ get: async () => null, set: async () => {} })

describe('Worker lifecycle, policies and backfill', () => {
  test('FD pool caps 29 real streams at 16, evicts oldest growth, reopens correctly', () => scratch(roots => {
    const store = new FileStore({ roots })
    try {
      const files = Array.from({ length: 29 }, (_, i) => {
        const p = path.join(roots.orcaData, i + '.jsonl')
        fs.writeFileSync(p, json(claude('m' + i, i)))
        return store.track(p, 'claude', 's' + i, null)
      })
      for (const [i, f] of files.entries()) {
        store.poll(f, clock + i)
        assert.equal(store.pool.size, Math.min(i + 1, 16))
      }
      const opens = store.pool.opens
      store.poll(files[28], clock + 50)
      assert.equal(store.pool.opens, opens)
      fs.appendFileSync(files[0].path, json(claude('again', 7)))
      store.poll(files[0], clock + 60)
      assert.equal(store.pool.opens, opens + 1)
      assert.equal(fileTotals(files[0]).out, 7)
    } finally { store.pause() }
    assert.equal(store.pool.size, 0)
  }))
  test('aborting last live attach closes actual FD, drops timers synchronously and persists offset', () => scratch(async roots => {
    const writes: unknown[] = []
    const svc = new TelemetryService({ roots, host: { call: async () => ({}) }, storage: { get: async () => null, set: async (_, v) => { writes.push(v) } }, post() {}, log() {} })
    const abort = new AbortController()
    const pending = svc.attach({ workspaceId: null, selectedSessionId: 'all' }, context(abort.signal))
    try {
      const p = path.join(roots.orcaData, 'active.jsonl')
      fs.writeFileSync(p, json(claude('active', 30)))
      svc.engine.store.poll(svc.engine.store.track(p, 'claude', 'active', null), clock)
      const fd = svc.engine.store.pool.acquire(p, clock)
      assert.ok(fd !== null)
      assert.ok(fs.fstatSync(fd).isFile())
      assert.ok(svc.activity().timers > 0)
      abort.abort()
      assert.deepEqual(svc.activity(), { timers: 0, fds: 0, leases: 0 })
      assert.throws(() => fs.fstatSync(fd), /EBADF/)
      assert.deepEqual(await pending, { ok: false, reason: 'aborted' })
      assert.ok(JSON.stringify(writes).includes('"offset":' + fs.statSync(p).size))
    } finally { abort.abort(); await svc.shutdown() }
  }))
  test('abort during initial checkpoint read preserves existing persisted history', () => scratch(async roots => {
    const initial = [{ path: path.join(roots.orcaData, 'existing.jsonl'), ino: 7, headHash: '1:64', offset: 128, buckets: [1, 0, 0, 3, 0], t: clock }]
    let saved: unknown = initial
    let finishRead!: (v: unknown) => void
    const svc = new TelemetryService({ roots, host: { call: async () => ({}) }, post() {}, log() {},
      storage: { get: () => new Promise(r => { finishRead = r }), set: async (_, v) => { saved = v } } })
    const ac = new AbortController()
    const lease = svc.attach({ workspaceId: null, selectedSessionId: 'all' }, context(ac.signal))
    try {
      ac.abort()
      await lease
      finishRead(initial)
      await Promise.resolve()
      assert.deepEqual(saved, initial)
    } finally { finishRead(initial); await svc.shutdown() }
  }))
  test('successful shutdown releases its real deadline timer before returning', () => scratch(async roots => {
    const timers = () => process.getActiveResourcesInfo().filter(k => k === 'Timeout').length
    const before = timers()
    const svc = new TelemetryService({ roots, host: { call: async () => ({}) }, post() {}, log() {}, storage: storage() })
    await svc.shutdown()
    assert.equal(timers() - before, 0)
  }))
  test('unknown usage schema raises a visible degradation indicator', () => scratch(roots => {
    const store = new FileStore({ roots })
    try {
      const p = path.join(roots.orcaData, 'unknown.jsonl')
      fs.writeFileSync(p, json({ type: 'event_msg', payload: { type: 'token_count', info: { changed_schema: true } } }))
      const f = store.track(p, 'codex', 's', null)
      store.poll(f, clock)
      assert.equal(f.tail.unrecognized, 1)
      assert.equal(fileDegraded(f), true)
    } finally { store.pause() }
  }))
  test('a resumed idle file preserves its last turn and historical peak after worker reap', () => scratch(async roots => {
    const service = () => new TelemetryService({ roots, now: () => clock + 60_000, host: { call: async () => ({}) },
      post() {}, log() {}, storage: storage() })
    const first = service(), resumed = service()
    try {
      const p = path.join(roots.orcaData, 'quiet.jsonl')
      fs.writeFileSync(p, json({ type: 'api-request', timestamp: new Date(clock - 4000).toISOString() }) + json(claude('m', 300)))
      const read = (svc: TelemetryService) => {
        svc.engine.workspace('w').files.add(p)
        svc.engine.store.poll(svc.engine.store.track(p, 'claude', 's', null), clock + 60_000)
        const { mode, tps, peak, live, g } = svc.engine.snapshot('w', 'all', 1)
        return { mode, tps, peak, live, g }
      }
      const expected = read(first)
      assert.deepEqual(expected, { mode: 'LAST_TURN', tps: 100, peak: 100, live: 0, g: 307 })
      for (const cp of first.engine.store.checkpointList()) resumed.engine.store.checkpoints.set(cp.path, structuredClone(cp))
      assert.deepEqual(read(resumed), expected)
    } finally { await first.shutdown(); await resumed.shutdown() }
  }))
  const boundaries: [Adapter, unknown[], unknown[], number][] = [
    [claudeAdapter, [claude('old', 30), claude('cross', 20)], [claude('cross', 25), claude('live', 9)], 64],
    [codexAdapter, [count(30, 30), count(50, 20)], [count(50, 20), count(59, 9)], 59],
    [antigravityAdapter, [planner(0, 30), planner(1, 20)], [planner(1, 20), planner(2, 9)], 59]
  ]
  for (const [adapter, history, tail, expected] of boundaries) {
    test(adapter.agent + ' 256 KiB EOF attach and multiple 8 MiB slices match independent full scan', () => scratch(roots => {
      const old = history.map(json).join('')
      const recent = tail.map(json).join('')
      const prefix = fill(32 * 1024).repeat(300) + old
      const suffix = recent + fill(256 * 1024 - Buffer.byteLength(recent))
      const p = path.join(roots.orcaData, adapter.agent + '.jsonl')
      fs.writeFileSync(p, prefix + suffix)
      const full = adapter.createParser({ ownerId: 77, phase: 'tail', sink: { push() {} } })
      for (const line of fs.readFileSync(p, 'utf8').trimEnd().split('\n')) {
        const i = adapter.needles.findIndex(n => line.includes(n))
        if (i < 0) continue
        const b = Buffer.from(line)
        full.onLine(b, 0, b.length, i)
      }
      assert.equal(full.totals().out, expected)
      const store = new FileStore({ roots })
      try {
        const f = store.track(p, adapter.agent, 'session', null)
        store.poll(f, clock)
        assert.equal(f.bf?.target, Buffer.byteLength(prefix))
        assert.ok(f.tail.totals().out > 0)
        assert.ok(store.stats.bytesRead < 512 * 1024)
        assert.equal(store.backfillStep(clock), true)
        assert.ok(f.bf && f.bf.cursor.committed > 0 && f.bf.cursor.committed < f.bf.target)
        while (store.backfilling) store.backfillStep(clock)
        assert.deepEqual(fileTotals(f), full.totals())
        assert.equal(f.bf, null)
      } finally { store.pause() }
    }))
  }
  test('large cold attach inside an unterminated usage line keeps it pending until newline', () => scratch(roots => {
    const s = new FileStore({ roots })
    try {
      const p = path.join(roots.orcaData, 'writing.jsonl')
      const old = json(claude('old', 1))
      const line = JSON.stringify({ ...claude('inflight', 77), pad: 'x'.repeat(600 * 1024) })
      fs.writeFileSync(p, old + line)
      const f = s.track(p, 'claude', 's', null)
      s.poll(f, clock)
      while (s.backfilling) s.backfillStep(clock)
      const offset = s.checkpointList()[0]?.offset
      fs.appendFileSync(p, '\n')
      s.poll(f, clock + 1)
      assert.deepEqual([offset, fileTotals(f).out], [Buffer.byteLength(old), 78])
    } finally { s.pause() }
  }))

  async function postSeries(roots: Roots, fn: (change: (n: number, dt?: number) => Promise<void>, posts: { at: number; s: TelemetrySnapshot }[]) => Promise<void>) {
    let now = clock
    const output: { at: number; s: TelemetrySnapshot }[] = []
    const svc = new TelemetryService({ roots, now: () => now, host: { async call(method) {
      if (method === 'workspace.list') return { workspaces: [{ id: 'w', hostId: 'ssh:qa', path: '/qa' }] }
      if (method === 'agent.listSessions') return { sessions: [{ agent: 'cursor', sessionId: 'sid', totalTokens: 1 }] }
      return { agents: [] }
    } }, storage: storage(), post(s) { output.push({ at: now, s }) }, log() {} })
    const ac = new AbortController()
    const lease = svc.attach({ workspaceId: 'w', selectedSessionId: 'all' }, context(ac.signal))
    try {
      await svc.tick()
      assert.equal(output.length, 1)
      await fn(async (n, dt = 0) => {
        now += dt
        svc.engine.workspace('w').sessions[0].totalTokens = n
        await svc.tick()
      }, output)
    } finally { ac.abort(); await lease; await svc.shutdown() }
  }
  test('strict rolling 10 s budget caps burst plus refill at twenty across worker posts', () => scratch(roots => postSeries(roots, async (change, posts) => {
    for (let n = 2; n <= 20; n++) await change(n)
    for (let n = 21; n <= 39; n++) await change(n, 500)
    const counts = posts.map(p => posts.filter(other => other.at <= p.at && other.at > p.at - 10_000).length)
    assert.ok(posts.every(p => Buffer.byteLength(JSON.stringify(p.s)) <= 4096))
    assert.ok(Math.max(...counts) <= 20, 'rolling ten-second maximum = ' + Math.max(...counts))
  })))
  test('coalescing publishes latest of multiple updates when capacity returns', () => scratch(roots => postSeries(roots, async (change, posts) => {
    for (let n = 2; n <= 25; n++) await change(n)
    assert.equal(posts.length, 20)
    await change(26, 10_001)
    assert.deepEqual(posts.slice(19).map(p => p.s.g), [20, 26])
  })))
  test('a pending update reverting to last published value cannot post superseded data', () => scratch(roots => postSeries(roots, async (change, posts) => {
    for (let n = 2; n <= 21; n++) await change(n)
    await change(20)
    await change(20, 10_001)
    assert.equal(posts.at(-1)?.s.g, 20)
  })))
  test('payload hard limit includes Unicode model text and escaped JSON bytes', () => scratch(async roots => {
    const svc = new TelemetryService({ roots, host: { call: async () => ({}) }, storage: storage(), post() {}, log() {} })
    try {
      const p = path.join(roots.orcaData, 'model.jsonl')
      const m = claude('m', 99)
      fs.writeFileSync(p, json({ ...m, message: { ...m.message, model: '模'.repeat(1500) } }))
      const ws = svc.engine.workspace('w')
      ws.files.add(p)
      svc.engine.store.poll(svc.engine.store.track(p, 'claude', 's', null), clock)
      const s = svc.engine.snapshot('w', 'all', 1)
      const size = Buffer.byteLength(JSON.stringify(s))
      assert.ok(size <= 4096, size + ' UTF-8 bytes')
    } finally { await svc.shutdown() }
  }))
  test('mounted worker tolerates bad JSON and missing brains; actual posts, storage and logs omit canary text', () => scratch(async roots => {
    const canary = 'QA_PRIVATE_' + 'PROMPT_TOOL_AND_ASSISTANT'
    const oldData = process.env.ORCA_USER_DATA_PATH
    process.env.ORCA_USER_DATA_PATH = roots.orcaData
    const makePath = (id: string) => path.join(roots.agySessions, 'app', 'brain', id, '.system_generated', 'logs')
    fs.mkdirSync(makePath('agy'), { recursive: true })
    fs.mkdirSync(makePath('gone'), { recursive: true })
    fs.writeFileSync(path.join(makePath('agy'), 'transcript.jsonl'),
      json({ ...planner(0, 50), content: canary }) + json({ step_index: 1, type: 'TOOL', created_at: stamp, output: canary }) +
      json({ step_index: 2, type: 'USER', text: canary }) + '{"step_index":3,"type":"PLANNER_RESPONSE","bad":' + canary + '\n')
    const host = mockHost({ results: {
      'workspace.list': { workspaces: [{ id: 'qa', kind: 'folder', name: 'qa', path: roots.home, branch: null, hostId: 'local' }], truncated: false },
      'agents.list': { agents: ['agy', 'gone'].map(sessionId => ({ agent: 'antigravity', state: 'working', sessionId, title: null, terminalId: null, stateStartedAt: clock })) },
      'agent.listSessions': () => { throw Error('history unavailable') }
    } })
    let w: Awaited<ReturnType<typeof mountWorker>> | undefined
    let pending: Promise<unknown> | undefined
    try {
      w = await mountWorker(worker, { host })
      pending = w.request('telemetry.attach', { workspaceId: 'qa', selectedSessionId: 'all' })
      const deadline = performance.now() + 2000
      while (!w.posts.length && performance.now() < deadline) await new Promise(r => setTimeout(r, 10))
      assert.ok(w.posts.length > 0)
      const s = w.posts[0].payload as TelemetrySnapshot
      assert.deepEqual([s.b[3], s.degraded], [50, true], JSON.stringify({ snapshot: s, calls: host.calls, refusals: w.refusals, logs: w.logs }))
      assert.ok(host.callsOf('agent.listSessions').length > 0)
      await w.deactivate()
      await pending
      const cp = host.data().storage['checkpoints.v1']
      assert.ok(Array.isArray(cp) && cp.length > 0)
      assert.equal(JSON.stringify({ posts: w.posts, cp, logs: w.logs }).includes(canary), false)
      assert.deepEqual(w.refusals, [])
      w = undefined
    } finally {
      if (w) await w.deactivate()
      if (pending) await pending
      if (oldData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = oldData
    }
  }))
  test('manifest exact capabilities, no cold-start events/status items; no forbidden modules in src', async () => {
    const m = JSON.parse(fs.readFileSync(path.join(root, 'orca-plugin.json'), 'utf8'))
    assert.equal(m.contributes.events, undefined)
    assert.equal(m.contributes.statusBarItems, undefined)
    assert.deepEqual(m.capabilities.map((x: { kind: string }) => x.kind).sort(), ['agent:read', 'history:read', 'settings:own', 'storage:own', 'terminal:read', 'workspace:read'])
    const forbidden = new Set(['net', 'http', 'https', 'tls', 'dgram', 'child_process', 'worker_threads'])
    const tsMod = await import('typescript').catch(() => null)
    const specPattern = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|process\.getBuiltinModule\s*\(\s*)['"]([^'"]+)['"]/g
    function stripComments(src: string): string {
      return src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    }
    function audit(dir: string) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) { audit(p); continue }
        if (!/\.tsx?$/.test(p)) continue
        const src = fs.readFileSync(p, 'utf8')
        // Only the peer link may start a process (ssh, opt-in through the sshPeers setting).
        const ok = (m: string) => !forbidden.has(m) || (e.name === 'peers.ts' && m === 'child_process')
        if (tsMod) {
          const ts = tsMod
          const file = ts.createSourceFile(p, src, ts.ScriptTarget.Latest, true, p.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
          const visit = (n: import('typescript').Node) => {
            let mod: import('typescript').Node | undefined
            if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) mod = n.moduleSpecifier
            if (ts.isExternalModuleReference(n)) mod = n.expression
            if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || /^(require|process\.getBuiltinModule)$/.test(n.expression.getText(file)))) mod = n.arguments[0]
            if (mod && ts.isStringLiteralLike(mod)) assert.ok(ok(mod.text.replace(/^node:/, '')), e.name + ': disallowed ' + mod.text)
            ts.forEachChild(n, visit)
          }
          visit(file)
        } else {
          const clean = stripComments(src)
          for (const match of clean.matchAll(specPattern)) {
            assert.ok(ok(match[1].replace(/^node:/, '')), e.name + ': disallowed ' + match[1])
          }
        }
      }
    }
    audit(path.join(root, 'src'))
  })
  test('redacted folder workspace resolves via worker workspace.readContext without leaking paths and switches folders', () => scratch(async roots => {
    const folderPath = path.join(roots.orcaData, '示例文件夹')
    fs.mkdirSync(folderPath, { recursive: true })
    const wsA = `repo-folder::${folderPath}`
    const wsB = `repo-folder::${folderPath}::workspace:489b1d75-2cf4-48a6-bc7a-53e5bfcbe9d1`
    assert.equal(pathFromWorkspaceId(wsA), folderPath)
    assert.equal(pathFromWorkspaceId(wsB), folderPath)

    let focused = wsA
    const posts: TelemetrySnapshot[] = []
    const svc = new TelemetryService({
      roots,
      host: {
        call: async (method, params) => {
          if (method === 'workspace.readContext') return { workspaceId: focused, branch: '', displayName: focused === wsA ? '示例文件夹' : 'sub-workspace', terminals: [] }
          if (method === 'workspace.list') {
            return {
              workspaces: [
                { id: wsA, kind: 'folder', name: '示例文件夹', path: folderPath, branch: null, hostId: 'local' },
                { id: wsB, kind: 'folder', name: 'sub-workspace', path: folderPath, branch: null, hostId: 'local' }
              ],
              truncated: false
            }
          }
          if (method === 'agents.list') return { agents: [] }
          if (method === 'agent.listSessions') {
            const p = params as { workspaceId?: string } | undefined
            if (p?.workspaceId === wsA) return { sessions: [{ sessionId: 'sess-a', agent: 'opencode', title: 'Folder A', updatedAt: clock, totalTokens: 1200, running: false }], truncated: false }
            if (p?.workspaceId === wsB) return { sessions: [{ sessionId: 'sess-b', agent: 'opencode', title: 'Folder B', updatedAt: clock, totalTokens: 3400, running: false }], truncated: false }
            return { sessions: [], truncated: false }
          }
          return {}
        }
      },
      storage: storage(),
      post: (s) => posts.push(s),
      log: () => {},
      now: () => clock
    })
    const ac = new AbortController()
    const lease = svc.attach({ workspaceId: FOCUSED_WORKSPACE, selectedSessionId: 'all' }, context(ac.signal))
    try {
      await svc.tick()
      assert.ok(posts.length >= 1)
      const first = posts.at(-1)!
      assert.equal(first.ws, opaqueWorkspaceId(wsA))
      assert.equal(first.g, 1200)
      assert.equal(JSON.stringify(first).includes(folderPath), false, 'raw filesystem path must never cross to panel')

      // Selecting a session via the opaque id works synchronously.
      const filtered = svc.select({ workspaceId: first.ws, selectedSessionId: 'sess-a' }, context(ac.signal))
      assert.equal(filtered.ok, true)
      assert.equal(filtered.snapshot?.ws, opaqueWorkspaceId(wsA))
      assert.equal(filtered.snapshot?.sel, 'sess-a')
      assert.equal(filtered.snapshot?.g, 1200)

      // Switching to another folder workspace re-resolves via worker workspace.readContext and resets selection.
      focused = wsB
      svc.poke({ kind: 'workspace', workspaceId: FOCUSED_WORKSPACE })
      await svc.tick()
      const second = posts.at(-1)!
      assert.equal(second.ws, opaqueWorkspaceId(wsB))
      assert.equal(second.sel, 'all')
      assert.equal(second.g, 3400)
    } finally {
      ac.abort()
      await lease
      await svc.shutdown()
    }
  }))
})

