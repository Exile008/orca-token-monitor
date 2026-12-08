// Differential invariants: a restart, a split attach/backfill or a legacy checkpoint must produce
// the same totals and rates as one uninterrupted sequential read of the same bytes.

import { assert, describe, test } from 'orca/testing'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Engine } from './engine.ts'
import { defaultRoots, type Roots } from './resolver.ts'

const base = Date.UTC(2026, 11, 8, 12)
const MIN = 60_000
const row = (o: unknown) => JSON.stringify(o) + '\n'
const at = (t: number) => new Date(t).toISOString()
const request = (t: number) => row({ type: 'api-request', timestamp: at(t) })
const msg = (id: string, out: number, t: number) => row({ type: 'assistant', timestamp: at(t), message: { id, usage: { input_tokens: 1, output_tokens: out } } })
const usage = (id: string, out: number, t: number, dur = 1000) => request(t - dur) + msg(id, out, t)
const other = (n: number) => row({ tool: 'x'.repeat(n) })

type Stats = { out: number; live: number; last: number | null; peak: number | null }

function lab(run: (h: Lab) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-diff-'))
  const roots = defaultRoots({ HOME: dir, ORCA_USER_DATA_PATH: dir })
  const h = new Lab(dir, roots)
  try {
    run(h)
  } finally {
    for (const e of h.engines) e.store.pause()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

class Lab {
  readonly engines: Engine[] = []
  readonly cpu: number[] = []
  constructor(
    readonly dir: string,
    readonly roots: Roots
  ) {}
  engine(): Engine {
    const e = new Engine({ call: async () => ({}) }, this.roots, () => base)
    this.engines.push(e)
    return e
  }
  save(name: string, data: string) {
    fs.writeFileSync(path.join(this.dir, name), data)
  }
  add(name: string, data: string) {
    fs.appendFileSync(path.join(this.dir, name), data)
  }
  read(e: Engine, name: string) {
    const p = path.join(this.dir, name)
    e.workspace('w').files.add(p)
    e.store.poll(e.store.track(p, 'claude', name, null), base)
  }
  finish(e: Engine): number[] {
    const times: number[] = []
    while (e.store.backfilling) {
      assert.ok(times.length < 500, 'backfill did not converge')
      const t = performance.now()
      const c = process.cpuUsage()
      e.store.backfillStep(base)
      const cpu = process.cpuUsage(c)
      times.push(performance.now() - t)
      this.cpu.push((cpu.user + cpu.system) / 1000)
    }
    return times
  }
  stats(e: Engine): Stats {
    const s = e.snapshot('w', 'all', 1)
    return { out: s.b[3], live: s.live, last: s.tps, peak: s.peak }
  }
  resume(a: Engine, names: string[]): Engine {
    const cps = JSON.parse(JSON.stringify(a.store.checkpointList()))
    const b = this.engine()
    for (const cp of cps) b.store.checkpoints.set(cp.path, cp)
    for (const n of names) this.read(b, n)
    return b
  }
}

describe('Differential: restart and split reads equal a sequential read', () => {
  test('IDs-only checkpoint recovers the per-bucket maximum, near smaller block and far larger one', () =>
    lab((h) => {
      const k = h.engine(),
        l = h.engine()
      h.save('ids', usage('repeated', 80, base - 4500))
      h.read(k, 'ids')
      h.add('ids', other(720 * 1024) + msg('repeated', 20, base - 3000))
      h.read(k, 'ids')
      const legacy = JSON.parse(JSON.stringify(k.store.checkpointList()[0]))
      assert.deepEqual([legacy.buckets[3], legacy.lastMsgIds], [80, ['repeated']])
      delete legacy.lastMsgs
      l.store.checkpoints.set(legacy.path, legacy)
      h.add('ids', msg('repeated', 90, base - 2000))
      h.read(k, 'ids')
      h.read(l, 'ids')
      assert.equal(h.stats(k).out, 90)
      assert.equal(h.stats(l).out, 90)
    }))

  test('one Claude request split across the attach point matches the sequential read', () =>
    lab((h) => {
      const first = request(base - 6000) + msg('same', 200, base - 4000)
      const second = msg('same', 400, base - 2000)
      const s = h.engine(),
        t = h.engine()
      h.save('tiny', first + second)
      h.read(s, 'tiny')
      h.save('split', first + other(720 * 1024) + second)
      h.read(t, 'split')
      assert.ok(t.store.backfilling)
      h.finish(t)
      assert.deepEqual(h.stats(s), { out: 400, live: 66.7, last: 100, peak: 100 })
      assert.deepEqual(h.stats(t), h.stats(s))
    }))

  test('a cross-stream turn built from several segments survives a restart', () =>
    lab((h) => {
      const a = h.engine(),
        names = ['parent', 'child']
      h.save('parent', usage('p1', 400, base - 10 * MIN) + usage('p2', 40, base))
      h.save('child', usage('c1', 40, base - 6 * MIN) + usage('c2', 40, base - 3 * MIN))
      for (const n of names) h.read(a, n)
      assert.equal(h.stats(a).last, 130)
      assert.deepEqual(h.stats(h.resume(a, names)), h.stats(a))
    }))

  test('1,400 completions in a 7 s window restore their exact live rate from a compact checkpoint', () =>
    lab((h) => {
      const z = h.engine()
      const rows: string[] = []
      for (let i = 0; i < 1400; i++) rows.push(usage('id' + i, i < 376 ? 40 : 10, base - (1399 - i) * 5, 5))
      h.save('dense', rows.join(''))
      h.read(z, 'dense')
      h.finish(z)
      const full = h.stats(z)
      assert.equal(full.live, 3611.4)
      const cp = z.store.checkpointList()[0]
      assert.ok(Buffer.byteLength(JSON.stringify(cp)) < 4096, Buffer.byteLength(JSON.stringify(cp)) + ' B checkpoint')
      assert.deepEqual(h.stats(h.resume(z, ['dense'])), full)
    }))

  test('every backfill slice, including the tail replay after a large append, stays within 8 ms', () =>
    lab((h) => {
      // The first run warms the code paths; then up to three measured runs. Each slice is judged by
      // min(wall clock, process CPU): the runner executes test files in parallel, so wall time alone
      // also counts preemption, and process CPU alone counts parallel GC threads. A slice that
      // ignores its budget exceeds 8 ms on every run; a run disturbed by a GC pause is retried.
      const failures: string[] = []
      for (let run = 0; run < 4; run++) {
        h.cpu.length = 0
        const name = 'queued' + run
        const e = h.engine()
        h.save(name, other(10 * 1024 * 1024) + usage('old', 1, base - 20_000))
        h.read(e, name)
        assert.ok(e.store.backfilling)
        h.add(name, Array.from({ length: 16_000 }, (_, i) => msg('r' + i, 2, base - 3000 + (i % 3000))).join(''))
        h.read(e, name)
        const times = h.finish(e)
        assert.equal(h.stats(e).out, 32_001)
        assert.ok(times.length > 2, 'history and replay ran in several slices')
        e.store.pause()
        if (run === 0) continue
        const own = times.map((t, i) => Math.min(t, h.cpu[i]))
        if (Math.max(...own) <= 8) return
        failures.push('slice ms ' + times.map((t) => t.toFixed(2)).join(',') + ' cpu ' + h.cpu.map((t) => t.toFixed(2)).join(','))
      }
      assert.fail('every measured run had a slice over 8 ms: ' + failures.join(' | '))
    }))

  test('an amendable step saved at 200 tok/s and amended after restart to 100 tok/s has peak 100', () =>
    lab((h) => {
      const x = h.engine()
      h.save('amend', request(base - 6000) + msg('m', 400, base - 4000))
      h.read(x, 'amend')
      const y = h.resume(x, ['amend'])
      h.add('amend', msg('m', 500, base - 1000))
      h.read(x, 'amend')
      h.read(y, 'amend')
      assert.equal(h.stats(x).peak, 100)
      assert.deepEqual(h.stats(y), h.stats(x))
    }))
})
