#!/usr/bin/env node
// Run from any directory: node scripts/bench.mjs [--real /absolute/claude-session.jsonl]
// ORCA_APP_PATH selects a different local Orca bundle. Only numeric metrics and file hashes leave the reader.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import assert from 'node:assert/strict'

const here = fileURLToPath(import.meta.url)
const root = path.dirname(path.dirname(here))
const app = process.env.ORCA_APP_PATH || '/Applications/Orca.app'
const cli = path.join(app, 'Contents/Resources/bin/orca')
const helper = path.join(app, 'Contents/Frameworks/Orca Helper (Plugin).app/Contents/MacOS/Orca Helper (Plugin)')
const MiB = 1024 ** 2
const time = Date.UTC(2026, 11, 8, 12)
const round = n => Number(n.toFixed(4))
const elapsed = t => performance.now() - t
const quantile = (sorted, q) => sorted[Math.ceil(q * sorted.length) - 1]
function summary(series) {
  assert.ok(series.length)
  const s = [...series].sort((a, b) => a - b)
  return { n: s.length, median: round(quantile(s, 0.5)), p95: round(quantile(s, 0.95)), max: round(s.at(-1)) }
}
const bytes = obj => Buffer.byteLength(JSON.stringify(obj))
const tick = () => new Promise(resolve => setImmediate(resolve))

