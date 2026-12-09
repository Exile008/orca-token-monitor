// Peers: other machines whose Token Monitor data this worker shows, read over SSH.
//
// When the focused workspace lives on another machine (a paired Orca server, an SSH target), the
// worker cannot read its transcripts. If the person lists that machine's SSH alias in the plugin
// setting `sshPeers`, the worker runs the collector (src/peer-agent.ts) there with that machine's
// own Orca-bundled Node and shows the snapshots it prints. Nothing has to be installed on the peer:
// the collector's source files are sent over the same SSH connection (first stdin line) and
// cached in the peer's temp folder by content hash.
//
// This is the only module that starts a process, and only `ssh` with `BatchMode=yes` (keys from the
// person's own SSH setup, never a password prompt), only for aliases they listed. With the setting
// empty, nothing here runs.

import * as childProcess from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { TelemetrySnapshot } from './protocol.ts'
import { isSnapshot } from './viewmodel.ts'

export type PeerOs = 'macos' | 'windows' | 'linux'
export type PeerSpec = { alias: string; os: PeerOs; runtime: string | null }

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/

/**
 * Parses the `sshPeers` setting: one peer per line, `<ssh alias> [macos|windows|linux] [path to
 * Orca's executable]`; `#` starts a comment. The OS defaults to macOS.
 */
export function parsePeers(text: unknown): PeerSpec[] {
  if (typeof text !== 'string') return []
  const out: PeerSpec[] = []
  for (const raw of text.split(/\r?\n/).slice(0, 16)) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    const alias = parts[0]
    if (!ALIAS_RE.test(alias) || out.some((p) => p.alias === alias)) continue
    let osName: PeerOs = 'macos'
    let rest = parts.slice(1)
    const o = (rest[0] ?? '').toLowerCase()
    if (o === 'macos' || o === 'mac' || o === 'darwin') osName = 'macos'
    else if (o === 'windows' || o === 'win') osName = 'windows'
    else if (o === 'linux') osName = 'linux'
    else rest = ['', ...rest]
    const runtime = rest.slice(1).join(' ').trim() || null
    if (runtime && /["'`$\r\n]/.test(runtime)) continue
    out.push({ alias, os: osName, runtime })
  }
  return out
}

/** Where Orca's executable is when the setting does not say. */
export function defaultRuntime(o: PeerOs): string {
  if (o === 'windows') return '%LOCALAPPDATA%\\Programs\\orca\\Orca.exe'
  if (o === 'linux') return '/opt/Orca/orca'
  return '/Applications/Orca.app/Contents/MacOS/Orca'
}

/**
 * Runs on the peer as `-e` code (CommonJS): reads the first stdin line (`{hash, files, args}`),
 * writes the collector's files into `<tmp>/token-monitor-peer/<hash>` once, then imports
 * `peer-agent.ts` and hands it the rest of stdin.
 */
const BOOTSTRAP = `(()=>{const fs=require('fs'),os=require('os'),path=require('path'),url=require('url');let b='',go=false;const fail=m=>{process.stdout.write(JSON.stringify({t:'err',m:String(m).slice(0,300)})+'\\n');process.exit(1)};process.stdin.setEncoding('utf8');const on=d=>{if(go)return;b+=d;const n=b.indexOf('\\n');if(n<0)return;go=true;process.stdin.removeListener('data',on);process.stdin.pause();let h;try{h=JSON.parse(b.slice(0,n))}catch(e){return fail('bad header')}const rest=b.slice(n+1);const dir=path.join(os.tmpdir(),'token-monitor-peer',String(h.hash).replace(/[^a-f0-9]/g,'').slice(0,40));try{if(!fs.existsSync(path.join(dir,'.ok'))){for(const k of Object.keys(h.files)){if(k.includes('..')||path.isAbsolute(k))continue;const p=path.join(dir,k);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,h.files[k])}fs.writeFileSync(path.join(dir,'package.json'),'{"type":"module"}');fs.writeFileSync(path.join(dir,'.ok'),'1')}}catch(e){return fail('write: '+(e&&e.message))}import(url.pathToFileURL(path.join(dir,'peer-agent.ts')).href).then(m=>m.run(h.args,rest)).catch(e=>fail('start: '+(e&&e.message||e)))};process.stdin.on('data',on)})()`

/** The command line the peer's shell runs (POSIX `sh` or Windows `cmd`). */
export function remoteCommand(spec: PeerSpec): string {
  const b64 = Buffer.from(BOOTSTRAP, 'utf8').toString('base64')
  const runtime = spec.runtime ?? defaultRuntime(spec.os)
  const flags = '--experimental-transform-types --no-warnings'
  if (spec.os === 'windows') return `set ELECTRON_RUN_AS_NODE=1&& "${runtime}" ${flags} -e "eval(Buffer.from('${b64}','base64').toString())"`
  return `ELECTRON_RUN_AS_NODE=1 exec '${runtime}' ${flags} -e 'eval(Buffer.from("${b64}","base64").toString())'`
}

export type Bundle = { hash: string; files: Record<string, string> }

/** The collector and every module it imports (relative `./x.ts` imports), read from `srcDir`. */
export function buildBundle(srcDir: string, entry = 'peer-agent.ts'): Bundle {
  const files: Record<string, string> = {}
  const queue = [entry]
  while (queue.length) {
    const rel = queue.shift() as string
    if (files[rel] !== undefined) continue
    const text = fs.readFileSync(path.join(srcDir, rel), 'utf8')
    files[rel] = text
    const re = /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+\.ts)['"]/g
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]))
      if (!next.startsWith('..') && files[next] === undefined) queue.push(next)
    }
    if (Object.keys(files).length > 64) throw new Error('collector bundle too large')
  }
  const h = crypto.createHash('sha256')
  for (const k of Object.keys(files).sort()) h.update(k + '\u0000' + files[k] + '\u0000')
  return { hash: h.digest('hex').slice(0, 32), files }
}

