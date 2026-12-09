// Baseline invariants of the core: byte rules, dedup, Codex counters, event-time rates, the I/O
// policy and the lease lifecycle. Fixtures are generated; no real conversation text.

import { assert, test } from 'orca/testing'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NeedleScanner, newCursor, type ReadAt } from './scanner.ts'
import { ClaudeParser, claudeAdapter } from './adapters/claude.ts'
import { CodexParser, combineCodex, CODEX_NEEDLES } from './adapters/codex.ts'
import { AntigravityParser, antigravityAdapter } from './adapters/antigravity.ts'
import { DedupeGuard, type UsageEvent } from './adapters/types.ts'
import { computeRates, sparkline, streamSpeed, windowThroughput } from './rates.ts'
import { FileStore, fileTotals, isAllowedPath, type Roots } from './resolver.ts'
import { TelemetryService } from './worker.ts'

const memReader =
  (b: Buffer): ReadAt =>
  (buf, off, len, pos) => {
    if (pos >= b.length) return 0
    const n = Math.min(len, b.length - pos)
    b.copy(buf, off, pos, pos + n)
    return n
  }

function claudeLine(id: string, ts: string, out: number, text = 'x'): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: ts,
    message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text }], usage: { input_tokens: 3, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: out, output_tokens_details: { thinking_tokens: 1 } } }
  })
}
const apiReq = (ts: string) => JSON.stringify({ type: 'api-request', timestamp: ts, params: '…' })

test('scanner: 4-byte characters across every chunk boundary decode intact', () => {
  const emoji = '😀𝄞漢'
  const lines: string[] = []
  for (let i = 0; i < 200; i++) lines.push(claudeLine('m' + i, '2026-12-08T10:00:00.000Z', 5, emoji.repeat(i % 37)))
  const data = Buffer.from(lines.join('\n') + '\n', 'utf8')
  for (const chunk of [64, 97, 128, 1031]) {
    const sc = new NeedleScanner(claudeAdapter.needles, chunk)
    const got: string[] = []
    sc.scan(memReader(data), newCursor(0), data.length, (b, s, e) => got.push(b.toString('utf8', s, e)))
    assert.equal(got.length, 200, `chunk ${chunk}`)
    for (const g of got) assert.ok(!g.includes('�'))
    assert.deepEqual(got, lines)
  }
})

test('scanner: trailing partial line waits, oversize lines are skipped', () => {
  const sc = new NeedleScanner(claudeAdapter.needles, 256)
  const full = claudeLine('a', '2026-12-08T10:00:00.000Z', 5)
  const partial = claudeLine('b', '2026-12-08T10:00:01.000Z', 7)
  let data = Buffer.from(full + '\n' + partial.slice(0, 40), 'utf8')
  const cur = newCursor(0)
  const seen: string[] = []
  const sink = (b: Buffer, s: number, e: number) => seen.push(b.toString('utf8', s, e))
  sc.scan(memReader(data), cur, data.length, sink)
  assert.equal(seen.length, 1)
  assert.equal(cur.committed, full.length + 1)
  data = Buffer.from(full + '\n' + partial + '\n', 'utf8')
  sc.scan(memReader(data), cur, data.length, sink)
  assert.deepEqual(seen, [full, partial])
  assert.equal(cur.committed, data.length)

  const huge = Buffer.concat([Buffer.from('{"usage":{"input_tokens":1,"pad":"'), Buffer.alloc(4 * 1024 * 1024 + 10, 0x61), Buffer.from('"}\n'), Buffer.from(full + '\n')])
  const cur2 = newCursor(0)
  const got: string[] = []
  const res = new NeedleScanner(claudeAdapter.needles).scan(memReader(huge), cur2, huge.length, (b, s, e) => got.push(b.toString('utf8', s, e)))
  assert.equal(res.skippedOversize, 1)
  assert.deepEqual(got, [full])
})

