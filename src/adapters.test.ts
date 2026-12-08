import { assert, describe, test } from 'orca/testing'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { AgyIndex, AntigravityParser, conversationsForWorkspace } from './adapters/antigravity.ts'
import { claudeSlug, ClaudeParser } from './adapters/claude.ts'
import { CodexParser } from './adapters/codex.ts'
import { DedupeGuard, grossTotal, toTuple, type StreamParser, type UsageEvent } from './adapters/types.ts'
import { CodexIndex, defaultRoots, fileTotals, FileStore, parseCheckpoints, type Roots } from './resolver.ts'
import { Engine } from './engine.ts'

const clock = Date.UTC(2026, 11, 8, 12)
const stamp = (ms = 0) => new Date(clock + ms).toISOString()
const message = (id: string, out: number, ms = 0) => ({
  type: 'assistant', timestamp: stamp(ms), message: { id, model: 'claude', usage: { input_tokens: 5, cache_read_input_tokens: 25,
    cache_creation_input_tokens: 3, output_tokens: out, output_tokens_details: { thinking_tokens: 2 } } }
})
const raw = (i: number, c: number, o: number) => ({
  input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: 2, output_tokens: o, reasoning_output_tokens: 1, total_tokens: i + o
})
const codex = (total: ReturnType<typeof raw>, last = total, ms = 0) => ({
  type: 'event_msg', timestamp: stamp(ms), payload: { type: 'token_count', info: {
    total_token_usage: total, last_token_usage: last, model_context_window: 32_000
  }, rate_limits: { primary: { used_percent: 42 } } }
})
const planner = (index: number, out: number) => ({
  step_index: index, type: 'PLANNER_RESPONSE', model: 'gemini', created_at: stamp(), input_tokens: 2354, cache_read_tokens: 49035, output_tokens: out
})
function feed(p: StreamParser, ...records: unknown[]) {
  for (const obj of records) {
    const b = Buffer.from(JSON.stringify(obj))
    p.onLine(b, 0, b.length, 0)
  }
}
function write(p: string, ...records: unknown[]) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, records.map(r => JSON.stringify(r)).join('\n') + '\n')
}
async function fixture(fn: (roots: Roots, ws: string) => void | Promise<void>) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-adapters-'))
  const ws = path.join(tmp, '项目 a')
  fs.mkdirSync(ws)
  try { await fn(defaultRoots({ HOME: tmp, ORCA_USER_DATA_PATH: path.join(tmp, 'orca') }), ws) }
  finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}
function engineFor(roots: Roots, ws: string, agent: string, sid: string, totalTokens = 0) {
  const host = { async call(method: string) {
    if (method === 'workspace.list') return { workspaces: [{ id: 'w', path: ws, hostId: null }] }
    if (method === 'agents.list') return { agents: [{ agent, sessionId: sid, state: 'working', stateStartedAt: clock - 2000 }] }
    if (method === 'agent.listSessions') return { sessions: [{ agent, sessionId: sid, totalTokens, updatedAt: clock, title: 'From Host API' }] }
    throw Error(method)
  } }
  return new Engine(host, roots, () => clock)
}