// ---------------------------------------------------------------------------------------------
// One SSH connection running the collector for one workspace

export type ChildLike = {
  stdin: { write(s: string): unknown; end(): unknown; on?(ev: 'error', fn: (e: Error) => void): unknown } | null
  stdout: { on(ev: 'data', fn: (d: Buffer | string) => void): unknown } | null
  stderr: { on(ev: 'data', fn: (d: Buffer | string) => void): unknown } | null
  on(ev: 'exit', fn: (code: number | null) => void): unknown
  on(ev: 'error', fn: (e: Error) => void): unknown
  kill(signal?: string): unknown
}
export type SpawnFn = (cmd: string, args: string[]) => ChildLike

/** The environment `ssh` needs, filled in where Orca's worker leaves it out. */
export function sshEnv(base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const home = base.HOME || base.USERPROFILE || os.homedir()
  const env: NodeJS.ProcessEnv = { ...base, HOME: home }
  if (platform === 'win32') {
    // Windows OpenSSH exits 255 without a word when PROGRAMDATA is unset (it locates its global
    // config there), and Orca's worker environment does not carry it.
    const drive = base.SystemDrive || base.SYSTEMDRIVE || 'C:'
    env.USERPROFILE = base.USERPROFILE || home
    env.PROGRAMDATA = base.PROGRAMDATA || base.ProgramData || base.ALLUSERSPROFILE || drive + '\\ProgramData'
    env.ALLUSERSPROFILE = base.ALLUSERSPROFILE || env.PROGRAMDATA
  }
  return env
}

/** `ssh` from the OS (the worker's PATH may be empty), with the person's home for `~/.ssh`. */
export const realSpawn: SpawnFn = (cmd, args) =>
  childProcess.spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: sshEnv(process.env), windowsHide: true }) as unknown as ChildLike

export function sshBinary(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
  return '/usr/bin/ssh'
}

export type LinkState = 'connecting' | 'live' | 'missing' | 'failed' | 'closed'