test('claude: delta-on-max per message id, user toolUseResult ignored, api-request starts the step', () => {
  const events: UsageEvent[] = []
  const p = new ClaudeParser({ phase: 'tail', sink: { push: (e) => events.push(e) }, ownerId: 1, guard: new DedupeGuard() })
  const lines = [
    apiReq('2026-12-08T10:00:00.000Z'),
    claudeLine('m1', '2026-12-08T10:00:02.000Z', 100),
    claudeLine('m1', '2026-12-08T10:00:04.000Z', 100),
    claudeLine('m1', '2026-12-08T10:00:05.000Z', 300),
    JSON.stringify({ type: 'user', toolUseResult: { usage: { input_tokens: 1, output_tokens: 9999 } } })
  ]
  for (const l of lines) {
    const b = Buffer.from(l)
    p.onLine(b, 0, b.length)
  }
  assert.equal(p.totals().out, 300)
  assert.equal(events.length, 1)
  assert.equal(events[0].tStartMs, Date.parse('2026-12-08T10:00:00.000Z'))
  assert.equal(events[0].tEndMs, Date.parse('2026-12-08T10:00:05.000Z'))
  assert.equal(events[0].out, 300)
  assert.equal(events[0].coarse, false)
})

test('codex: cumulative deltas, duplicates, info:null and counter reset', () => {
  const events: UsageEvent[] = []
  const tc = (ts: string, tot: number[], last: number[]) =>
    JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: tot[0], cached_input_tokens: tot[1], output_tokens: tot[2], reasoning_output_tokens: 0, total_tokens: tot[0] + tot[2] },
          last_token_usage: { input_tokens: last[0], cached_input_tokens: last[1], output_tokens: last[2], reasoning_output_tokens: 0, total_tokens: last[0] + last[2] },
          model_context_window: 400000
        },
        rate_limits: { primary: { used_percent: 42 } }
      }
    })
  const lines = [
    tc('2026-12-08T10:00:01.000Z', [1000, 800, 50], [1000, 800, 50]),
    tc('2026-12-08T10:00:01.500Z', [1000, 800, 50], [1000, 800, 50]),
    JSON.stringify({ timestamp: 'x', type: 'event_msg', payload: { type: 'token_count', info: null } }),
    tc('2026-12-08T10:00:05.000Z', [3000, 2500, 150], [2000, 1700, 100]),
    tc('2026-12-08T10:00:09.000Z', [500, 100, 20], [500, 100, 20])
  ]
  const p = new CodexParser({ phase: 'tail', sink: { push: (e) => events.push(e) }, ownerId: 1 })
  for (const l of lines) {
    const b = Buffer.from(l)
    p.onLine(b, 0, b.length)
  }
  const t = p.totals()
  assert.equal(t.out, 170)
  assert.equal(t.cacheRead, 2600)
  assert.equal(t.inFresh, 500 + 400)
  assert.equal(p.resets, 1)
  assert.equal(p.rateLimitPct, 42)
  assert.equal(p.contextWindow, 400000)
  assert.deepEqual(
    events.map((e) => e.out),
    [50, 100, 20]
  )

  // Split the same stream at the reset: the backfill + tail combination must agree.
  const bf = new CodexParser({ phase: 'backfill', sink: { push() {} }, ownerId: 1 })
  const tail = new CodexParser({ phase: 'tail', sink: { push() {} }, ownerId: 1 })
  for (const l of lines.slice(0, 4)) bf.onLine(Buffer.from(l), 0, Buffer.byteLength(l))
  tail.onLine(Buffer.from(lines[4]), 0, Buffer.byteLength(lines[4]))
  assert.deepEqual(combineCodex(bf, tail), t)
  void CODEX_NEEDLES
})

