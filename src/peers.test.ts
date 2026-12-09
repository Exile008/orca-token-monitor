import { assert, describe, test } from 'orca/testing'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { claudeSlug } from './adapters/claude.ts'
import { run } from './peer-agent.ts'
import { buildBundle, parsePeers, PeerManager, remoteCommand, sshEnv, type ChildLike } from './peers.ts'
import { baseSnapshot } from './fixtures.ts'
import { defaultRoots } from './resolver.ts'
import { TelemetryService } from './worker.ts'

const T0 = Date.UTC(2026, 11, 9, 12)
const srcDir = path.join(process.cwd(), 'src')

/** A fake `ssh` child: answers the bootstrap line with `script(header)` lines. */
function fakeChild(script: (header: { args: { ref: string; sel: string }; hash: string; files: Record<string, string> }) => unknown[], opts: { exitAfter?: boolean } = {}) {
  const handlers: Record<string, ((x: unknown) => void)[]> = {}
  const outs: ((d: string) => void)[] = []
  const written: string[] = []
  let killed = false
  const child: ChildLike & { written: string[]; emit(line: unknown): void; killed: () => boolean } = {
    written,
    stdin: {
      write(s: string) {
        written.push(s)
        if (written.length === 1) {
          const header = JSON.parse(s)
          queueMicrotask(() => {
            for (const m of script(header)) for (const fn of outs) fn(JSON.stringify(m) + '\n')
            if (opts.exitAfter) for (const fn of handlers.exit ?? []) fn(0)
          })
        }
        return true
      },
      end() {}
    },
    stdout: { on: (_ev: 'data', fn: (d: Buffer | string) => void) => outs.push((d) => fn(d)) },
    stderr: { on: () => undefined },
    on(ev: string, fn: (x: never) => void) {
      ;(handlers[ev] ??= []).push(fn as (x: unknown) => void)
      return child
    },
    kill() {
      killed = true
    },
    emit(line: unknown) {
      for (const fn of outs) fn(JSON.stringify(line) + '\n')
    },
    killed: () => killed
  }
  return child
}

const tick = () => new Promise((r) => setTimeout(r, 5))

