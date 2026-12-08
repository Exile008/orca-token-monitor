import { assert, describe, test } from 'orca/testing'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { claudeAdapter } from './adapters/claude.ts'
import { defaultRoots, fileDegraded, fileTotals, FileStore } from './resolver.ts'
import { LIVE_CHUNK_BYTES as CHUNK, MAX_LINE_BYTES, NeedleScanner, newCursor, type ReadAt } from './scanner.ts'

const needles = [...claudeAdapter.needles, '"type":"token_count"']
const reader = (bytes: Buffer): ReadAt => (dst, off, len, pos) => bytes.copy(dst, off, pos, Math.min(bytes.length, pos + len))
const usage = (out: number) => JSON.stringify({ type: 'assistant', message: { id: 'a', usage: { input_tokens: 1, output_tokens: out } } })
const ignored = (pad: number) => JSON.stringify({ tool: 'x'.repeat(pad) }) + '\n'

function scan(bytes: Buffer) {
  const hits: string[] = []
  const cursor = newCursor()
  const result = new NeedleScanner(needles).scan(reader(bytes), cursor, bytes.length, (b, s, e) => hits.push(b.toString('utf8', s, e)))
  return { hits, cursor, result }
}

function withStore(run: (s: FileStore, p: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-scanner-'))
  const roots = defaultRoots({ HOME: dir, ORCA_USER_DATA_PATH: dir })
  const store = new FileStore({ roots })
  try { run(store, path.join(dir, 's.jsonl')) }
  finally { store.pause(); fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('Raw UTF-8 scanner', () => {
  for (const symbol of ['🚀', '漢', '𠀋']) {
    test('every interior byte split of ' + symbol + ' at 64 KiB', () => {
      for (let i = 1; i < Buffer.byteLength(symbol); i++) {
        const line = JSON.stringify({ pad: 'x'.repeat(CHUNK - 8 - i) + symbol, usage: { input_tokens: 3 } })
        const bytes = Buffer.from(line + '\n')
        assert.equal(bytes.indexOf(Buffer.from(symbol)) + i, CHUNK)
        const { hits } = scan(bytes)
        assert.deepEqual(hits, [line])
        assert.ok(!hits[0].includes('\uFFFD'))
        assert.equal(JSON.parse(hits[0]).pad.endsWith(symbol), true)
      }
    })
  }
  for (const [line, needle] of [[usage(3), needles[0]], ['{"type":"api-request","id":1}', needles[1]], ['{"type":"token_count"}', needles[2]]]) {
    test('all split positions for ' + needle, () => {
      for (let i = 1; i < needle.length; i++) {
        const prefix = ignored(CHUNK - ignored(0).length - line.indexOf(needle) - i)
        assert.equal(Buffer.byteLength(prefix) + line.indexOf(needle) + i, CHUNK)
        const { hits } = scan(Buffer.from(prefix + line + '\n'))
        assert.deepEqual(hits, [line])
      }
    })
  }
  test('1.5 MiB ignored record followed by intact 220 KiB matched record', () => {
    const line = JSON.stringify({ text: 'a'.repeat(220 * 1024), usage: { input_tokens: 1 } })
    const data = Buffer.from(ignored(1536 * 1024) + line + '\n' + usage(9) + '\n')
    const { hits, cursor, result } = scan(data)
    assert.deepEqual(hits, [line, usage(9)])
    assert.equal(result.skippedOversize, 0)
    assert.equal(cursor.committed, data.length)
  })
  test('4 MiB inclusive cutoff, skip counter and visible degraded flag', () => withStore((store, p) => {
    const head = '{"usage":{"input_tokens":0},"pad":"'
    const end = '"}'
    const line = head + 'x'.repeat(MAX_LINE_BYTES - head.length - end.length) + end
    assert.equal(scan(Buffer.from(line + '\n')).result.lines, 1)
    fs.writeFileSync(p, line.slice(0, -2) + 'x"}\n' + usage(12) + '\n')
    const f = store.track(p, 'claude', 's', null)
    store.poll(f, Date.now())
    while (store.backfilling) store.backfillStep(Date.now())
    assert.equal(f.skippedOversize, 1)
    assert.equal(fileDegraded(f), true)
    assert.equal(fileTotals(f).out, 12)
  }))
  test('slow writer preserves commit point, bounded rereads, exactly one final emission', () => {
    const first = usage(9) + '\n'
    const line = JSON.stringify({ pad: 'z'.repeat(200_000), usage: { input_tokens: 1 }, tail: 'x'.repeat(1000) })
    const data = Buffer.from(first + line + '\n')
    const sc = new NeedleScanner(needles)
    const cur = newCursor()
    const hits: string[] = []
    const sink = (b: Buffer, s: number, e: number) => hits.push(b.toString('utf8', s, e))
    let previous = first.length
    sc.scan(reader(data), cur, previous, sink)
    for (let end = previous + 257; previous < data.length - 1; end += 257) {
      const limit = Math.min(end, data.length - 1)
      const wasPending = cur.pendingStart >= 0
      const result = sc.scan(reader(data), cur, limit, sink)
      assert.equal(cur.committed, first.length)
      assert.ok(cur.searchedUpTo >= limit - sc.maxNeedle)
      // The first hit may seek backwards once to locate the beginning of this long line.
      if (wasPending || cur.pendingStart < 0) assert.ok(result.bytesRead <= limit - previous + 2 * sc.maxNeedle)
      assert.equal(hits.length, 1)
      previous = limit
    }
    sc.scan(reader(data), cur, data.length, sink)
    sc.scan(reader(data), cur, data.length, sink)
    assert.deepEqual(hits, [first.trimEnd(), line])
    assert.equal(cur.committed, data.length)
  })
  test('one backfill slice cannot scan an entire 24 MiB oversized matched record', () => {
    const data = Buffer.from('{"usage":{"input_tokens":1},"p":"' + 'a'.repeat(24 * 1024 * 1024) + '"}\n')
    const sc = new NeedleScanner(needles, 256 * 1024)
    const cur = newCursor()
    const budget = 8 * 1024 * 1024
    const result = sc.scan(reader(data), cur, data.length, () => assert.fail('oversized line emitted'), budget)
    // One physical chunk of overshoot is allowed for normal chunk alignment.
    assert.ok(result.bytesRead <= budget + 256 * 1024, result.bytesRead + ' bytes in one slice')
  })
  for (const cause of ['truncate', 'inode', 'head digest']) {
    test('replaces old totals after ' + cause, () => withStore((store, p) => {
      fs.writeFileSync(p, ignored(200) + usage(100) + '\n')
      const f = store.track(p, 'claude', 's', null)
      store.poll(f, 100)
      assert.equal(fileTotals(f).out, 100)
      const next = cause === 'truncate' ? '' : ignored(200).replace(/x/g, 'y')
      if (cause === 'inode') fs.renameSync(p, p + '.old')
      fs.writeFileSync(p, next + usage(9) + '\n')
      store.poll(f, cause === 'truncate' ? 110 : 10_200)
      assert.equal(fileTotals(f).out, 9)
      assert.equal(cause === 'truncate' ? store.stats.truncations : store.stats.rotations, 1)
      assert.equal(f.cursor.committed, fs.statSync(p).size)
    }))
  }
  test('head digest rotation still works when a file was first opened below 64 bytes', () => withStore((store, p) => {
    fs.writeFileSync(p, ignored(2))
    const f = store.track(p, 'claude', 's', null)
    store.poll(f, 100)
    fs.appendFileSync(p, usage(19) + '\n')
    store.poll(f, 10_200)
    assert.equal(fileTotals(f).out, 19)
    const before = fs.statSync(p)
    fs.writeFileSync(p, ignored(2).replace('xx', 'yy') + usage(75) + '\n')
    assert.equal(fs.statSync(p).size, before.size)
    assert.equal(fs.statSync(p).ino, before.ino)
    store.poll(f, 20_300)
    assert.equal(fileTotals(f).out, 75)
  }))
})