test('antigravity: planner steps counted once, durations floored at 1 s and coarse', () => {
  const events: UsageEvent[] = []
  const p = new AntigravityParser({ phase: 'tail', sink: { push: (e) => events.push(e) }, ownerId: 1 })
  const step = (i: number, type: string, ts: string, extra: Record<string, unknown> = {}) =>
    `{"step_index":${i},"source":"MODEL","type":"${type}","status":"DONE","created_at":"${ts}"${Object.entries(extra)
      .map(([k, v]) => `,"${k}":${JSON.stringify(v)}`)
      .join('')}}`
  const lines = [
    step(0, 'USER_INPUT', '2026-12-08T07:10:59Z'),
    step(1, 'PLANNER_RESPONSE', '2026-12-08T07:10:59Z', { model: 'gemini-4-carbon-high', input_tokens: 14192, cache_read_tokens: 0, output_tokens: 327 }),
    step(2, 'GENERIC', '2026-12-08T07:11:05Z'),
    step(1, 'PLANNER_RESPONSE', '2026-12-08T07:10:59Z', { input_tokens: 14192, output_tokens: 327 })
  ]
  for (const l of lines) p.onLine(Buffer.from(l), 0, Buffer.byteLength(l))
  assert.equal(p.totals().out, 327)
  assert.equal(p.totals().inFresh, 14192)
  assert.equal(events.length, 1)
  assert.equal(events[0].tEndMs - events[0].tStartMs, 6000)
  assert.equal(events[0].coarse, true)
  void antigravityAdapter
})

test('rates: cold attach to history yields live 0, never LIVE, peak only from qualifying steps', () => {
  const now = Date.parse('2026-12-08T12:00:00Z')
  const old: UsageEvent[] = []
  for (let i = 0; i < 2000; i++) {
    const end = now - 3_600_000 + i * 1000
    old.push({ tStartMs: end - 4000, tEndMs: end, out: 1000, coarse: false })
  }
  const r = computeRates({ streams: [{ events: old }], nowMs: now, workingCount: 0, workingSinceMs: null })
  assert.equal(r.live, 0)
  assert.equal(r.mode, 'LAST_TURN')
  assert.equal(r.peak, 250)
  const none = computeRates({ streams: [{ events: [{ tStartMs: now - 9e6, tEndMs: now - 9e6 + 500, out: 50, coarse: false }] }], nowMs: now, workingCount: 0, workingSinceMs: null })
  assert.equal(none.peak, null)
})

test('rates: parallel streams add, hold while working, guards drop bad events', () => {
  const now = 1_000_000_000
  const a: UsageEvent[] = [{ tStartMs: now - 9000, tEndMs: now - 1000, out: 500, coarse: false }]
  const b: UsageEvent[] = [{ tStartMs: now - 10_000, tEndMs: now - 2000, out: 500, coarse: false }]
  assert.equal(windowThroughput([a, b], now, now).tps, 100)
  assert.equal(streamSpeed(a, now), 62.5)
  const held = computeRates({ streams: [{ events: a }], nowMs: now + 25_000, workingCount: 1, workingSinceMs: now - 20_000 })
  assert.equal(held.mode, 'LIVE')
  assert.ok(held.tps !== null && held.tps > 0)
  assert.equal(held.live, 0)
  const bad: UsageEvent[] = [{ tStartMs: now, tEndMs: now + 60_000, out: 9999, coarse: false }]
  assert.equal(windowThroughput([bad], now, now).count, 0)
  assert.equal(sparkline([a], now).kind, 'live-120s')
  assert.equal([...sparkline([a], now).spark].length, 24)
})

