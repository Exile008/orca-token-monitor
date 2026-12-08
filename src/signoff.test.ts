import { assert, describe, test } from 'orca/testing'
import { mock } from 'node:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Engine } from './engine.ts'
import { computeRates, type RateEvent } from './rates.ts'
import { CodexIndex, defaultRoots, type FileCheckpoint } from './resolver.ts'
import { NeedleScanner, newCursor } from './scanner.ts'
import { computeStreamRates, StreamRates } from './streamrates.ts'

const now = Date.UTC(2026, 11, 8, 12)
const json = (v: unknown) => JSON.stringify(v) + '\n'
const stamp = (t: number) => new Date(t).toISOString()
const req = (t: number) => json({ type: 'api-request', timestamp: stamp(t) })
const usage = (id: string, out: number, t: number) => json({
  type: 'assistant', timestamp: stamp(t), message: { id, usage: { input_tokens: 1, output_tokens: out } }
})
const step = (end: number, out: number, duration = 1000): RateEvent =>
  ({ tStartMs: end - duration, tEndMs: end, out, coarse: false })
function reference(streams: RateEvent[][]) {
  return computeRates({ streams: streams.map(events => ({ events })), nowMs: now, workingCount: 0, workingSinceMs: null })
}

function engines(run: (a: Engine, b: Engine, file: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-signoff-'))
  const roots = defaultRoots({ HOME: dir, ORCA_USER_DATA_PATH: dir })
  const make = () => new Engine({ call: async () => ({}) }, roots, () => now)
  const a = make(), b = make()
  try { run(a, b, path.join(dir, 'session.jsonl')) }
  finally { a.store.pause(); b.store.pause(); fs.rmSync(dir, { recursive: true, force: true }) }
}

function poll(e: Engine, file: string) {
  e.workspace('w').files.add(file)
  e.store.poll(e.store.track(file, 'claude', 's', null), now)
  for (let i = 0; e.store.backfilling; i++) {
    assert.ok(i < 500, 'backfill did not converge')
    e.store.backfillStep(now)
  }
  return e.snapshot('w', 'all', 1)
}

function resume(a: Engine, b: Engine, adjust?: (cp: FileCheckpoint) => void) {
  const checkpoints = structuredClone(a.store.checkpointList())
  assert.equal(checkpoints.length, 1)
  const [cp] = checkpoints
  adjust?.(cp)
  b.store.checkpoints.set(cp.path, cp)
}

describe('Final sign-off differential and restart checks', () => {
  test('a warm restart preserves all 96 distinct completion times in a ten-second live window', () => engines((a, b, file) => {
    const rows = Array.from({ length: 96 }, (_, i) => {
      const end = now - (95 - i) * 100
      return req(end - 100) + usage('m' + i, i < 32 ? 40 : 10, end)
    })
    fs.writeFileSync(file, rows.join(''))
    const before = poll(a, file)
    assert.equal(before.live, 200)
    resume(a, b)
    assert.equal(poll(b, file).live, before.live)
  }))

  test('a Claude content block extended after restart contributes to the same rate step as uninterrupted tailing', () => engines((a, b, file) => {
    fs.writeFileSync(file, req(now - 3000) + usage('m', 20, now - 2000))
    poll(a, file)
    resume(a, b)
    fs.appendFileSync(file, usage('m', 50, now - 1000))
    const live = poll(a, file), restored = poll(b, file)
    assert.deepEqual([live.b[3], live.tps], [50, 25])
    assert.deepEqual([restored.b[3], restored.tps, restored.live], [live.b[3], live.tps, live.live])
  }))

  test('the previous checkpoints.v1 turn shape keeps its idle speed across an upgrade', () => engines((a, b, file) => {
    const end = now - 300_000
    fs.writeFileSync(file, req(end - 2000) + usage('m', 240, end))
    const original = poll(a, file)
    assert.equal(original.tps, 120)
    resume(a, b, cp => {
      cp.turn = [240, 2000, end]
      delete cp.window
      delete cp.steps
      delete cp.turnTps
    })
    const upgraded = poll(b, file)
    assert.deepEqual([upgraded.b[3], upgraded.mode, upgraded.tps, upgraded.peak],
      [240, 'LAST_TURN', 120, 120])
  }))

  test('IDs-only checkpoints rebuild the counted maximum across a nine-MiB tool result', () => engines((a, b, file) => {
    fs.writeFileSync(file, usage('m', 30, now - 4000) + json({ tool: 'v'.repeat(9 * 1024 * 1024) }))
    assert.equal(poll(a, file).b[3], 30)
    resume(a, b, cp => { delete cp.lastMsgs; cp.lastMsgIds = ['m'] })
    fs.appendFileSync(file, usage('m', 35, now))
    assert.equal(poll(b, file).b[3], 35)
  }))

  test('an amended Claude event with an invalid explicit end is excluded from the latest turn', () => engines((a, _b, file) => {
    fs.writeFileSync(file, req(now - 3000) + usage('m', 250, now - 1000) + usage('m', 350, now + 3000))
    const s = poll(a, file)
    assert.deepEqual([s.b[3], s.live, s.tps, s.peak], [350, 0, null, null])
  }))

  test('distinct timestamps in a dense active window agree with the raw event-time reference', () => {
    const state = new StreamRates()
    const records = Array.from({ length: 9000 }, (_, i) => step(now - 8999 + i, i < 3000 ? 8 : 2, 1))
    for (const e of records) state.add(e, now, 0)
    const expected = reference([records]).live
    assert.equal(expected, 4000)
    assert.equal(computeStreamRates([state], now, 0, null).live, expected)
  })

  test('an intervening subagent keeps an earlier parent step inside the current workspace turn', () => {
    const minute = 60_000
    const records = [[step(now - 10 * minute, 400), step(now, 40)], [step(now - 6 * minute, 40), step(now - 3 * minute, 40)]]
    const states = records.map(events => {
      const s = new StreamRates()
      for (const e of events) s.add(e, now, 0)
      return s
    })
    const expected = reference(records).lastTurnTps
    assert.equal(expected, 130)
    assert.equal(computeStreamRates(states, now, 0, null).lastTurnTps, expected)
  })

  test('historical backfill cannot replace the newest 24 completed steps of the idle sparkline', () => {
    const s = new StreamRates()
    const tail = Array.from({ length: 32 }, (_, i) => step(now - 180_000 + i * 1000, i + 1))
    const backfill = Array.from({ length: 40 }, (_, i) => step(now - 250_000 + i * 1000, 50))
    for (const e of tail) s.add(e, now, 0)
    for (const e of backfill) s.add(e, now, 1)
    const expected = reference([[...backfill, ...tail]])
    const got = computeStreamRates([s], now, 0, null)
    assert.equal(expected.sparkKind, 'turn-steps')
    assert.deepEqual([got.sparkKind, got.spark], [expected.sparkKind, expected.spark])
  })

  test('a needle near the end of a growing valid record yields while finding its start', () => {
    const prefix = '{"pad":"' + 'v'.repeat(3 * 1024 * 1024)
    const data = Buffer.from(prefix + '","usage":{"input_tokens":1}}\n')
    const sc = new NeedleScanner(['"usage":{"input_tokens":'], 256 * 1024)
    const c = newCursor()
    let ticks = 0, available = prefix.length
    const read = (b: Buffer, off: number, len: number, pos: number) => {
      ticks++
      return data.copy(b, off, pos, Math.min(pos + len, available))
    }
    sc.scan(read, c, available, () => assert.fail('unterminated line'))
    available = data.length
    ticks = 0
    let hits = 0
    const timer = mock.method(performance, 'now', () => ticks)
    try {
      sc.scan(read, c, available, () => { hits++ }, 8 * 1024 * 1024, 5)
      const first = ticks
      sc.scan(read, c, available, () => { hits++ })
      assert.equal(hits, 1)
      assert.ok(first <= 6, first + ' one-ms positioned reads in one slice')
    } finally { timer.mock.restore() }
  })

  test('a previously indexed Codex day releases removed files after seven newer days appear', () => engines((e) => {
    const root = e.store.roots.codexSessions[0]
    const dir = path.join(root, '2026', '12', '01')
    fs.mkdirSync(dir, { recursive: true })
    const parent = 'aaaaaaaa-0000-0000-0000-000000000001'
    const id = 'aaaaaaaa-0000-0000-0000-000000000002'
    const file = path.join(dir, 'rollout-' + id + '.jsonl')
    fs.writeFileSync(file, json({ type: 'session_meta', payload: { id, parent_thread_id: parent } }))
    const index = new CodexIndex(e.store.roots)
    index.refresh(now)
    assert.deepEqual(index.subagents(parent), [file])
    fs.unlinkSync(file)
    for (let day = 2; day <= 8; day++) fs.mkdirSync(path.join(root, '2026', '12', '0' + day))
    index.refresh(now + 11_000)
    assert.deepEqual([index.find(id, now + 11_000), index.subagents(parent).length], [null, 0])
  }))

  test('a listed child row and its selected totals agree when Host history lags local usage', () => engines((e, _b, file) => {
    fs.writeFileSync(file, json({ type: 'event_msg', timestamp: stamp(now), payload: {
      type: 'token_count', info: { total_token_usage: { output_tokens: 120 }, last_token_usage: { output_tokens: 120 } }
    } }))
    const w = e.workspace('w')
    w.files.add(file)
    w.sessions.push({ sessionId: 'child', agent: 'codex', title: 'child', totalTokens: 90, running: false, updatedAt: now })
    e.store.poll(e.store.track(file, 'codex', 'child', 'parent'), now)
    const s = e.snapshot('w', 'child', 1)
    assert.equal(s.g, 120)
    assert.equal(s.sessions.find(row => row.id === 'child')?.g, s.g)
  }))

  test('a duplicated Codex cumulative event across attach contributes its rate step exactly once', () => engines((sequential, split, file) => {
    const row = json({ type: 'event_msg', timestamp: stamp(now - 1000), payload: {
      type: 'token_count', info: { total_token_usage: { output_tokens: 100 }, last_token_usage: { output_tokens: 60 } }
    } })
    function read(e: Engine, p: string, gap: string) {
      fs.writeFileSync(p, row + gap + row)
      e.workspace('w').files.add(p)
      e.store.poll(e.store.track(p, 'codex', 's', null), now)
      assert.equal(e.store.backfilling, !!gap)
      while (e.store.backfilling) e.store.backfillStep(now)
      const s = e.snapshot('w', 'all', 1)
      return [s.b[3], s.live]
    }
    const baseline = read(sequential, file, '')
    assert.deepEqual(baseline, [100, 60])
    assert.deepEqual(read(split, file + '.large', json({ tool: 'v'.repeat(700 * 1024) })), baseline)
  }))

  test('the same 17 Claude messages replayed across attach match a sequential delta-on-max scan', () => engines((sequential, split, file) => {
    const block = Array.from({ length: 17 }, (_, i) => usage('m' + i, 10, now - 1000)).join('')
    fs.writeFileSync(file, block + block)
    assert.equal(poll(sequential, file).b[3], 170)
    fs.writeFileSync(file + '.large', block + json({ tool: 'v'.repeat(700 * 1024) }) + block)
    assert.equal(poll(split, file + '.large').b[3], 170)
  }))
})