function generate(tmp) {
  const file = path.join(tmp, 'mixed.jsonl')
  const fd = fs.openSync(file, 'wx')
  try {
    // 800 blocks of exactly 125,000 bytes; a request, repeated content block, occasional 90 KB usage line and tool output.
    for (let i = 0; i < 800; i++) {
      const end = time - (799 - i) * 3000
      const row = JSON.stringify({ type: 'assistant', timestamp: new Date(end).toISOString(),
        message: { id: 'm' + i, model: 'claude-test', content: i % 32 === 0 ? 'x'.repeat(90_000) : 'x',
          usage: { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 300 } } }) + '\n'
      const req = JSON.stringify({ type: 'api-request', timestamp: new Date(end - 2500).toISOString() }) + '\n'
      const rows = req + row + (i % 32 ? row : '')
      const fill = 125_000 - Buffer.byteLength(rows) - Buffer.byteLength('{"tool":""}\n')
      fs.writeFileSync(fd, rows + '{"tool":"' + 'a'.repeat(fill) + '"}\n')
    }
  } finally { fs.closeSync(fd) }
  return file
}
function realSample(arg) {
  if (arg) return fs.realpathSync(arg)
  const projects = path.join(os.homedir(), '.claude/projects')
  let largest = null, maxBytes = 0
  for (const dir of fs.readdirSync(projects, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    for (const file of fs.readdirSync(path.join(projects, dir.name), { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
      const name = path.join(projects, dir.name, file.name)
      const st = fs.statSync(name)
      if (st.size > maxBytes && st.size <= 256 * MiB && Date.now() - st.mtimeMs > 300_000) {
        largest = name
        maxBytes = st.size
      }
    }
  }
  assert.ok(largest, 'No stable Claude sample available; pass --real FILE')
  return largest
}
function generateDense(tmp) {
  const file = path.join(tmp, 'dense.jsonl')
  const fd = fs.openSync(file, 'wx')
  try {
    for (let batch = 0; batch < 160; batch++) {
      const rows = Array.from({ length: 800 }, (_, j) => JSON.stringify({ type: 'assistant',
        timestamp: new Date(time - 500).toISOString(), message: { id: 'd' + (batch * 800 + j), model: 'qa',
          usage: { input_tokens: 2, output_tokens: 2 } } }))
      fs.writeFileSync(fd, rows.join('\n') + '\n')
    }
  } finally { fs.closeSync(fd) }
  return file
}
async function fingerprint(file) {
  const { createHash } = await import('node:crypto')
  const h = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) h.update(chunk)
  return h.digest('hex')
}
async function compile(tmp) {
  // Transpile outside the measured child when `typescript` is installed; else run raw .ts via Node's native --experimental-transform-types.
  const tsMod = await import('typescript').catch(() => null)
  const ts = tsMod?.default ?? tsMod
  const into = path.join(tmp, 'compiled')
  fs.mkdirSync(path.join(into, 'adapters'), { recursive: true })
  fs.writeFileSync(path.join(into, 'package.json'), '{"type":"module"}')
  for (const dir of ['', 'adapters']) {
    for (const name of fs.readdirSync(path.join(root, 'src', dir))) {
      if (!name.endsWith('.ts') || name.includes('.test.') || name.includes('.check.') || name === 'fixtures.ts') continue
      const source = fs.readFileSync(path.join(root, 'src', dir, name), 'utf8')
      if (ts) {
        const result = ts.transpileModule(source, { fileName: name, compilerOptions: {
          target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, rewriteRelativeImportExtensions: true
        } })
        fs.writeFileSync(path.join(into, dir, name.replace(/\.ts$/, '.js')), result.outputText)
      } else {
        fs.writeFileSync(path.join(into, dir, name), source)
      }
    }
  }
}
async function child(tmp, mode, file) {
  const { execFileSync } = await import('node:child_process')
  const hasJs = fs.existsSync(path.join(tmp, 'compiled', 'scanner.js'))
  const flags = hasJs ? ['--expose-gc'] : ['--expose-gc', '--experimental-transform-types']
  return JSON.parse(execFileSync(helper, [...flags, here, '--worker', tmp, mode, file],
    { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 120_000 }))
}
function tree(node) {
  if (typeof node === 'string') return [0, 1]
  const out = [1, 1]
  for (const c of node.children ?? []) {
    const [components, all] = tree(c)
    out[0] += components; out[1] += all
  }
  return out
}
async function ui() {
  const { execFileSync } = await import('node:child_process')
  const { result } = JSON.parse(execFileSync(cli, ['plugin', 'validate', root, '--json'], { encoding: 'utf8', maxBuffer: 8 * MiB }))
  assert.equal(result.valid, true)
  assert.deepEqual(result.errors, [])
  const { buildViewModel, createInitialPanelState } = await import('../src/viewmodel.ts')
  const { renderPanel, countVNodes } = await import('../src/view.ts')
  const { emptySnapshot, liveSnapshot, idleSnapshot, backfillingSnapshot, remoteSnapshot, FIXTURE_WS } = await import('../src/fixtures.ts')
  const scenarios = {
    empty: emptySnapshot(),
    live: liveSnapshot(),
    idle: idleSnapshot(),
    backfill: backfillingSnapshot(),
    remote: remoteSnapshot()
  }
  return Object.fromEntries(
    Object.entries(scenarios).map(([name, snap]) => {
      const vm = buildViewModel(createInitialPanelState({ workspaceId: FIXTURE_WS, live: snap }))
      const vnodes = countVNodes(renderPanel(vm))
      assert.ok(vnodes > 0 && vnodes <= 720)
      return [name, { vnodes }]
    })
  )
}
async function measurePanelSwitch() {
  const { createPanelController } = await import('../src/panel-client.ts')
  const { collectVNodeText } = await import('../src/view.ts')
  const { FIXTURE_WS, liveSnapshot } = await import('../src/fixtures.ts')
  let lastTree = null
  const ctrl = createPanelController({
    locale: 'en-US',
    readWorkspaceContext: async () => ({ workspaceId: FIXTURE_WS }),
    requestAttach: (_in, opts) => new Promise(resolve => opts.signal.addEventListener('abort', () => resolve({ ok: false, reason: 'aborted' }))),
    requestSelect: async p => ({ ok: true, snapshot: { ...liveSnapshot(), sel: p.selectedSessionId, tps: p.selectedSessionId === 'all' ? 100 : 50 } }),
    requestPoke: async () => ({ ok: true }),
    onSnapshot: () => ({ dispose() {} }),
    onWorkspaceChanged: () => ({ dispose() {} }),
    onAgentStatusChanged: () => ({ dispose() {} }),
    storageGet: async () => null,
    storageSet: async () => {},
    storageDelete: async () => {},
    onRender: (_vm, tree) => { lastTree = tree }
  })
  await ctrl.start()
  try {
    const samples = []
    for (let i = 0; i < 45; i++) {
      const chosen = i % 2 ? 'all' : 's-codex-1'
      const t = performance.now()
      ctrl.selectSession(chosen)
      await Promise.resolve()
      await Promise.resolve()
      const ms = elapsed(t)
      assert.ok(collectVNodeText(lastTree).includes(chosen === 'all' ? '100.0 tok/s' : '50.0 tok/s'))
      if (i >= 5) samples.push(ms)
    }
    return summary(samples)
  } finally { ctrl.dispose() }
}
async function runParent() {
  const { execFileSync } = await import('node:child_process')
  const { values } = parseArgs({ options: { real: { type: 'string' } } })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-bench-'))
  try {
    await compile(tmp)
    const synthetic = generate(tmp)
    const real = realSample(values.real)
    const report = { platform: [os.platform(), os.release(), os.arch(), os.cpus()[0].model], orca: execFileSync(cli, ['--version'], { encoding: 'utf8' }).trim(), datasets: {} }
    for (const [label, file] of [['synthetic', synthetic], ['real', real], ['dense', generateDense(tmp)]]) {
      const before = fs.statSync(file)
      const hash = await fingerprint(file)
      const results = { bytes: before.size, sha256: hash, scanner: await child(tmp, 'scanner', file), pipeline: await child(tmp, 'pipeline', file) }
      const after = fs.statSync(file)
      assert.deepEqual([after.ino, after.mtimeMs, after.size], [before.ino, before.mtimeMs, before.size], 'sample changed during measurement')
      if (label === 'synthetic') {
        assert.equal(results.bytes, 100_000_000)
        assert.deepEqual(results.pipeline.buckets, [4000, 1600, 0, 240000, 0])
        assert.ok(results.pipeline.initialLive > 0)
      }
      if (label === 'dense') assert.deepEqual(results.pipeline.buckets, [256000, 0, 0, 256000, 0])
      report.datasets[label] = results
    }
    report.populatedWorkspace = await child(tmp, 'workspace', synthetic)
    report.panel = await ui()
    const register = path.join(app, 'Contents/Resources/app.asar.unpacked/resources/plugins/declarative/orca-test-register.mjs')
    report.panelSelectToSettledMs = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(register).href, here, '--panel'], {
      env: { ...process.env, ORCA_PLUGIN_TEST_ROOT: root }, encoding: 'utf8', timeout: 30_000
    }))
    console.log(JSON.stringify(report, null, 2))
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}
const osFds = () => fs.readdirSync('/dev/fd').length
const osTimers = () => process.getActiveResourcesInfo().filter(r => r === 'Timeout' || r === 'Immediate').length
function mem() {
  global.gc()
  const { rss, heapUsed } = process.memoryUsage()
  return { rss, heapUsed }
}
async function runWorker(tmp, mode, file) {
  const ext = fs.existsSync(path.join(tmp, 'compiled', 'scanner.js')) ? '.js' : '.ts'
  const load = name => import(pathToFileURL(path.join(tmp, 'compiled', name + ext)).href)
  const baseline = mem()
  const { NeedleScanner, newCursor } = await load('scanner')
  const { claudeAdapter } = await load('adapters/claude')
  const size = fs.statSync(file).size
  if (mode === 'scanner') {
    const result = {}
    const fd = fs.openSync(file, 'r')
    try {
      // Logical file bytes per second (decimal GB/s); all structural hits delivered to a count-only sink.
      for (const chunk of [65536, 262144]) {
        const sc = new NeedleScanner(claudeAdapter.needles, chunk)
        const samples = []
        let matches = -1
        for (let i = 0; i < 9; i++) {
          let seen = 0
          const start = performance.now()
          sc.scan((b, o, l, p) => fs.readSync(fd, b, o, l, p), newCursor(), size, () => seen++)
          const ms = elapsed(start)
          if (matches < 0) matches = seen
          assert.equal(seen, matches)
          if (i >= 2) samples.push(ms)
        }
        assert.ok(matches > 0, 'Claude transcript contains no structural hits')
        result[chunk] = { matches, ms: summary(samples), GBps: round(size / 1e6 / summary(samples).median) }
      }
    } finally { fs.closeSync(fd) }
    return result
  }
  const { TelemetryService } = await load('worker')
  const { defaultRoots, fileTotals } = await load('resolver')
  const { toTuple } = await load('adapters/types')
  // Real file access follows the original canonical Claude directory. All writes are to tmp, including stress fixtures.
  const roots = defaultRoots({ HOME: os.homedir(), ORCA_USER_DATA_PATH: tmp })
  if (mode === 'pipeline') roots.claudeProjects = path.dirname(file)
  const clock = path.dirname(file) === tmp ? time : Date.now()
  const logs = []
  const svc = new TelemetryService({ roots, now: () => clock, host: { async call() { throw Error('Unexpected discovery during cached measurement') } },
    post() {}, log(message) { logs.push(message) }, storage: { get: async () => null, set: async () => {} } })
  const store = svc.engine.store
  const ws = svc.engine.workspace('w')
  ws.discoveredAt = clock
  const ctx = { panel: { id: 'bench', surface: 'panel', contributionId: 'token-monitor' }, signal: new AbortController().signal }
  const beforeFds = osFds(), beforeTimers = osTimers()
  let attachMs, reconcileMs, initialLive, buckets
  const slices = []
  const fullSlices = []
  function track(p, sid) {
    ws.sessions.push({ sessionId: sid, agent: 'claude', title: 'Bench', updatedAt: clock, totalTokens: 0, running: true })
    ws.agents.push({ sessionId: sid, agent: 'claude', state: 'working', title: '', stateStartedAt: clock - 5000 })
    ws.files.add(p)
    return store.track(p, 'claude', sid, null)
  }
  if (mode === 'pipeline') {
    const f = track(file, 's0')
    const begin = performance.now()
    store.poll(f, clock)
    attachMs = elapsed(begin)
    initialLive = svc.engine.snapshot('w', 'all', 1).live
    while (store.backfilling) {
      await tick()
      const prev = f.bf.cursor.committed
      const start = performance.now()
      store.backfillStep(clock)
      const ms = elapsed(start)
      slices.push(ms)
      if (f.bf && f.bf.cursor.committed > prev) fullSlices.push(ms)
    }
    reconcileMs = elapsed(begin)
    buckets = toTuple(fileTotals(f))
  } else {
    assert.equal(mode, 'workspace')
    for (let i = 0; i < 16; i++) {
      const p = path.join(tmp, 'stress-' + i + '.jsonl')
      const records = Array.from({ length: 96 }, (_, j) => JSON.stringify({ type: 'assistant', timestamp: new Date(clock - (95 - j) * 500).toISOString(),
        message: { id: i + '/' + j, model: 'qa', usage: { input_tokens: 5, output_tokens: 250 } } }))
      fs.writeFileSync(p, records.join('\n') + '\n')
      store.poll(track(p, 's' + i), clock)
    }
  }
  // Cached switches go through telemetry.select, including key serialization on the handler path.
  const switches = {}, builds = {}
  let maxBytes = 0
  for (const sel of ['all', 's0']) {
    const samples = []
    for (let i = 0; i < 125; i++) {
      const t = performance.now()
      const response = svc.select({ workspaceId: 'w', selectedSessionId: sel }, ctx)
      const ms = elapsed(t)
      assert.ok(response.snapshot)
      if (i >= 25) samples.push(ms)
      maxBytes = Math.max(maxBytes, bytes(response.snapshot))
    }
    switches[sel] = summary(samples)
    const buildSamples = []
    for (let i = 0; i < 125; i++) {
      const t = performance.now()
      svc.engine.snapshot('w', sel, i)
      const ms = elapsed(t)
      if (i >= 25) buildSamples.push(ms)
    }
    builds[sel] = summary(buildSamples)
  }
  const current = mem()
  const f = store.files.values().next().value
  // Prime the scheduled identity check separately. This loop measures unchanged fstat polls.
  store.poll(f, clock)
  const bytesBefore = store.stats.bytesRead
  const durations = []
  for (let i = 0; i < 100; i++) {
    const t = performance.now()
    store.poll(f, clock)
    durations.push(elapsed(t) * 1000)
  }
  const ac = new AbortController()
  const lease = svc.attach({ workspaceId: 'w', selectedSessionId: 'all' }, { ...ctx, signal: ac.signal })
  const active = { ...svc.activity(), osFdDelta: osFds() - beforeFds, osTimerDelta: osTimers() - beforeTimers }
  ac.abort()
  await lease
  const aborted = { ...svc.activity(), osFdDelta: osFds() - beforeFds, osTimerDelta: osTimers() - beforeTimers }
  await svc.shutdown()
  const shutdownTimerDelta = osTimers() - beforeTimers
  assert.deepEqual(logs, [])
  return { node: process.version, attachMs: attachMs === undefined ? undefined : round(attachMs),
    initialLive, buckets, reconcileMs: reconcileMs === undefined ? undefined : round(reconcileMs),
    slicesMs: slices.length ? summary(slices) : null, nonfinal8MiBSlicesMs: fullSlices.length ? summary(fullSlices) : null,
    buildMs: builds, selectMs: switches, payloadMaxBytes: maxBytes, unchangedPollUs: summary(durations), unchangedBytes: store.stats.bytesRead - bytesBefore,
    baselineRssMB: round(baseline.rss / 1e6),
    rssMB: round(current.rss / 1e6), rssDeltaMB: round((current.rss - baseline.rss) / 1e6),
    heapDeltaMB: round((current.heapUsed - baseline.heapUsed) / 1e6), active, aborted, shutdownTimerDelta }
}

if (process.argv[2] === '--worker') {
  console.log(JSON.stringify(await runWorker(...process.argv.slice(3))))
} else if (process.argv[2] === '--panel') {
  console.log(JSON.stringify(await measurePanelSwitch()))
} else await runParent()