test('policy: no network or process imports; files opened read-only under the allowed roots', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const files: string[] = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) files.push(p)
    }
  }
  walk(dir)
  const forbidden = /from\s+['"](node:)?(net|http|https|tls|dgram|child_process|worker_threads)['"]/
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8')
    // peers.ts alone may start the system `ssh` client (the opt-in SSH peers setting).
    const allowed = path.basename(f) === 'peers.ts' ? src.replace(/from\s+['"](node:)?child_process['"]/g, '') : src
    assert.ok(!forbidden.test(allowed), `${f} imports a forbidden module`)
    // peers.ts's BOOTSTRAP is a string sent to and run on the remote machine, not code run here.
    const local = path.basename(f) === 'peers.ts' ? src.replace(/^const BOOTSTRAP = .*$/m, '') : src
    assert.ok(!/require\(/.test(local), `${f} uses require()`)
    for (const m of src.matchAll(/openSync\(([^)]*)\)/g)) assert.match(m[1], /,\s*'r'\s*$/, `${f}: ${m[0]}`)
    assert.ok(!/immutable=1/.test(src) || f.endsWith('antigravity.ts'), `${f} mentions immutable=1`)
  }
  const roots: Roots = { home: '/h', claudeProjects: '/h/.claude/projects', codexSessions: ['/h/.codex/sessions'], orcaData: '/o', agySessions: '/o/agy-sessions' }
  assert.ok(isAllowedPath('/h/.claude/projects/x/y.jsonl', roots))
  assert.ok(isAllowedPath('/o/agy-sessions/a/brain/b/t.jsonl', roots))
  assert.ok(!isAllowedPath('/h/.ssh/id_rsa', roots))
  assert.ok(!isAllowedPath('/h/.claude/projects/../../.ssh/id_rsa', roots))
})

test('store: attach-at-EOF plus backfill equals a full scan, with no double count at the boundary', () => {
  // Scratch files stay in the plugin folder (.tmp/ is git-ignored), not the system temp dir.
  const scratch = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), '.tmp')
  fs.mkdirSync(scratch, { recursive: true })
  const tmp = fs.mkdtempSync(path.join(scratch, 'tm-'))
  try {
    const roots: Roots = { home: tmp, claudeProjects: path.join(tmp, '.claude', 'projects'), codexSessions: [], orcaData: path.join(tmp, 'orca'), agySessions: path.join(tmp, 'orca', 'agy-sessions') }
    const dir = path.join(roots.claudeProjects, 'p')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 's.jsonl')
    const lines: string[] = []
    const pad = 'y'.repeat(3000)
    for (let i = 0; i < 400; i++) {
      const ts = new Date(Date.UTC(2026, 11, 8, 10, 0, i)).toISOString()
      lines.push(apiReq(ts))
      // Every message is written on two lines with the same id (one per content block).
      lines.push(claudeLine('m' + i, ts, 10 + i, pad))
      lines.push(claudeLine('m' + i, ts, 10 + i, pad))
    }
    fs.writeFileSync(file, lines.join('\n') + '\n')
    const store = new FileStore({ roots })
    const f = store.track(file, 'claude', 's', null)
    store.poll(f, Date.now())
    assert.ok(f.bf !== null, 'large file attaches at EOF')
    while (store.backfilling) store.backfillStep(Date.now())
    const expectedOut = Array.from({ length: 400 }, (_, i) => 10 + i).reduce((a, b) => a + b, 0)
    assert.equal(fileTotals(f).out, expectedOut)
    assert.equal(fileTotals(f).cacheRead, 400 * 100)
    store.pause()
    assert.equal(store.pool.size, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('lease: abort stops every timer and closes every descriptor', async () => {
  const stored: Record<string, unknown> = {}
  const svc = new TelemetryService({
    host: {
      call: async (m: string) => {
        if (m === 'workspace.list') return { workspaces: [], truncated: false }
        if (m === 'agents.list') return { agents: [] }
        if (m === 'agent.listSessions') return { sessions: [], truncated: false }
        throw new Error('unknown')
      }
    },
    storage: { get: async (k) => stored[k] ?? null, set: async (k, v) => void (stored[k] = v) },
    post: () => {},
    log: () => {}
  })
  const ac = new AbortController()
  const pending = svc.attach({ workspaceId: 'repo::/nonexistent-ws', selectedSessionId: 'all' }, { panel: { id: 'p1', surface: 'panel', contributionId: 'token-monitor' }, signal: ac.signal })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(svc.activity().leases, 1)
  ac.abort()
  const out = await pending
  assert.deepEqual(out, { ok: false, reason: 'aborted' })
  const act = svc.activity()
  assert.equal(act.leases, 0)
  assert.equal(act.fds, 0)
  assert.equal(act.timers, 0)
  await svc.shutdown()
})
