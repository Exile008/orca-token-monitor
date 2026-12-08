import { assert, describe, test } from 'orca/testing'
import { mock } from 'node:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Engine } from './engine.ts'
import { claudeSlug } from './adapters/claude.ts'
import { CodexIndex, defaultRoots, FileStore, fileTotals, isAllowedPath, type Roots } from './resolver.ts'
import { NeedleScanner, newCursor, type ReadAt } from './scanner.ts'
import { TelemetryService } from './worker.ts'

const now = Date.UTC(2026, 11, 8, 12)
const stamp = (at = now) => new Date(at).toISOString()
const json = (obj: unknown) => JSON.stringify(obj) + '\n'
const claude = (id: string, out: number, at = now) => json({
  type: 'assistant', timestamp: stamp(at), message: { id, usage: { input_tokens: 1, output_tokens: out } }
})
const request = (at: number) => json({ type: 'api-request', timestamp: stamp(at) })
const codex = (total: number, last: number) => json({ type: 'event_msg', timestamp: stamp(), payload: {
  type: 'token_count', info: { total_token_usage: { input_tokens: 0, output_tokens: total, total_tokens: total },
    last_token_usage: { input_tokens: 0, output_tokens: last, total_tokens: last } }
} })
const agy = (index: number) => json({ step_index: index, type: 'PLANNER_RESPONSE', created_at: stamp(), input_tokens: 0, output_tokens: 12 })
const pad = (n: number) => json({ tool: 'x'.repeat(n) })
async function fixture(run: (roots: Roots) => Promise<void> | void) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-r2-'))
  const roots = defaultRoots({ HOME: tmp, ORCA_USER_DATA_PATH: path.join(tmp, 'orca') })
  fs.mkdirSync(roots.orcaData)
  try { await run(roots) } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}
function finish(s: FileStore) {
  for (let n = 0; s.backfilling; n++) {
    assert.ok(n < 1000, 'backfill did not converge')
    s.backfillStep(now)
  }
}
const host = { call: async () => ({}) }

