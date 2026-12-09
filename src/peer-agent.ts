// The SSH collector. A Token Monitor on another machine starts it over SSH with Orca's bundled
// Node (see src/peers.ts): it builds this machine's snapshot of one workspace with the same engine
// the worker uses and prints it as JSON lines on stdout until stdin closes.
//
// It runs outside Orca, so Orca's Host API is replaced by Orca's own records on this machine
// (src/orcastate.ts): the folder a workspace id names, and the chat sessions recorded for it.
// Agents with no terminal are shown working while their transcript grows, as in the worker.
//
// Protocol (one JSON object per line):
//   stdout  {"t":"hello","v":1,"found":true|false}   then {"t":"snap","s":<TelemetrySnapshot>} …
//           {"t":"err","m":"…"} for a problem worth logging
//   stdin   {"sel":"<session id>|all"} to change the selected session; EOF ends the collector.

import { Engine, pathFromWorkspaceId, workspaceIdForms } from './engine.ts'
import { chatSessions, resolveWorkspaceRef } from './orcastate.ts'
import { defaultRoots, type Roots } from './resolver.ts'
import type { TelemetrySnapshot } from './protocol.ts'

export const PEER_PROTOCOL = 1
/** Longest a collector may run, whatever happens to its connection. */
const MAX_LIFETIME_MS = 6 * 3600_000

export type PeerArgs = { ref: string; sel?: string }

export type AgentIO = {
  out: (msg: unknown) => void
  onInput: (fn: (chunk: string) => void, onEnd: () => void) => void
  exit: (code: number) => void
  now: () => number
  roots?: Roots
}

const keyOf = (s: TelemetrySnapshot) => JSON.stringify({ ...s, rev: 0, at: 0 })

const defaultIO = (): AgentIO => ({
  out: (msg) => {
    try {
      process.stdout.write(JSON.stringify(msg) + '\n')
    } catch {
      process.exit(0)
    }
  },
  onInput: (fn, onEnd) => {
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (d) => fn(String(d)))
    process.stdin.on('end', onEnd)
    process.stdin.on('close', onEnd)
    process.stdin.resume()
  },
  exit: (code) => process.exit(code),
  now: Date.now
})

/** Starts the collector. `initial` is whatever stdin text arrived after the bootstrap line. */
export async function run(args: PeerArgs, initial = '', io: AgentIO = defaultIO()): Promise<{ stop(): void }> {
  process.stdout.on?.('error', () => io.exit(0))
  const roots = io.roots ?? defaultRoots(process.env)
  const ref = String(args.ref ?? '')
  const target = ref ? resolveWorkspaceRef(ref, roots.orcaData, pathFromWorkspaceId) : null
  io.out({ t: 'hello', v: PEER_PROTOCOL, found: target !== null })
  if (!target) {
    io.exit(0)
    return { stop() {} }
  }
  let sel = typeof args.sel === 'string' && args.sel ? args.sel : 'all'
  const forms = workspaceIdForms(ref)
  const host = {
    async call(method: string): Promise<unknown> {
      if (method === 'workspace.list') return { workspaces: [{ id: ref, path: target.path, name: target.name, hostId: 'local', kind: 'folder' }] }
      if (method === 'agents.list') return { agents: [] }
      if (method === 'agent.listSessions')
        return {
          sessions: chatSessions(roots.orcaData, forms).map((s) => ({
            sessionId: s.sessionId,
            agent: s.agent,
            title: s.title,
            updatedAt: s.updatedAt,
            totalTokens: 0,
            running: false
          }))
        }
      throw new Error('unavailable: ' + method)
    }
  }
  const engine = new Engine(host, roots, io.now)
  const ws = engine.workspace(ref)
  const started = io.now()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastKey = ''
  let lastSent = 0
  let lastDiscover = 0
  let rev = 0

  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer) clearTimeout(timer)
    engine.store.pause()
    io.exit(0)
  }

  let buf = ''
  const onChunk = (chunk: string) => {
    buf += chunk
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      try {
        const cmd = JSON.parse(line) as { sel?: unknown }
        if (typeof cmd.sel === 'string' && cmd.sel.length > 0 && cmd.sel.length <= 256) {
          sel = cmd.sel
          lastKey = ''
          schedule(0)
        }
      } catch {
        /* ignore malformed commands */
      }
    }
    if (buf.length > 65_536) buf = ''
  }

  const schedule = (ms: number) => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      tick().catch((e) => io.out({ t: 'err', m: String(e instanceof Error ? e.message : e).slice(0, 300) }))
    }, ms)
  }

  const tick = async () => {
    if (stopped) return
    const t = io.now()
    if (t - started > MAX_LIFETIME_MS) return stop()
    if (!lastDiscover || t - lastDiscover > 15_000) {
      lastDiscover = t
      try {
        await engine.discover(ws)
      } catch (e) {
        io.out({ t: 'err', m: 'discover: ' + String(e instanceof Error ? e.message : e).slice(0, 200) })
      }
    }
    engine.poll(ws)
    const until = Date.now() + 40
    while (engine.store.backfilling && Date.now() < until) engine.store.backfillStep(io.now())
    const snap = engine.snapshot(ref, sel, ++rev, ref)
    const key = keyOf(snap)
    if (key !== lastKey || t - lastSent > 5_000) {
      io.out({ t: 'snap', s: snap })
      lastKey = key
      lastSent = t
    }
    schedule(engine.workingCount(ws) > 0 || engine.store.backfilling ? 350 : 1_000)
  }

  if (initial) onChunk(initial)
  io.onInput(onChunk, stop)
  schedule(0)
  return { stop }
}