export class PeerLink {
  state: LinkState = 'connecting'
  snap: TelemetrySnapshot | null = null
  snapAt = 0
  lastWanted: number
  closedAt = 0
  error = ''
  private child: ChildLike | null = null
  private buf = ''
  private sel: string

  constructor(
    readonly spec: PeerSpec,
    readonly ref: string,
    sel: string,
    private readonly deps: { spawn: SpawnFn; bundle: () => Bundle; now: () => number; onUpdate: () => void; ssh?: string }
  ) {
    this.sel = sel
    this.lastWanted = deps.now()
    this.start()
  }

  private start(): void {
    let bundle: Bundle
    try {
      bundle = this.deps.bundle()
    } catch (e) {
      this.fail('bundle: ' + (e instanceof Error ? e.message : String(e)))
      return
    }
    const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', this.spec.alias, remoteCommand(this.spec)]
    let child: ChildLike
    try {
      child = this.deps.spawn(this.deps.ssh ?? sshBinary(), args)
    } catch (e) {
      this.fail('spawn: ' + (e instanceof Error ? e.message : String(e)))
      return
    }
    this.child = child
    child.on('error', (e) => this.fail('ssh: ' + e.message))
    // A write after ssh has gone (EPIPE/EOF) must not crash the worker; the exit handler reports it.
    child.stdin?.on?.('error', () => undefined)
    child.on('exit', (code) => {
      // stderr may still be arriving: report a moment later so the reason is in the log.
      const t = setTimeout(() => {
        this.child = null
        if (this.state === 'closed' || this.state === 'missing') return
        this.fail(this.error ? 'ssh exited (' + code + '): ' + this.error.trim() : 'ssh exited (' + code + ')')
      }, 150)
      ;(t as { unref?: () => void }).unref?.()
    })
    child.stderr?.on('data', (d) => {
      this.error = (this.error + String(d)).slice(-400)
    })
    child.stdout?.on('data', (d) => this.onData(String(d)))
    try {
      child.stdin?.write(JSON.stringify({ hash: bundle.hash, files: bundle.files, args: { ref: this.ref, sel: this.sel } }) + '\n')
    } catch (e) {
      this.fail('write: ' + (e instanceof Error ? e.message : String(e)))
    }
  }

  private onData(chunk: string): void {
    this.buf += chunk
    if (this.buf.length > 1_000_000) this.buf = this.buf.slice(-100_000)
    for (let nl = this.buf.indexOf('\n'); nl >= 0; nl = this.buf.indexOf('\n')) {
      const line = this.buf.slice(0, nl).trim()
      this.buf = this.buf.slice(nl + 1)
      if (!line.startsWith('{')) continue
      let msg: { t?: unknown; found?: unknown; s?: unknown; m?: unknown }
      try {
        msg = JSON.parse(line) as typeof msg
      } catch {
        continue
      }
      if (msg.t === 'hello') {
        if (msg.found === false) {
          this.state = 'missing'
          this.close()
          this.state = 'missing'
        } else this.state = 'live'
        this.deps.onUpdate()
      } else if (msg.t === 'snap' && isSnapshot(msg.s)) {
        this.state = 'live'
        this.snap = msg.s
        this.snapAt = this.deps.now()
        this.deps.onUpdate()
      } else if (msg.t === 'err' && typeof msg.m === 'string') {
        this.error = msg.m.slice(0, 300)
      }
    }
  }

  private fail(reason: string): void {
    if (this.state === 'closed') return
    this.error = reason.slice(-400)
    this.state = 'failed'
    this.closedAt = this.deps.now()
    this.kill()
    this.deps.onUpdate()
  }

  select(sel: string): void {
    if (sel === this.sel) return
    this.sel = sel
    try {
      this.child?.stdin?.write(JSON.stringify({ sel }) + '\n')
    } catch {
      /* the exit handler reports it */
    }
  }

  get selected(): string {
    return this.sel
  }