describe('Round 2 remediation boundaries', () => {
  test('path policy rejects stable outward links and accepts a physical in-root alias', () => fixture(roots => {
    const inside = path.join(roots.orcaData, 'inside')
    const outside = path.join(roots.home, 'outside')
    fs.mkdirSync(inside)
    fs.mkdirSync(outside)
    for (const d of [inside, outside]) fs.writeFileSync(path.join(d, 'empty'), '')
    const good = path.join(roots.orcaData, 'alias-in')
    const bad = path.join(roots.orcaData, 'alias-out')
    fs.symlinkSync(inside, good)
    fs.symlinkSync(outside, bad)
    assert.equal(isAllowedPath(path.join(good, 'empty'), roots), true)
    assert.equal(isAllowedPath(path.join(bad, 'empty'), roots), false)
    assert.equal(isAllowedPath(path.join(bad, 'missing'), roots), false)
  }))

  test('a legitimate double-dot-prefixed component remains in the permitted directory', () => fixture(roots => {
    const p = path.join(roots.orcaData, '..archive', 'run.jsonl')
    fs.mkdirSync(path.dirname(p))
    fs.writeFileSync(p, '')
    assert.equal(isAllowedPath(p, roots), true)
  }))

  test('byte budget includes copying a valid long record when its newline lands just before the cutoff', () => {
    const chunk = 256 * 1024
    const max = 8 * 1024 * 1024
    const record = json({ usage: { input_tokens: 1 }, text: 'x'.repeat(3 * 1024 * 1024) })
    const bytes = Buffer.from(pad(max - record.length - 128 * 1024) + record + pad(chunk))
    const read: ReadAt = (b, off, len, pos) => bytes.copy(b, off, pos, Math.min(pos + len, bytes.length))
    const sc = new NeedleScanner(['"usage":{"input_tokens":'], chunk)
    const c = newCursor()
    const hits: number[] = [], costs: number[] = []
    for (let i = 0; c.committed < bytes.length; i++) {
      assert.ok(i < 8)
      costs.push(sc.scan(read, c, bytes.length, (b, s, e) => hits.push(JSON.parse(b.toString('utf8', s, e)).text.length), max).bytesRead)
    }
    assert.deepEqual(hits, [3 * 1024 * 1024])
    assert.ok(Math.max(...costs) <= max + chunk, 'physical bytes per scan = ' + costs)
  })

  test('an oversized unterminated cold EOF never becomes a committed checkpoint', () => fixture(roots => {
    const p = path.join(roots.orcaData, 'partial.jsonl')
    const good = claude('a', 3)
    const partial = '{"usage":{"input_tokens":1},"text":"' + 'x'.repeat(9 * 1024 * 1024)
    fs.writeFileSync(p, good + partial)
    const s = new FileStore({ roots })
    try {
      const f = s.track(p, 'claude', 's', null)
      s.poll(f, now)
      finish(s)
      const cp = s.checkpointList()[0]
      const before = f.cursor.committed
      fs.appendFileSync(p, '"}\n' + claude('b', 5))
      s.poll(f, now + 1)
      assert.deepEqual([before, cp?.offset, f.skippedOversize, fileTotals(f).out], [good.length, good.length, 1, 8])
    } finally { s.pause() }
  }))

  for (const kind of ['claude', 'codex', 'antigravity'] as const) {
    test(kind + ' restores dedupe/baseline from history when the EOF tail contains only tool output', () => fixture(roots => {
      const p = path.join(roots.orcaData, 'quiet-tail.jsonl')
      const old = kind === 'claude' ? claude('x', 12) : kind === 'codex' ? codex(12, 12) : agy(17)
      const next = kind === 'claude' ? claude('x', 15) : kind === 'codex' ? codex(15, 3) : agy(17)
      fs.writeFileSync(p, old + pad(301 * 1024) + pad(307 * 1024))
      const a = new FileStore({ roots }), b = new FileStore({ roots })
      try {
        const tracked = a.track(p, kind, 's', null)
        a.poll(tracked, now)
        assert.ok(tracked.bf)
        finish(a)
        assert.equal(fileTotals(tracked).out, 12)
        for (const cp of a.checkpointList()) b.checkpoints.set(cp.path, structuredClone(cp))
        fs.appendFileSync(p, next)
        const f = b.track(p, kind, 's', null)
        b.poll(f, now + 100)
        assert.equal(fileTotals(f).out, kind === 'antigravity' ? 12 : 15)
      } finally { a.pause(); b.pause() }
    }))
  }

  test('lastMsgIds-only checkpoint finds a repeated block separated by a normal large tool result', () => fixture(roots => {
    const p = path.join(roots.orcaData, 'checkpoint.jsonl')
    fs.writeFileSync(p, claude('u', 30) + pad(700 * 1024))
    const a = new FileStore({ roots }), b = new FileStore({ roots })
    try {
      const f = a.track(p, 'claude', 's', null)
      a.poll(f, now); finish(a)
      const [cp] = a.checkpointList()
      delete cp.lastMsgs
      cp.lastMsgIds = ['u']
      b.checkpoints.set(p, cp)
      fs.appendFileSync(p, claude('u', 35))
      const next = b.track(p, 'claude', 's', null)
      b.poll(next, now + 1)
      assert.equal(fileTotals(next).out, 35)
    } finally { a.pause(); b.pause() }
  }))

  test('a restored turn summary preserves live event-time attribution on a warm restart', () => fixture(roots => {
    const p = path.join(roots.orcaData, 'rates.jsonl')
    fs.writeFileSync(p, request(now - 62_000) + claude('old', 800, now - 60_000) + request(now - 4000) + claude('recent', 100, now - 2000))
    const a = new Engine(host, roots, () => now), b = new Engine(host, roots, () => now)
    function snapshot(e: Engine) {
      e.workspace('w').files.add(p)
      e.store.poll(e.store.track(p, 'claude', 's', null), now)
      return e.snapshot('w', 'all', 1)
    }
    try {
      const before = snapshot(a)
      assert.equal(before.live, 25)
      for (const cp of a.store.checkpointList()) b.store.checkpoints.set(p, structuredClone(cp))
      const after = snapshot(b)
      assert.deepEqual([after.g, after.peak, after.tps, after.live], [before.g, before.peak, before.tps, before.live])
    } finally { a.store.pause(); b.store.pause() }
  }))

  test('all completions within the 10-second window contribute above the active-event ring limit', () => fixture(roots => {
    const p = path.join(roots.orcaData, 'burst.jsonl')
    const data = Array.from({ length: 5000 }, (_, i) => claude('m' + i, 2)).join('')
    fs.writeFileSync(p, data)
    const e = new Engine(host, roots, () => now)
    try {
      const w = e.workspace('w')
      w.files.add(p)
      e.store.poll(e.store.track(p, 'claude', 's', null), now)
      finish(e.store)
      const s = e.snapshot('w', 'all', 1)
      assert.deepEqual([s.b[3], s.live], [10_000, 10_000])
    } finally { e.store.pause() }
  }))

  test('distinct real workspaces with the same Claude slug retain independent session totals', () => fixture(async roots => {
    const paths = [path.join(roots.home, 'a-b'), path.join(roots.home, 'a_b')]
    assert.equal(claudeSlug(paths[0]), claudeSlug(paths[1]))
    const dir = path.join(roots.claudeProjects, claudeSlug(paths[0]))
    fs.mkdirSync(dir, { recursive: true })
    paths.forEach((ws, i) => {
      fs.mkdirSync(ws)
      fs.writeFileSync(path.join(dir, 'session' + i + '.jsonl'), json({ cwd: ws }) + claude('fork', 50))
    })
    const e = new Engine({ call: async (m, p) => {
      if (m === 'workspace.list') return { workspaces: paths.map((path, i) => ({ path, id: 'w' + i, hostId: 'local' })) }
      if (m === 'agents.list') return { agents: [] }
      const ws = (p as { workspaceId: string }).workspaceId
      return { sessions: [{ agent: 'claude', sessionId: 'session' + ws.slice(1), updatedAt: now }] }
    } }, roots, () => now)
    try {
      const outs: number[] = []
      for (const id of ['w0', 'w1']) {
        const w = e.workspace(id)
        await e.discover(w); e.poll(w)
        outs.push(e.snapshot(id, 'all', 1).b[3])
      }
      assert.deepEqual(outs, [50, 50])
    } finally { e.store.pause() }
  }))

  test('selected host-listed Codex child agrees with its own session row after rollup', () => fixture(roots => {
    const e = new Engine(host, roots, () => now)
    try {
      const p = path.join(roots.orcaData, 'child.jsonl')
      fs.writeFileSync(p, codex(120, 120))
      const w = e.workspace('w')
      w.sessions.push({ agent: 'codex', sessionId: 'child', title: 'child', totalTokens: 120, running: false, updatedAt: now })
      w.files.add(p)
      e.store.poll(e.store.track(p, 'codex', 'child', 'parent'), now)
      assert.equal(e.snapshot('w', 'all', 1).g, 120)
      const s = e.snapshot('w', 'child', 2)
      const row = s.sessions.find(x => x.id === 'child')
      assert.ok(row)
      assert.deepEqual([s.g, s.b[3]], [120, 120], 'session row gross = ' + row.g)
    } finally { e.store.pause() }
  }))

  test('Codex index releases disappeared rollout paths on refresh', () => fixture(roots => {
    const index = new CodexIndex(roots)
    const parent = 'aaaaaaaa-0000-0000-0000-000000000001'
    const id = 'aaaaaaaa-0000-0000-0000-000000000002'
    const dir = path.join(roots.codexSessions[0], '2026', '12', '08')
    fs.mkdirSync(dir, { recursive: true })
    const p = path.join(dir, 'rollout-' + id + '.jsonl')
    fs.writeFileSync(p, json({ type: 'session_meta', payload: { id, parent_thread_id: parent } }))
    index.refresh(now)
    assert.deepEqual(index.subagents(parent), [p])
    fs.unlinkSync(p)
    index.refresh(now + 10_001)
    assert.deepEqual([index.find(id, now + 10_001), index.subagents(parent)], [null, []])
  }))

  test('older storage completion cannot overwrite a newer checkpoint after concurrent saves', () => fixture(async roots => {
    const writes: (() => void)[] = []
    let persisted: unknown
    let delayed = true
    const svc = new TelemetryService({ roots, host, post() {}, log() {}, storage: {
      get: async () => null,
      set: async (_, value) => {
        if (delayed) await new Promise<void>(r => writes.push(r))
        persisted = value
      }
    } })
    const p = path.join(roots.orcaData, 's.jsonl')
    try {
      await svc.tick()
      const f = svc.engine.store.track(p, 'claude', 's', null)
      fs.writeFileSync(p, claude('a', 1))
      svc.engine.store.poll(f, now)
      const older = svc.saveCheckpoints()
      fs.appendFileSync(p, claude('b', 2))
      svc.engine.store.poll(f, now + 10)
      const newer = svc.saveCheckpoints()
      delayed = false
      for (const resolve of writes.splice(1)) resolve()
      await Promise.resolve(); await Promise.resolve()
      writes.shift()?.()
      await Promise.all([older, newer])
      const rows = persisted as { buckets: number[] }[]
      assert.equal(rows[0].buckets[3], 3)
    } finally {
      delayed = false
      for (const resolve of writes) resolve()
      await svc.shutdown()
    }
  }))

  test('a 5 ms scanner deadline also interrupts the forward search inside one matched record', () => {
    const data = Buffer.from('{"usage":{"input_tokens":1},"pad":"' + 'x'.repeat(10 * 1024 * 1024) + '"}\n')
    const scanner = new NeedleScanner(['"usage":{"input_tokens":'], 256 * 1024)
    let ticks = 0
    const timer = mock.method(performance, 'now', () => ticks)
    try {
      const c = newCursor()
      const result = scanner.scan((b, off, len, pos) => {
        ticks++  // One millisecond per positioned read on this synthetic device.
        return data.copy(b, off, pos, Math.min(data.length, pos + len))
      }, c, data.length, () => assert.fail('oversized line emitted'), 8 * 1024 * 1024, 5)
      assert.equal(result.done, false)
      assert.ok(ticks <= 6, ticks + ' one-ms reads before yield')
    } finally { timer.mock.restore() }
  })

  test('two panels share one rolling ledger and receive only their latest value at the exact 10 s boundary', () => fixture(async roots => {
    const posts: { panel: string; at: number; value: number }[] = []
    let t = now
    const svc = new TelemetryService({ roots, host, now: () => t, log() {},
      storage: { get: async () => null, set: async () => {} },
      post: (s, panel) => { posts.push({ panel, at: t, value: s.g }) } })
    const w = svc.engine.workspace('w')
    w.discoveredAt = t
    w.isRemote = true
    w.sessions.push({ sessionId: 's', agent: 'cursor', title: '', updatedAt: t, totalTokens: 1, running: false })
    const ac = new AbortController()
    const leases = ['left', 'right'].map(id => svc.attach({ workspaceId: 'w', selectedSessionId: 'all' },
      { panel: { id, surface: 'panel', contributionId: 'token-monitor' }, signal: ac.signal }))
    try {
      for (let n = 1; n <= 15; n++) { w.sessions[0].totalTokens = n; await svc.tick() }
      assert.equal(posts.length, 20)
      t += 9999
      w.sessions[0].totalTokens = 18
      await svc.tick()
      assert.equal(posts.length, 20)
      t++
      await svc.tick()
      assert.deepEqual(posts.slice(20).map(p => [p.panel, p.value]), [['left', 18], ['right', 18]])
      assert.ok(posts.every(p => posts.filter(x => x.at > p.at - 10_000 && x.at <= p.at).length <= 20))
    } finally { ac.abort(); await Promise.all(leases); await svc.shutdown() }
  }))

  test('replayed Antigravity steps reconcile across an EOF split longer than the boundary set', () => fixture(roots => {
    const p = path.join(roots.orcaData, 'steps.jsonl')
    const block = Array.from({ length: 300 }, (_, i) => agy(i)).join('')
    fs.writeFileSync(p, block + pad(600 * 1024) + block)
    const s = new FileStore({ roots })
    try {
      const f = s.track(p, 'antigravity', 's', null)
      s.poll(f, now)
      assert.ok(f.bf)
      finish(s)
      assert.equal(fileTotals(f).out, 300 * 12)
    } finally { s.pause() }
  }))

  test('a future completion cannot evict valid siblings from the live window', () => fixture(roots => {
    const p = path.join(roots.orcaData, 'future.jsonl')
    const steps = Array.from({ length: 512 }, (_, i) => claude('valid-' + i, 2)).join('')
    fs.writeFileSync(p, claude('fast-clock', 1, now + 200_000) + steps)
    const e = new Engine(host, roots, () => now)
    try {
      e.workspace('w').files.add(p)
      e.store.poll(e.store.track(p, 'claude', 's', null), now)
      const s = e.snapshot('w', 'all', 1)
      assert.deepEqual([s.b[3], s.live], [1025, 1024])
    } finally { e.store.pause() }
  }))

  test('a posted snapshot respects the JSON byte budget including escaped workspace path components', () => fixture(async roots => {
    const sizes: number[] = []
    const ws = 'path:/' + Array(4).fill('folder' + String.fromCharCode(31).repeat(180)).join('/')
    const svc = new TelemetryService({ roots, host, now: () => now, log() {},
      storage: { get: async () => null, set: async () => {} },
      post: s => { sizes.push(Buffer.byteLength(JSON.stringify(s))) } })
    const w = svc.engine.workspace(ws)
    w.discoveredAt = now
    w.isRemote = true
    const ac = new AbortController()
    const lease = svc.attach({ workspaceId: ws, selectedSessionId: 'all' },
      { panel: { id: 'r2-size', surface: 'panel', contributionId: 'token-monitor' }, signal: ac.signal })
    try {
      await svc.tick()
      assert.ok(sizes.every(n => n <= 4096), 'posted JSON sizes = ' + sizes)
    } finally { ac.abort(); await lease; await svc.shutdown() }
  }))

  test('idle LAST_TURN includes the entire continuous turn after older detailed events expire', () => fixture(roots => {
    const p = path.join(roots.orcaData, 'long-turn.jsonl')
    const steps = Array.from({ length: 600 }, (_, i) => {
      const end = now - (599 - i) * 1000
      return request(end - 1000) + claude('step-' + i, i < 300 ? 100 : 2, end)
    })
    fs.writeFileSync(p, steps.join(''))
    const e = new Engine(host, roots, () => now)
    try {
      e.workspace('w').files.add(p)
      e.store.poll(e.store.track(p, 'claude', 's', null), now)
      const s = e.snapshot('w', 'all', 1)
      assert.deepEqual([s.mode, s.b[3], s.tps], ['LAST_TURN', 30_600, 51])
    } finally { e.store.pause() }
  }))
})