describe('Peers: settings, command and bundle', () => {
  test('sshPeers lines: alias, OS and optional runtime; junk and duplicates ignored', () => {
    assert.deepEqual(parsePeers('apple macos\n# a comment\nwin windows C:\\Program Files\\Orca\\Orca.exe\n\nbad;alias\napple linux\nbox'), [
      { alias: 'apple', os: 'macos', runtime: null },
      { alias: 'win', os: 'windows', runtime: 'C:\\Program Files\\Orca\\Orca.exe' },
      { alias: 'box', os: 'macos', runtime: null }
    ])
    assert.deepEqual(parsePeers('mac /opt/x/Orca'), [{ alias: 'mac', os: 'macos', runtime: '/opt/x/Orca' }])
    assert.deepEqual(parsePeers("evil macos /bin/sh'; rm -rf ~"), [])
    assert.deepEqual(parsePeers(undefined), [])
    assert.deepEqual(parsePeers('-oProxyCommand=x'), [])
  })
  test('remote command per shell: Orca as Node, the bootstrap base64-encoded', () => {
    const mac = remoteCommand({ alias: 'apple', os: 'macos', runtime: null })
    assert.ok(mac.startsWith("ELECTRON_RUN_AS_NODE=1 exec '/Applications/Orca.app/Contents/MacOS/Orca' --experimental-transform-types"))
    const win = remoteCommand({ alias: 'win', os: 'windows', runtime: null })
    assert.ok(win.startsWith('set ELECTRON_RUN_AS_NODE=1&& "%LOCALAPPDATA%\\Programs\\orca\\Orca.exe"'))
    const b64 = /Buffer\.from\(["']([A-Za-z0-9+/=]+)["']/.exec(mac)?.[1] ?? ''
    const code = Buffer.from(b64, 'base64').toString()
    assert.ok(code.includes('token-monitor-peer') && code.includes('peer-agent.ts'))
    assert.equal(typeof new Function(code), 'function')
  })
  test('ssh gets PROGRAMDATA on Windows even when the worker environment lacks it', () => {
    const env = sshEnv({ USERPROFILE: 'C:\\Users\\me', SystemDrive: 'D:' }, 'win32')
    assert.equal(env.PROGRAMDATA, 'D:\\ProgramData')
    assert.equal(env.ALLUSERSPROFILE, 'D:\\ProgramData')
    assert.equal(env.HOME, 'C:\\Users\\me')
    assert.equal(sshEnv({ PROGRAMDATA: 'E:\\PD', USERPROFILE: 'x' }, 'win32').PROGRAMDATA, 'E:\\PD')
    assert.equal(sshEnv({ HOME: '/Users/me' }, 'darwin').PROGRAMDATA, undefined)
  })
  test('the collector bundle holds its whole import graph and nothing of the panel', () => {
    const b = buildBundle(srcDir)
    for (const f of ['peer-agent.ts', 'engine.ts', 'resolver.ts', 'scanner.ts', 'orcastate.ts', 'adapters/claude.ts', 'adapters/codex.ts', 'adapters/antigravity.ts'])
      assert.ok(b.files[f] !== undefined, f)
    for (const f of ['peers.ts', 'worker.ts', 'panel-client.ts', 'view.ts']) assert.equal(b.files[f], undefined, f)
    assert.equal(buildBundle(srcDir).hash, b.hash)
    assert.match(b.hash, /^[0-9a-f]{32}$/)
  })
})

describe('Peers: connections', () => {
  test('first peer without the workspace is skipped; the next one serves snapshots and follows the selection', async () => {
    const spawned: { args: string[]; child: ReturnType<typeof fakeChild> }[] = []
    const snap = (sel: string) => baseSnapshot({ ws: 'folder:x', sel, mode: 'LIVE', tps: 42, g: 99 })
    let updates = 0
    const pm = new PeerManager({
      spawn: (_cmd, args) => {
        const alias = args[args.length - 2]
        const child = fakeChild((h) => (alias === 'nas' ? [{ t: 'hello', v: 1, found: false }] : [{ t: 'hello', v: 1, found: true }, { t: 'snap', s: snap(h.args.sel) }]))
        spawned.push({ args, child })
        return child
      },
      bundle: () => ({ hash: 'abc', files: { 'peer-agent.ts': '' } }),
      now: () => T0,
      onUpdate: () => updates++,
      log: () => undefined,
      ssh: 'ssh'
    })
    pm.setPeers(parsePeers('nas linux\napple macos'))
    assert.equal(pm.want('folder:x', 'all')?.alias, 'nas')
    await tick()
    let v = pm.want('folder:x', 'all')
    assert.equal(v?.alias, 'apple')
    await tick()
    v = pm.want('folder:x', 'all')
    assert.equal(v?.state, 'live')
    assert.equal(v?.snap?.tps, 42)
    assert.ok(updates > 0)
    assert.deepEqual(spawned[1].args.slice(0, 3), ['-T', '-o', 'BatchMode=yes'])
    // A session selected in the panel goes to the collector; its old snapshot is not shown for it.
    v = pm.want('folder:x', 's1')
    assert.equal(v?.snap, null)
    assert.equal(spawned[1].child.written[1], JSON.stringify({ sel: 's1' }) + '\n')
    spawned[1].child.emit({ t: 'snap', s: snap('s1') })
    assert.equal(pm.want('folder:x', 's1')?.snap?.sel, 's1')
    // Missing is remembered: no second connection to the peer that lacks it.
    assert.equal(spawned.filter((s) => s.args.includes('nas')).length, 1)
    pm.closeAll()
    assert.equal(pm.size, 0)
  })
  test('a failed connection keeps its last data and retries after a pause', async () => {
    let now = T0
    let n = 0
    const pm = new PeerManager({
      spawn: () => {
        n++
        return fakeChild(() => [{ t: 'hello', v: 1, found: true }, { t: 'snap', s: baseSnapshot({ ws: 'w', tps: 7 }) }], { exitAfter: true })
      },
      bundle: () => ({ hash: 'abc', files: {} }),
      now: () => now,
      onUpdate: () => undefined,
      log: () => undefined,
      ssh: 'ssh'
    })
    pm.setPeers(parsePeers('apple'))
    pm.want('w', 'all')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(pm.want('w', 'all')?.snap?.tps, 7)
    assert.equal(pm.want('w', 'all')?.state, 'failed')
    assert.equal(n, 1)
    now += 11_000
    pm.want('w', 'all')
    assert.equal(n, 2)
  })
})

describe('Peers: the collector and the worker', () => {
  test('collector resolves an Orca folder id through profile-state.db and prints that folder’s snapshot with Orca titles', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-peer-'))
    try {
      const roots = defaultRoots({ HOME: tmp, ORCA_USER_DATA_PATH: path.join(tmp, 'orca') })
      const bot = path.join(tmp, '.orca', 'bots', 'reviewer')
      fs.mkdirSync(bot, { recursive: true })
      fs.mkdirSync(path.join(roots.orcaData, 'profiles', 'local-default'), { recursive: true })
      const ps = new DatabaseSync(path.join(roots.orcaData, 'profiles', 'local-default', 'profile-state.db'))
      ps.exec('CREATE TABLE profile_state_documents (domain TEXT, payload TEXT)')
      ps.prepare('INSERT INTO profile_state_documents VALUES (?, ?)').run('folderWorkspaces', JSON.stringify([{ id: 'f955', name: '审核员', folderPath: bot }]))
      ps.close()
      const ad = new DatabaseSync(path.join(roots.orcaData, 'agent-session-domain.db'))
      ad.exec('CREATE TABLE agent_session_records (session_id TEXT, adopted_native_id TEXT, record_json TEXT)')
      ad.prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)').run('orca-1', 'chat1', JSON.stringify({ provider: 'claude', conversationName: '审核任务', updatedAt: T0, location: { workspaceId: 'folder:f955' } }))
      ad.close()
      const dir = path.join(roots.claudeProjects, claudeSlug(bot))
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'chat1.jsonl'), JSON.stringify({ type: 'user', cwd: bot }) + '\n' +
        JSON.stringify({ type: 'assistant', timestamp: new Date(T0 - 5000).toISOString(), message: { id: 'm', model: 'claude-x', usage: { input_tokens: 2, output_tokens: 64 } } }) + '\n')
      const out: { t: string; found?: boolean; s?: { b: number[]; sessions: { id: string; t: string }[] } }[] = []
      let exited = -1
      let onEnd = () => undefined as void
      return new Promise<void>((resolve, reject) => {
        void run({ ref: 'folder:f955' }, '', {
          out: (m) => {
            out.push(m as (typeof out)[number])
            if ((m as { t: string }).t === 'snap') onEnd()
          },
          onInput: (_fn, end) => {
            onEnd = end
          },
          exit: (c) => {
            exited = c
            try {
              assert.equal(out[0].t, 'hello')
              assert.equal(out[0].found, true)
              const s = out.find((m) => m.t === 'snap')?.s
              assert.equal(s?.b[3], 64)
              assert.deepEqual(s?.sessions.map((x) => [x.id, x.t]), [['chat1', '审核任务']])
              assert.equal(exited, 0)
              resolve()
            } catch (e) {
              reject(e)
            }
          },
          now: () => T0,
          roots
        })
      }).finally(() => fs.rmSync(tmp, { recursive: true, force: true }))
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true })
      throw e
    }
  })
  test('collector says not found for a workspace this machine does not have', async () => {
    const out: unknown[] = []
    let code = -1
    await run({ ref: 'folder:nope' }, '', { out: (m) => out.push(m), onInput: () => undefined, exit: (c) => (code = c), now: () => T0, roots: defaultRoots({ HOME: os.tmpdir(), ORCA_USER_DATA_PATH: path.join(os.tmpdir(), 'no-orca-here') }) })
    assert.deepEqual(out, [{ t: 'hello', v: 1, found: false }])
    assert.equal(code, 0)
  })
  test('worker: a workspace it cannot read is shown from the listed peer, tagged with the peer', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-peerw-'))
    try {
      const posts: { ws: string | null; peer?: string | null; tps: number | null; isRemote: boolean }[] = []
      const host = {
        async call(method: string) {
          if (method === 'settings.get') return { settings: { sshPeers: 'apple macos' } }
          if (method === 'workspace.list') return { workspaces: [] }
          if (method === 'workspace.readContext') return { workspaceId: 'folder:mac-bot', terminals: [] }
          throw Object.assign(new Error('no workspace has this id'), { code: 'action_failed' })
        }
      }
      const svc = new TelemetryService({
        host,
        roots: defaultRoots({ HOME: tmp, ORCA_USER_DATA_PATH: path.join(tmp, 'orca') }),
        storage: { get: async () => undefined, set: async () => undefined },
        post: (s) => posts.push(s),
        log: () => undefined,
        spawn: () => fakeChild((h) => [{ t: 'hello', v: 1, found: true }, { t: 'snap', s: baseSnapshot({ ws: h.args.ref, sel: h.args.sel, mode: 'LIVE', tps: 55 }) }]),
        bundle: undefined,
        srcDir,
        ssh: 'ssh'
      } as ConstructorParameters<typeof TelemetryService>[0])
      const ac = new AbortController()
      void svc.attach({ workspaceId: 'folder:mac-bot', selectedSessionId: 'all' }, { panel: { id: 'p' }, signal: ac.signal } as never)
      for (let i = 0; i < 40 && !posts.some((p) => p.peer === 'apple'); i++) {
        await svc.tick()
        await tick()
      }
      const last = posts.filter((p) => p.peer === 'apple').pop()
      assert.ok(last, 'a peer snapshot was posted')
      assert.equal(last?.tps, 55)
      assert.equal(last?.ws, 'folder:mac-bot')
      assert.equal(last?.isRemote, false)
      ac.abort()
      await svc.shutdown()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
