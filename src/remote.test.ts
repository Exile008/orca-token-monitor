import { assert, describe, test } from 'orca/testing'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { claudeSlug } from './adapters/claude.ts'
import { Engine, matchWorkspaceRow, pathFromWorkspaceId, workspaceIdForms, type WsRow } from './engine.ts'
import { pathKey, pathWithin, sameDevice } from './paths.ts'
import { defaultOrcaData, defaultRoots, type Roots } from './resolver.ts'
import { parseTerminalTokens, TerminalRate } from './termrates.ts'

const T0 = Date.UTC(2026, 11, 9, 12)

async function scratch(fn: (roots: Roots, tmp: string) => void | Promise<void>) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-remote-'))
  try {
    await fn(defaultRoots({ HOME: tmp, ORCA_USER_DATA_PATH: path.join(tmp, 'orca') }), tmp)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

const assistant = (id: string, out: number, ms: number) =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(T0 + ms).toISOString(), message: { id, model: 'claude-x', usage: { input_tokens: 3, output_tokens: out } } })

describe('Paths across platforms', () => {
  test('path keys fold separators and case on Windows only', () => {
    assert.equal(pathKey('D:\\Work\\Repo\\', 'win32'), 'd:/work/repo')
    assert.equal(pathKey('d:/work/repo', 'win32'), 'd:/work/repo')
    assert.equal(pathKey('D:\\', 'win32'), 'd:/')
    assert.equal(pathKey('/Users/A/', 'linux'), '/Users/A')
    assert.ok(pathWithin('D:\\Work\\Repo\\src', 'd:/work/repo', 'win32'))
    assert.ok(pathWithin('D:\\Work\\Repo', 'D:/Work/Repo/', 'win32'))
    assert.ok(!pathWithin('D:\\Work\\Repo2', 'D:/Work/Repo', 'win32'))
    assert.ok(!pathWithin('/a/B', '/a/b', 'linux'))
    assert.ok(pathWithin('/a/b/c', '/a/b', 'linux'))
  })
  test('an unknown Windows device number is not an identity mismatch', () => {
    assert.ok(sameDevice(2158187138, 0, 'win32'))
    assert.ok(!sameDevice(2158187138, 0, 'linux'))
    assert.ok(!sameDevice(1, 2, 'win32'))
  })
  test('Orca data folder defaults per platform', () => {
    assert.equal(defaultOrcaData('C:\\Users\\a', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32'), path.join('C:\\Users\\a\\AppData\\Roaming', 'orca'))
    assert.equal(defaultOrcaData('/home/a', {}, 'linux'), path.join('/home/a', '.config', 'orca'))
    assert.equal(defaultOrcaData('/Users/a', {}, 'darwin'), path.join('/Users/a', 'Library', 'Application Support', 'orca'))
  })
})

describe('Workspace ids', () => {
  const rows: WsRow[] = [
    { id: 'folder:bot-folder-1', path: 'C:\\Users\\a\\.orca\\bots\\buddy', name: 'buddy', branch: null, hostId: null, kind: 'folder' },
    { id: 'repo1::D:/Work/Repo', path: 'D:/Work/Repo', name: 'Repo', branch: 'main', hostId: 'local', kind: 'worktree' },
    { id: 'repo2::/srv/app', path: '/srv/app', name: 'app', branch: 'main', hostId: 'runtime:abc', kind: 'worktree' }
  ]
  test('Windows paths inside workspace ids', () => {
    assert.equal(pathFromWorkspaceId('repo::D:\\Work\\Repo'), 'D:\\Work\\Repo')
    assert.equal(pathFromWorkspaceId('repo::D:/Work/Repo::workspace:1'), 'D:/Work/Repo')
    assert.equal(pathFromWorkspaceId('repo::/srv/app'), '/srv/app')
    assert.equal(pathFromWorkspaceId('folder:abc'), null)
  })
  test('bot conversation keys and paired-host ids find their workspace row', () => {
    assert.deepEqual(workspaceIdForms('person:bot-folder-1:bot%2D7:acct'), ['person:bot-folder-1:bot%2D7:acct', 'folder:bot-folder-1'])
    assert.equal(matchWorkspaceRow(rows, 'person:bot-folder-1:bot-7:acct')?.name, 'buddy')
    assert.equal(matchWorkspaceRow(rows, 'runtime:abc|repo2::/srv/app')?.name, 'app')
    assert.equal(matchWorkspaceRow(rows, 'other::d:\\work\\repo')?.name, process.platform === 'win32' ? 'Repo' : undefined)
  })
})

describe('Terminal estimates for remote workspaces', () => {
  test('parses Claude Code working lines in both layouts', () => {
    assert.deepEqual(parseTerminalTokens(['> fix it', '✻ Thinking… (1m 3s · ↓ 2.4k tokens · esc to interrupt)', '']), { tokens: 2400, elapsedMs: 63_000 })
    assert.deepEqual(parseTerminalTokens(['· Cogitating… (esc to interrupt · 12s · ↑ 1,234 tokens)']), { tokens: 1234, elapsedMs: 12_000 })
    assert.deepEqual(parseTerminalTokens(['✶ Working… (8s · ⚒ 640 tokens · esc to interrupt)']), { tokens: 640, elapsedMs: 8_000 })
    assert.equal(parseTerminalTokens(['Context: 120k tokens left', 'just text']), null)
    assert.equal(parseTerminalTokens([]), null)
  })
  test('windowed rate, turn boundaries and finished turns', () => {
    const tr = new TerminalRate()
    tr.feed({ tokens: 0, elapsedMs: 0 }, T0)
    for (let i = 1; i <= 5; i++) tr.feed({ tokens: i * 100, elapsedMs: i * 1000 }, T0 + i * 1000)
    assert.equal(tr.rate(T0 + 5000), 100)
    // The count drops: a new turn; the previous one is kept.
    tr.feed({ tokens: 50, elapsedMs: 1000 }, T0 + 9000)
    assert.equal(tr.turns.length, 1)
    assert.equal(tr.turns[0].out, 500)
    // The working line disappears: the turn ends.
    tr.feed(null, T0 + 10_000)
    assert.ok(!tr.active)
    assert.equal(tr.turns.length, 2)
    assert.equal(tr.rate(T0 + 10_000), null)
  })
  test('remote workspace: live speed and last turn from the agent terminal, no file reads', () => scratch(async (roots) => {
    let now = T0
    let tokens = 0
    let spinner = true
    const calls: string[] = []
    const host = {
      has: (m: string) => m === 'terminal.read',
      async call(method: string, params?: unknown) {
        calls.push(method)
        if (method === 'workspace.list') return { workspaces: [{ id: 'r', path: '/srv/app', name: 'app', hostId: 'ssh:box', kind: 'worktree' }] }
        if (method === 'agents.list') return { agents: [{ agent: 'claude', terminalId: 't1', sessionId: 's1', state: spinner ? 'working' : 'done', stateStartedAt: T0 }] }
        if (method === 'agent.listSessions') return { sessions: [] }
        if (method === 'terminal.read') {
          assert.deepEqual(params, { terminalId: 't1', maxLines: 30 })
          const s = Math.round((now - T0) / 1000)
          return { lines: spinner ? ['', `✻ Thinking… (${s}s · ↓ ${tokens} tokens · esc to interrupt)`] : ['done'], truncated: false }
        }
        throw Error(method)
      }
    }
    const e = new Engine(host, roots, () => now)
    try {
      const ws = e.workspace('r')
      await e.discover(ws)
      assert.ok(ws.isRemote)
      for (let i = 0; i <= 6; i++) {
        now = T0 + i * 1000
        tokens = i * 80
        await e.pollTerminals(ws)
      }
      let snap = e.snapshot('r', 'all', 1)
      assert.equal(snap.mode, 'LIVE')
      assert.equal(snap.tps, 80)
      assert.equal(snap.agents[0].k, 'claude')
      assert.equal(snap.agents[0].tps, 80)
      assert.equal(snap.sessions.find((s) => s.id === 's1')?.tps, 80)
      // The turn ends: the hero shows the finished turn.
      spinner = false
      now = T0 + 8000
      await e.discover(ws)
      await e.pollTerminals(ws)
      snap = e.snapshot('r', 'all', 2)
      assert.equal(snap.mode, 'LAST_TURN')
      assert.equal(snap.tps, 80)
      assert.equal(snap.steps.length, 1)
      assert.equal(snap.steps[0][4], 1)
      assert.equal(e.store.files.size, 0)
    } finally {
      e.store.pause()
    }
  }))
  test('a refused terminal.read is not retried', () => scratch(async (roots) => {
    let reads = 0
    const host = {
      async call(method: string) {
        if (method === 'workspace.list') return { workspaces: [{ id: 'r', path: '/srv/app', hostId: 'runtime:x' }] }
        if (method === 'agents.list') return { agents: [{ agent: 'claude', terminalId: 't1', state: 'working', stateStartedAt: T0 }] }
        if (method === 'agent.listSessions') return { sessions: [] }
        if (method === 'terminal.read') {
          reads++
          throw Object.assign(new Error('denied'), { code: 'capability_denied' })
        }
        throw Error(method)
      }
    }
    let now = T0
    const e = new Engine(host, roots, () => now)
    try {
      const ws = e.workspace('r')
      await e.discover(ws)
      await e.pollTerminals(ws)
      now += 5000
      await e.pollTerminals(ws)
      assert.equal(reads, 1)
    } finally {
      e.store.pause()
    }
  }))
})

describe('Orca chats and bots (no terminal)', () => {
  test('a Codex bot Orca does not list is found by its rollout cwd, with its subagent', () => scratch(async (roots, tmp) => {
    const botDir = path.join(tmp, '.orca', 'bots', 'bot-3')
    fs.mkdirSync(botDir, { recursive: true })
    const day = path.join(roots.codexSessions[0], '2026', '12', '09')
    fs.mkdirSync(day, { recursive: true })
    const main = '01a246a2-5067-7841-9fb4-b533f3d67010'
    const child = '01a25848-dda7-7370-8853-26ac6ab65574'
    const usage = (out: number, ms: number) => JSON.stringify({ type: 'event_msg', timestamp: new Date(T0 + ms).toISOString(), payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: out, reasoning_output_tokens: 0, total_tokens: 10 + out },
      last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: out, reasoning_output_tokens: 0, total_tokens: 10 + out } } } })
    const meta = (id: string, parent?: string) => JSON.stringify({ type: 'session_meta', payload: { id, cwd: botDir, originator: 'orca_desktop', instructions: 'x'.repeat(2000), ...(parent ? { parent_thread_id: parent } : {}) } })
    const mainPath = path.join(day, `rollout-2026-12-09T08-00-00-${main}.jsonl`)
    const childPath = path.join(day, `rollout-2026-12-09T09-00-00-${child}.jsonl`)
    fs.writeFileSync(mainPath, meta(main) + '\n' + usage(120, -5000) + '\n')
    fs.writeFileSync(childPath, meta(child, main) + '\n' + usage(30, -4000) + '\n')
    // Another folder's rollout is not this bot's.
    fs.writeFileSync(path.join(day, 'rollout-2026-12-09T07-00-00-01a20000-0000-7000-8000-000000000000.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'x', cwd: path.join(tmp, 'elsewhere') } }) + '\n')
    for (const p of [mainPath, childPath]) fs.utimesSync(p, new Date(T0 - 60_000), new Date(T0 - 60_000))
    const host = {
      async call(method: string) {
        if (method === 'workspace.list') return { workspaces: [{ id: 'folder:b3', path: botDir, name: 'bot-3', hostId: null, kind: 'folder' }] }
        if (method === 'agents.list') return { agents: [] }
        if (method === 'agent.listSessions') return { sessions: [] }
        throw Error(method)
      }
    }
    const e = new Engine(host, roots, () => T0)
    try {
      const ws = e.workspace('folder:b3')
      await e.discover(ws)
      assert.equal(ws.files.size, 2)
      e.poll(ws)
      const snap = e.snapshot(ws.id, 'all', 1)
      assert.equal(snap.agents[0].k, 'codex')
      assert.equal(snap.agents[0].subN, 1)
      assert.equal(snap.b[3], 150)
      assert.deepEqual(snap.sessions.map((s) => s.id), [main])
    } finally {
      e.store.pause()
    }
  }))

  test('a bot folder with no listed sessions finds its transcript and shows it working while it grows', () => scratch(async (roots, tmp) => {
    const botDir = path.join(tmp, '.orca', 'bots', 'buddy')
    fs.mkdirSync(botDir, { recursive: true })
    const dir = path.join(roots.claudeProjects, claudeSlug(botDir))
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'chat1.jsonl')
    const cwdLine = JSON.stringify({ type: 'user', cwd: process.platform === 'win32' ? botDir.split(path.sep).join('/') : botDir, sessionId: 'chat1' })
    fs.writeFileSync(file, cwdLine + '\n' + assistant('m1', 40, -60_000) + '\n')
    const old = new Date(T0 - 2 * 3600_000)
    fs.utimesSync(file, old, old)
    let now = T0
    const host = {
      async call(method: string) {
        if (method === 'workspace.list') return { workspaces: [{ id: 'folder:f1', path: botDir, name: 'buddy', hostId: null, kind: 'folder' }] }
        if (method === 'agents.list') return { agents: [] }
        // The bot's history is full of another agent's scheduled runs; its Claude chat is not listed.
        if (method === 'agent.listSessions') return { sessions: [{ sessionId: 'run-1', agent: 'gemini', title: 'hourly run', updatedAt: T0, totalTokens: 9, running: false }] }
        throw Error(method)
      }
    }
    const e = new Engine(host, roots, () => now)
    try {
      const ws = e.workspace('person:f1:buddy:acct')
      await e.discover(ws)
      assert.equal(ws.row?.id, 'folder:f1')
      assert.equal(ws.files.size, 1)
      e.poll(ws)
      let snap = e.snapshot(ws.id, 'all', 1)
      assert.equal(snap.b[3], 40)
      assert.equal(snap.working, 0)
      assert.equal(e.workingCount(ws), 0)
      // The conversation replies: the transcript grows.
      now = T0 + 2000
      fs.appendFileSync(file, assistant('m2', 300, 1000) + '\n')
      e.poll(ws)
      assert.equal(e.workingCount(ws), 1)
      snap = e.snapshot(ws.id, 'all', 2)
      assert.equal(snap.mode, 'LIVE')
      assert.equal(snap.sessions[0].w, true)
      // Quiet again: back to the last turn.
      now = T0 + 20_000
      e.poll(ws)
      assert.equal(e.workingCount(ws), 0)
      snap = e.snapshot(ws.id, 'all', 3)
      assert.notEqual(snap.mode, 'LIVE')
    } finally {
      e.store.pause()
    }
  }))
})
