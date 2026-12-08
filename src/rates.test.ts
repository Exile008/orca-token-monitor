import { assert, describe, test } from 'orca/testing'
import { ClaudeParser } from './adapters/claude.ts'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Engine } from './engine.ts'
import { defaultRoots } from './resolver.ts'
import { computeRates, isRateValid, sparkline, stepPeakRate, streamSpeed, type RateEvent } from './rates.ts'

const now = 2_000_000_000
const step = (start: number, end: number, out: number, coarse = false): RateEvent => ({ tStartMs: now + start, tEndMs: now + end, out, coarse })
const rate = (lists: RateEvent[][], at = now, working = 1) =>
  computeRates({ streams: lists.map(events => ({ events })), nowMs: at, workingCount: working, workingSinceMs: working ? now - 15_000 : null })

describe('Event time and turn transitions', () => {
  test('two million historical output tokens give zero live throughput at cold attach', () => {
    const history = Array.from({ length: 200 }, (_, i) => step(-1_000_000 + i * 3000, -997_000 + i * 3000, 10_000))
    assert.equal(history.reduce((sum, e) => sum + e.out, 0), 2_000_000)
    const r = rate([history], now, 0)
    assert.equal(r.live, 0)
    assert.equal(r.mode, 'LAST_TURN')
    assert.equal(r.peak, 10_000 / 3)
    assert.equal(streamSpeed(history, now), null)
  })
  test('wall-clock sum includes parent and overlapping children with one shared denominator', () => {
    assert.equal(rate([[step(-10_000, -2000, 300)], [step(-9000, -1000, 210)], [step(-9000, 0, 90)]]).live, 60)
    assert.equal(rate([[step(-3000, 0, 600)]]).live, 200)
    assert.equal(rate([[step(-20_000, -10_001, 9999)]]).live, 0)
  })
  test('every event in a busy ten-second window contributes after more than 96 completions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-window-'))
    const e = new Engine({ call: async () => ({}) }, defaultRoots({ HOME: dir, ORCA_USER_DATA_PATH: dir }), () => now)
    try {
      const events: string[] = []
      for (let i = 0; i < 120; i++) {
        const end = now - 9000 + i * 70
        events.push(JSON.stringify({ type: 'api-request', timestamp: new Date(end - 1000).toISOString() }),
          JSON.stringify({ type: 'assistant', timestamp: new Date(end).toISOString(), message: { id: 'm' + i, usage: { input_tokens: 1, output_tokens: 10 } } }))
      }
      const p = path.join(dir, 'busy.jsonl')
      fs.writeFileSync(p, events.join('\n') + '\n')
      e.workspace('w').files.add(p)
      e.store.poll(e.store.track(p, 'claude', 's', null), now)
      const s = e.snapshot('w', 'all', 1)
      assert.equal(s.b[3], 1200)
      assert.equal(s.live, 1200 / 10)
    } finally { e.store.pause(); fs.rmSync(dir, { recursive: true, force: true }) }
  })
  test('holds last step through 45 s of generation, then freezes the idle turn', () => {
    const steps = [[step(-4000, 0, 600)]]
    assert.equal(rate(steps).tps, 150)
    const held = rate(steps, now + 45_000)
    assert.equal(held.live, 0)
    assert.equal(held.mode, 'LIVE')
    assert.equal(held.tps, 150)
    assert.equal(held.generatingSinceMs, now)
    for (const after of [45_000, 600_000]) {
      const idle = rate(steps, now + after, 0)
      assert.equal(idle.mode, 'LAST_TURN')
      assert.equal(idle.lastTurnTps, 150)
      assert.equal(idle.generatingSinceMs, null)
    }
  })
  test('working → waiting/done switches to LAST_TURN immediately after completion', () => {
    const e = [[step(-3000, 0, 600)]]
    assert.equal(rate(e).mode, 'LIVE')
    const idle = rate(e, now + 1000, 0)
    assert.equal(idle.mode, 'LAST_TURN')
    assert.equal(idle.tps, 200)
  })
  test('idle turn ratio includes parallel streams participating in the same turn', () => {
    const result = rate([[step(-6000, -2000, 600)], [step(-4000, 0, 200)]], now + 45_000, 0)
    assert.equal(result.lastTurnTps, 800 / 8)
  })
  test('noise floors inclusive at 200 out and two seconds; coarse steps excluded from peak', () => {
    assert.equal(stepPeakRate(step(-2000, 0, 200), now), 100)
    for (const e of [step(-2000, 0, 199), step(-1999, 0, 900), step(-2000, 0, 900, true)]) {
      assert.equal(stepPeakRate(e, now), null)
    }
  })
  test('invalid timestamps excluded from windows, peak, idle rate and sparkline', () => {
    const bad = [step(-100, -101, 500), step(-2000, 2001, 500), step(-600_001, 0, 500), step(NaN, 0, 500), step(0, Infinity, 500)]
    for (const e of bad) {
      assert.equal(isRateValid(e, now), false)
      assert.equal(streamSpeed([e], now), null)
      const r = rate([[e]], now, 0)
      assert.deepEqual([r.live, r.peak, r.lastTurnTps, r.mode, r.sparkKind], [0, null, null, 'IDLE', 'none'])
    }
    assert.ok(isRateValid(step(-600_000, 0, 500), now))
    assert.ok(isRateValid(step(0, 2000, 500), now))
  })
  test('future end retained in adapter totals but excluded from live and peak', () => {
    const events: RateEvent[] = []
    const parser = new ClaudeParser({ phase: 'tail', ownerId: 1, sink: { push: e => events.push(e) } })
    for (const line of [
      { type: 'api-request', timestamp: new Date(now - 1000).toISOString() },
      { type: 'assistant', timestamp: new Date(now + 2001).toISOString(), message: { id: 'm', usage: { input_tokens: 10, output_tokens: 900 } } }
    ]) {
      const b = Buffer.from(JSON.stringify(line))
      parser.onLine(b, 0, b.length)
    }
    assert.equal(parser.totals().out, 900)
    assert.deepEqual([rate([events]).live, rate([events]).peak], [0, null])
  })
  for (const start of [now + 1, now - 600_001]) {
    test('invalid explicit Claude request interval (' + (now - start) + ' ms) contributes tokens only', () => {
      const events: RateEvent[] = []
      const p = new ClaudeParser({ phase: 'tail', ownerId: 1, sink: { push: e => events.push(e) } })
      for (const obj of [
        { type: 'api-request', timestamp: new Date(start).toISOString() },
        { type: 'assistant', timestamp: new Date(now).toISOString(), message: { id: 'a', usage: { input_tokens: 1, output_tokens: 350 } } }
      ]) {
        const b = Buffer.from(JSON.stringify(obj))
        p.onLine(b, 0, b.length)
      }
      assert.equal(p.totals().out, 350)
      const r = rate([events])
      assert.deepEqual([r.live, r.peak, streamSpeed(events, now)], [0, null, null])
    })
  }
  test('24 five-second buckets: edge inclusion, alignment, linear intensity and idle history', () => {
    const list = [step(-121_000, -119_999, 70), step(-117_000, -115_000, 30), step(-1000, 0, 70)]
    assert.equal(sparkline([list], now).spark, '█▄' + '▁'.repeat(21) + '█')
    const idle = sparkline([list], now + 121_000)
    assert.equal(idle.kind, 'turn-steps')
    assert.equal([...idle.spark].length, 24)
    assert.match(idle.spark, /^[▁▂▃▄▅▆▇█]{24}$/u)
    assert.ok(['', '▁'.repeat(24)].includes(sparkline([], now).spark))
  })
})