  private kill(): void {
    const c = this.child
    this.child = null
    if (!c) return
    try {
      c.stdin?.end()
    } catch {
      /* already closed */
    }
    const t = setTimeout(() => {
      try {
        c.kill()
      } catch {
        /* already gone */
      }
    }, 2_000)
    ;(t as { unref?: () => void }).unref?.()
  }

  close(): void {
    if (this.state !== 'missing') this.state = 'closed'
    this.closedAt = this.deps.now()
    this.kill()
  }
}

// ---------------------------------------------------------------------------------------------
// Which peer has a workspace, one live link per workspace in view

const MISS_TTL_MS = 5 * 60_000
const RETRY_MS = [10_000, 30_000, 60_000]
const IDLE_CLOSE_MS = 30_000

export type PeerView = { snap: TelemetrySnapshot | null; alias: string; state: LinkState }

export class PeerManager {
  private peers: PeerSpec[] = []
  private readonly links = new Map<string, PeerLink>()
  private readonly misses = new Map<string, number>()
  private readonly failures = new Map<string, { n: number; at: number }>()

  constructor(private readonly deps: { spawn: SpawnFn; bundle: () => Bundle; now: () => number; onUpdate: () => void; log: (m: string) => void; ssh?: string }) {}

  get configured(): boolean {
    return this.peers.length > 0
  }

  setPeers(list: PeerSpec[]): void {
    const key = (l: PeerSpec[]) => JSON.stringify(l)
    if (key(list) === key(this.peers)) return
    this.peers = list
    this.closeAll()
    this.misses.clear()
    this.failures.clear()
  }

  /** The peer data for `ref`, starting or reusing the connection; null while no peer has it. */
  want(ref: string, sel: string): PeerView | null {
    const now = this.deps.now()
    for (const spec of this.peers) {
      const key = spec.alias + '\u0000' + ref
      const missAt = this.misses.get(key)
      if (missAt !== undefined && now - missAt < MISS_TTL_MS) continue
      let link = this.links.get(key)
      if (link && link.state === 'missing') {
        this.misses.set(key, now)
        this.links.delete(key)
        continue
      }
      if (link && (link.state === 'failed' || link.state === 'closed')) {
        const f = this.failures.get(key) ?? { n: 0, at: 0 }
        if (link.state === 'failed' && f.at !== link.closedAt) {
          f.n++
          f.at = link.closedAt
          this.failures.set(key, f)
          this.deps.log(`peer ${spec.alias}: ${link.error || 'connection failed'}`)
        }
        const wait = RETRY_MS[Math.min(f.n - 1, RETRY_MS.length - 1)] ?? RETRY_MS[0]
        if (link.state === 'failed' && now - link.closedAt < wait) {
          // Keep showing the last data while waiting to reconnect; try the next peer otherwise.
          if (link.snap) return { snap: link.snap, alias: spec.alias, state: 'failed' }
          continue
        }
        this.links.delete(key)
        link = undefined
      }
      if (!link) {
        link = new PeerLink(spec, ref, sel, { spawn: this.deps.spawn, bundle: this.deps.bundle, now: this.deps.now, onUpdate: this.deps.onUpdate, ssh: this.deps.ssh })
        this.links.set(key, link)
      }
      link.lastWanted = now
      link.select(sel)
      if (link.state === 'live' || link.state === 'connecting') {
        if (link.state === 'live') this.failures.delete(key)
        return { snap: link.snap && link.snap.sel === sel ? link.snap : null, alias: spec.alias, state: link.state }
      }
    }
    return null
  }

  /** Closes links nothing asked for recently. */
  sweep(): void {
    const now = this.deps.now()
    for (const [k, l] of this.links)
      if (now - l.lastWanted > IDLE_CLOSE_MS) {
        l.close()
        this.links.delete(k)
      }
  }

  closeAll(): void {
    for (const l of this.links.values()) l.close()
    this.links.clear()
  }

  get size(): number {
    return this.links.size
  }
}
