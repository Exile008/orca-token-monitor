// Orca's own records on this machine, read-only, for the SSH collector (src/peer-agent.ts).
//
// The collector runs outside Orca (Orca's bundled Node over SSH), so it has no Host API. What it
// needs from Orca is small and stored in Orca's user-data folder:
// - folder workspaces (`folder:<id>` → folder path), in `profiles/<profile>/profile-state.db`,
//   document domain `folderWorkspaces`;
// - chat session records (native session id → agent, title, workspace), in
//   `agent-session-domain.db`, table `agent_session_records`.
// Both databases are opened read-only with `busy_timeout = 0` and closed at once; a busy or
// unreadable database simply yields nothing. Only ids, paths, agent names and titles are read.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { isInside } from './paths.ts'

type SqliteStatement = { all(...params: unknown[]): unknown[] }
type SqliteDb = { exec(sql: string): void; prepare(sql: string): SqliteStatement; close(): void }
type SqliteModule = { DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => SqliteDb }

function loadSqlite(): SqliteModule | null {
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule
    return (getBuiltin ? (getBuiltin('node:sqlite') as SqliteModule | undefined) : undefined) ?? null
  } catch {
    return null
  }
}

/** Runs `fn` on `file` opened read-only (inside `root` only); null when it cannot be read. */
function withDb<T>(file: string, root: string, fn: (db: SqliteDb) => T): T | null {
  const mod = loadSqlite()
  if (!mod || !fs.existsSync(file) || !isInside(file, root)) return null
  let db: SqliteDb | null = null
  try {
    db = new mod.DatabaseSync(file, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 0')
    return fn(db)
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      /* already closed */
    }
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

export type FolderWorkspace = { id: string; name: string; path: string }

/** Every folder workspace Orca records on this machine (all profiles). */
export function folderWorkspaces(orcaData: string): FolderWorkspace[] {
  const out: FolderWorkspace[] = []
  const profiles = path.join(orcaData, 'profiles')
  let names: string[] = []
  try {
    names = fs.readdirSync(profiles).slice(0, 16)
  } catch {
    return out
  }
  for (const p of names) {
    const rows = withDb(path.join(profiles, p, 'profile-state.db'), orcaData, (db) =>
      db.prepare("SELECT payload FROM profile_state_documents WHERE domain = 'folderWorkspaces'").all()
    )
    for (const r of rows ?? []) {
      let list: unknown
      try {
        list = JSON.parse(str((r as { payload?: unknown }).payload))
      } catch {
        continue
      }
      if (!Array.isArray(list)) continue
      for (const w of list.slice(0, 2000)) {
        const o = w as Record<string, unknown>
        const id = str(o.id)
        const folder = str(o.folderPath)
        if (id && folder) out.push({ id, name: str(o.name), path: folder })
      }
    }
  }
  return out
}

/**
 * The folder a workspace reference names on this machine: `folder:<id>` (or a bot conversation key
 * `person:<id>:…`) through Orca's folder records, else a path inside the id (`<repo>::<path>`).
 */
export function resolveWorkspaceRef(ref: string, orcaData: string, pathFromId: (id: string) => string | null): { path: string; name: string } | null {
  const person = /^person:([^:]+):/.exec(ref)
  const folderId = ref.startsWith('folder:') ? ref.slice(7) : person ? decodeSafe(person[1]) : null
  if (folderId) {
    const hit = folderWorkspaces(orcaData).find((w) => w.id === folderId)
    if (hit) return { path: hit.path, name: hit.name }
  }
  const p = pathFromId(ref)
  return p && fs.existsSync(p) ? { path: p, name: path.basename(p) } : null
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

export type ChatSession = { sessionId: string; agent: string; title: string; updatedAt: number; workspaceId: string }

/**
 * Orca's chat session records for one workspace, newest first: the provider's own session id (what
 * transcripts are named by), the agent, Orca's title and the last update.
 */
export function chatSessions(orcaData: string, workspaceIds: readonly string[], limit = 50): ChatSession[] {
  const want = new Set(workspaceIds)
  const rows = withDb(path.join(orcaData, 'agent-session-domain.db'), orcaData, (db) =>
    db.prepare('SELECT adopted_native_id, record_json FROM agent_session_records').all()
  )
  const out: ChatSession[] = []
  for (const r of rows ?? []) {
    const row = r as { adopted_native_id?: unknown; record_json?: unknown }
    let rec: Record<string, unknown>
    try {
      rec = JSON.parse(str(row.record_json)) as Record<string, unknown>
    } catch {
      continue
    }
    const loc = (rec.location ?? {}) as Record<string, unknown>
    const ws = str(loc.workspaceId)
    if (!want.has(ws)) continue
    const native = str(row.adopted_native_id)
    if (!native) continue
    const pct = (rec.providerConversationTitle ?? {}) as Record<string, unknown>
    out.push({
      sessionId: native,
      agent: str(rec.provider),
      title: str(rec.conversationName) || str(pct.title),
      updatedAt: num(rec.updatedAt),
      workspaceId: ws
    })
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out.slice(0, limit)
}