describe('Canonical adapters and workspace discovery', () => {
  test('Claude five blocks in two messages: 2.5× naive overcount, per-bucket maxima and tool result ignored', () => {
    const events: UsageEvent[] = []
    const p = new ClaudeParser({ phase: 'tail', sink: { push: e => events.push(e) }, ownerId: 1 })
    const rows = ['a', 'a', 'b', 'b', 'b'].map(id => message(id, 40))
    feed(p, ...rows, { type: 'user', toolUseResult: { usage: rows[0].message.usage } })
    assert.equal(rows.reduce((n, r) => n + r.message.usage.output_tokens, 0), p.totals().out * 2.5)
    feed(p, message('b', 30), message('b', 50))
    assert.deepEqual(toTuple(p.totals()), [10, 50, 6, 90, 4])
    assert.equal(grossTotal(p.totals()), 156)
    assert.equal(events.length, 2)
    assert.equal(events[1].out, 50)
  })
  test('Claude request timestamp pairs once and missing request is coarse', () => {
    const events: UsageEvent[] = []
    const p = new ClaudeParser({ phase: 'tail', sink: { push: e => events.push(e) }, ownerId: 1 })
    feed(p, { type: 'api-request', timestamp: stamp(-2500) }, message('x', 200), message('y', 210, 3000))
    assert.deepEqual(events, [
      { tStartMs: clock - 2500, tEndMs: clock, out: 200, coarse: false },
      { tStartMs: clock, tEndMs: clock + 3000, out: 210, coarse: true }
    ])
  })
  test('Claude workspace fork shares historical IDs but counts independent subsequent messages', () => {
    const guard = new DedupeGuard()
    const make = (ownerId: number) => new ClaudeParser({ phase: 'tail', sink: { push() {} }, ownerId, guard })
    const a = make(1), b = make(2)
    feed(a, message('fork', 50))
    feed(b, message('fork', 50), message('new', 35))
    assert.equal(a.totals().out + b.totals().out, 85)
  })
  test('independently selected workspaces each retain their own copy of a historical Claude message', () => fixture((roots, ws) => {
    const e = engineFor(roots, ws, 'claude', 'unused')
    try {
      for (const id of ['a', 'b']) {
        const p = path.join(roots.claudeProjects, id, id + '.jsonl')
        write(p, message('shared-before-fork', 55))
        const w = e.workspace(id)
        w.files.add(p)
        e.store.poll(e.store.track(p, 'claude', id, null), clock)
      }
      assert.deepEqual(['a', 'b'].map(id => e.snapshot(id, 'all', 1).b[3]), [55, 55])
    } finally { e.store.pause() }
  }))
  test('Claude durable checkpoint offsets and last eight IDs survive a fresh FileStore', () => fixture((roots) => {
    const p = path.join(roots.claudeProjects, 'd', 's.jsonl')
    write(p, ...Array.from({ length: 12 }, (_, i) => message('m' + i, 100)))
    const first = new FileStore({ roots })
    const second = new FileStore({ roots })
    try {
      first.poll(first.track(p, 'claude', 's', null), clock)
      const cps = first.checkpointList()
      assert.deepEqual(cps[0].lastMsgIds, Array.from({ length: 8 }, (_, i) => 'm' + (i + 4)))
      second.checkpoints = parseCheckpoints(JSON.parse(JSON.stringify(cps)))
      fs.appendFileSync(p, JSON.stringify(message('m11', 110)) + '\n')
      const f = second.track(p, 'claude', 's', null)
      second.poll(f, clock)
      assert.deepEqual(toTuple(fileTotals(f)), [60, 300, 36, 1210, 24])
    } finally { first.pause(); second.pause() }
  }))
  test('documented lastMsgIds-only checkpoint suppresses an unchanged repeated content block', () => fixture(roots => {
    const p = path.join(roots.claudeProjects, 'd', 'legacy.jsonl')
    write(p, message('m', 100))
    const first = new FileStore({ roots }), resumed = new FileStore({ roots })
    try {
      first.poll(first.track(p, 'claude', 's', null), clock)
      const [cp] = first.checkpointList()
      const documented = { path: cp.path, ino: cp.ino, headHash: cp.headHash, offset: cp.offset, buckets: cp.buckets, lastMsgIds: ['m'] }
      resumed.checkpoints = parseCheckpoints([documented])
      fs.appendFileSync(p, JSON.stringify(message('m', 100)) + '\n')
      const f = resumed.track(p, 'claude', 's', null)
      resumed.poll(f, clock)
      assert.equal(fileTotals(f).out, 100)
    } finally { first.pause(); resumed.pause() }
  }))
  test('Claude discovers agent-*.jsonl children; unrelated filenames excluded from parent selection', () => fixture(async (roots, ws) => {
    const dir = path.join(roots.claudeProjects, claudeSlug(ws))
    write(path.join(dir, 'p.jsonl'), message('main', 30))
    for (const name of ['agent-1.jsonl', 'agent-2.jsonl', 'ignore.jsonl']) write(path.join(dir, 'p', 'subagents', name), message(name, 20))
    const e = engineFor(roots, ws, 'claude', 'p')
    try {
      const w = e.workspace('w')
      await e.discover(w); e.poll(w)
      const snap = e.snapshot('w', 'p', 1)
      assert.equal(snap.b[3], 70)
      assert.equal(snap.agents[0].subN, 2)
      assert.equal(w.files.size, 3)
    } finally { e.store.pause() }
  }))
  test('Codex inclusive input, clamps negatives, ignores duplicate/null, preserves model and quota', () => {
    const events: UsageEvent[] = []
    const p = new CodexParser({ phase: 'tail', ownerId: 1, sink: { push: e => events.push(e) } })
    feed(p, { type: 'turn_context', timestamp: stamp(-2000), payload: { model: 'gpt-test' } },
      { type: 'event_msg', payload: { type: 'token_count', info: null } },
      codex(raw(100, 75, 10)), codex(raw(100, 75, 10)))
    assert.deepEqual(toTuple(p.totals()), [25, 75, 2, 10, 1])
    assert.equal(events.length, 1)
    assert.deepEqual([p.model, p.contextTokens, p.contextWindow, p.rateLimitPct], ['gpt-test', 102, 32_000, 42])
    const clamp = new CodexParser({ phase: 'tail', ownerId: 2, sink: { push() {} } })
    feed(clamp, codex(raw(3, 8, 10)))
    assert.equal(clamp.totals().inFresh, 0)
  })
  test('26 discovered Claude children contribute to totals even when only four rows are displayed', () => fixture(async (roots, ws) => {
    const dir = path.join(roots.claudeProjects, claudeSlug(ws))
    write(path.join(dir, 'p.jsonl'), message('main', 1))
    for (let i = 0; i < 26; i++) write(path.join(dir, 'p', 'subagents', 'agent-' + i + '.jsonl'), message('child' + i, 1))
    const e = engineFor(roots, ws, 'claude', 'p')
    try {
      const w = e.workspace('w')
      await e.discover(w); e.poll(w)
      const s = e.snapshot('w', 'p', 1)
      assert.ok(e.store.pool.size <= 16)
      assert.deepEqual([s.b[3], s.agents[0].subN, s.agents[0].subs.length], [27, 26, 4])
    } finally { e.store.pause() }
  }))
  test('Codex reset uses last_token_usage even when new cumulative baseline is larger than the step', () => {
    const events: UsageEvent[] = []
    const p = new CodexParser({ phase: 'tail', ownerId: 1, sink: { push: e => events.push(e) } })
    feed(p, codex(raw(300, 100, 80)), codex(raw(40, 15, 25), raw(10, 2, 7), 1000),
      codex(raw(60, 20, 30), raw(20, 5, 5), 2000))
    assert.deepEqual(events.map(e => e.out), [80, 7, 5])
    assert.equal(p.totals().out, 92)
    assert.equal(p.totals().inFresh, 200 + 8 + 15)
  })
  test('Codex indexes session_meta parent_thread_id and rolls separate child file into selected parent', () => fixture(async (roots, ws) => {
    const parent = '11111111-2222-3333-4444-555555555555'
    const child = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const dir = path.join(roots.codexSessions[0], '2026', '12', '08')
    for (const [id, out] of [[parent, 10], [child, 20]] as const)
      write(path.join(dir, 'rollout-2026-12-08-' + id + '.jsonl'),
        { type: 'session_meta', payload: { id, ...(id === child ? { parent_thread_id: parent, session_id: parent } : {}) } }, codex(raw(100, 50, out)))
    const e = engineFor(roots, ws, 'codex', parent)
    try {
      await e.discover(e.workspace('w')); e.poll(e.workspace('w'))
      const s = e.snapshot('w', parent, 1)
      assert.equal(s.b[3], 30)
      assert.equal(s.agents[0].subN, 1)
    } finally { e.store.pause() }
  }))
  test('Codex child listed by host and by parent rollout contributes once to workspace gross', () => fixture(async (roots, ws) => {
    const parent = '00000000-0000-0000-0000-000000000001'
    const child = '00000000-0000-0000-0000-000000000002'
    for (const id of [parent, child]) {
      write(path.join(roots.codexSessions[0], '2026', '12', '08', 'rollout-' + id + '.jsonl'),
        { type: 'session_meta', payload: { id, ...(id === child ? { parent_thread_id: parent } : {}) } }, codex(raw(10, 2, 5)))
    }
    const e = engineFor(roots, ws, 'codex', parent)
    try {
      const w = e.workspace('w')
      await e.discover(w); e.poll(w)
      w.sessions.push({ sessionId: child, agent: 'codex', title: 'worker', totalTokens: 17, running: true, updatedAt: clock })
      const s = e.snapshot('w', 'all', 1)
      assert.deepEqual(s.b, [16, 4, 4, 10, 2])
      assert.equal(s.g, 34)
    } finally { e.store.pause() }
  }))
  test('Antigravity input stays fresh, integral step dedup, one-second floor and coarse speed', () => {
    const events: UsageEvent[] = []
    const p = new AntigravityParser({ phase: 'tail', ownerId: 1, sink: { push: e => events.push(e) } })
    feed(p, planner(3, 12), planner(3, 12), { step_index: 4, type: 'TOOL', created_at: stamp() })
    assert.deepEqual(toTuple(p.totals()), [2354, 49035, 0, 12, 0])
    assert.deepEqual(events, [{ tStartMs: clock, tEndMs: clock + 1000, out: 12, coarse: true }])
  })
  test('Antigravity fractional step_index cannot consume the valid integer step', () => {
    const p = new AntigravityParser({ phase: 'tail', ownerId: 1, sink: { push() {} } })
    feed(p, planner(3.5, 100), planner(3, 12))
    assert.equal(p.totals().out, 12)
  })
  test('Antigravity lock-free brain join works with no database', () => fixture(async (roots, ws) => {
    write(path.join(roots.agySessions, 'app', 'brain', 'agy', '.system_generated', 'logs', 'transcript.jsonl'), planner(0, 17))
    const e = engineFor(roots, ws, 'antigravity', 'agy')
    try {
      await e.discover(e.workspace('w')); e.poll(e.workspace('w'))
      assert.equal(e.snapshot('w', 'agy', 1).b[3], 17)
      assert.equal(e.store.agy.dbQueries, 0)
    } finally { e.store.pause() }
  }))
  test('SQLite URI and parent join, read-only discovery, busy/corrupt recovery with cached rows', () => fixture(async (roots, ws) => {
    const app = path.join(roots.agySessions, 'app')
    for (const id of ['agy', 'child', 'other']) write(path.join(app, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), planner(0, 10))
    const dbPath = path.join(app, 'conversation_summaries.db')
    const db = new DatabaseSync(dbPath)
    const index = new AgyIndex(roots.agySessions)
    const e = engineFor(roots, ws, 'antigravity', 'agy')
    try {
      db.exec('CREATE TABLE conversation_summaries(conversation_id, parent_conversation_id, workspace_uris, title, last_modified_time)')
      const stmt = db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)')
      stmt.run('agy', null, JSON.stringify([pathToFileURL(ws).href]), 'parent', clock)
      stmt.run('child', 'agy', '[]', 'child', clock)
      stmt.run('other', null, '["file:///other"]', 'elsewhere', clock)
      const before = fs.readFileSync(dbPath)
      await e.discover(e.workspace('w')); e.poll(e.workspace('w'))
      const snap = e.snapshot('w', 'agy', 1)
      assert.equal(snap.b[3], 20)
      assert.equal(snap.agents[0].subN, 1)
      assert.deepEqual(fs.readFileSync(dbPath), before)
      const ids = () => conversationsForWorkspace(index.conversations(clock), ws).map(r => r.id)
      assert.deepEqual(ids(), ['agy', 'child'])
      db.exec('BEGIN EXCLUSIVE')
      const changed = new Date(Date.now() + 5000)
      fs.utimesSync(dbPath, changed, changed)
      assert.equal(index.conversations(clock + 9999).length, 3)
      assert.equal(index.dbQueries, 1)
      assert.equal(index.conversations(clock + 10_001).length, 3)
      assert.equal(index.dbErrors, 1)
      db.exec('ROLLBACK')
    } finally { db.close(); e.store.pause() }
    fs.writeFileSync(dbPath, 'corrupt fixture')
    assert.equal(index.conversations(clock + 21_000).length, 3)
    assert.equal(index.dbErrors, 2)
    const cold = new AgyIndex(roots.agySessions)
    assert.deepEqual(cold.conversations(clock), [])
    assert.equal(cold.dbErrors, 1)
    assert.ok(cold.brainConversations().has('agy'))
  }))
  test('Tier 4 host totals plus live state; speed, model timing and bucket split unavailable', () => fixture(async (roots, ws) => {
    const e = engineFor(roots, ws, 'cursor', 'host-only', 98765)
    try {
      await e.discover(e.workspace('w')); e.poll(e.workspace('w'))
      const s = e.snapshot('w', 'host-only', 1)
      assert.deepEqual([s.g, s.working, s.tps, s.agents[0].tps, s.agents[0].w, s.agents[0].b], [98765, 1, null, null, true, null])
      assert.equal(s.sessions[0].t, 'From Host API')
    } finally { e.store.pause() }
  }))
  test('replaced Codex rollout refreshes the line-zero parent and removes the old index entry', () => fixture(roots => {
    const child = 'aaaaaaaa-0000-0000-0000-000000000003'
    const first = 'aaaaaaaa-0000-0000-0000-000000000001'
    const second = 'aaaaaaaa-0000-0000-0000-000000000002'
    const file = path.join(roots.codexSessions[0], '2026', '12', '08', 'rollout-' + child + '.jsonl')
    const meta = (parent: string) => ({ type: 'session_meta', payload: { id: child, parent_thread_id: parent } })
    write(file, meta(first))
    const index = new CodexIndex(roots)
    index.refresh(clock)
    assert.deepEqual(index.subagents(first), [file])
    write(file + '.new', meta(second))
    fs.renameSync(file + '.new', file)
    index.refresh(clock + 10_001)
    assert.deepEqual([index.subagents(first), index.subagents(second)], [[], [file]])
  }))
})

