// Physical path containment for the read policy.
//
// - Roots and targets are resolved with `realpathSync`. Only a missing path (`ENOENT`, `ENOTDIR`)
//   resolves through its nearest existing ancestor, which is itself fully resolved, so a symlinked
//   ancestor pointing outside a root is caught. Any other error (`ELOOP`, `EACCES`, ...) refuses.
// - Containment is checked on path segments: a component may start with `..` (`..archive`), but
//   the relative path may not be `..` or begin with `../`.

import * as fs from 'node:fs'
import * as path from 'node:path'

const cache = new Map<string, string | null>()

function errCode(e: unknown): string {
  return e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : ''
}

/** The physical location of `p`, or null when it cannot be resolved safely. */
export function canonicalPath(p: string, useCache = true): string | null {
  const abs = path.resolve(p)
  if (useCache && cache.has(abs)) return cache.get(abs) as string | null
  let out: string | null
  try {
    out = fs.realpathSync(abs)
  } catch (e) {
    const code = errCode(e)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      const parent = path.dirname(abs)
      const base = parent === abs ? null : canonicalPath(parent, useCache)
      out = base === null ? (parent === abs ? abs : null) : path.join(base, path.basename(abs))
    } else out = null
  }
  if (!useCache) return out
  if (cache.size > 256) cache.clear()
  cache.set(abs, out)
  return out
}

/** `rel` (from `path.relative`) stays inside its base. */
export function relInside(rel: string): boolean {
  if (rel === '') return true
  if (path.isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('..' + path.sep)
}

/** True when `target` lies physically inside (or is) `root`. Targets are always resolved afresh. */
export function isInside(target: string, root: string): boolean {
  const t = canonicalPath(target, false)
  const r = canonicalPath(root)
  if (t === null || r === null) return false
  return relInside(path.relative(r, t))
}

/** True when `target` lies physically inside any of `roots` (resolved afresh, never cached). */
export function isInsideAny(target: string, roots: readonly string[]): boolean {
  const t = canonicalPath(target, false)
  if (t === null) return false
  return roots.some((root) => {
    const r = canonicalPath(root)
    return r !== null && relInside(path.relative(r, t))
  })
}

/**
 * Opens `target` read-only only if it resolves inside `roots`, binding the check to the object
 * actually opened: the resolved physical path is opened (no symlink left to swap above it) and the
 * descriptor's `(dev, ino)` must equal the regular file the path names right after opening. A
 * symlink swapped in at the leaf, or a replaced file, makes them differ and the descriptor is
 * closed. Returns the descriptor and the physical path, or null.
 */
export function openWithin(target: string, roots: readonly string[]): { fd: number; real: string } | null {
  const real = canonicalPath(target, false)
  if (real === null || !roots.some((r) => isInside(real, r))) return null
  let fd: number
  try {
    fd = fs.openSync(real, 'r')
  } catch {
    return null
  }
  try {
    const opened = fs.fstatSync(fd)
    const named = fs.lstatSync(real)
    if (named.isFile() && opened.isFile() && sameDevice(opened.dev, named.dev) && opened.ino === named.ino) return { fd, real }
  } catch {
    /* fall through: refuse */
  }
  try {
    fs.closeSync(fd)
  } catch {
    /* ignore */
  }
  return null
}

/**
 * Windows reports `dev: 0` from `lstat` on some volumes (the system drive in particular) while
 * `fstat` on the same file gives the volume serial; the inode (file index) still identifies the
 * file, so an unknown device on either side is not a mismatch there.
 */
export function sameDevice(a: number, b: number, platform: NodeJS.Platform = process.platform): boolean {
  return a === b || (platform === 'win32' && (a === 0 || b === 0))
}

/**
 * A comparable form of an absolute path: forward slashes, no trailing slash and, on Windows,
 * case-folded (`D:\a\B` and `d:/a/b/` compare equal there).
 */
export function pathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return p.replace(/\/+$/, '') || '/'
  const k = p.replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return (/^[A-Za-z]:$/.test(k) ? k + '/' : k || '/').toLowerCase()
}

/** True when `child` is `root` or lies under it, comparing path keys at segment boundaries. */
export function pathWithin(child: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const c = pathKey(child, platform)
  const r = pathKey(root, platform)
  return c === r || c.startsWith(r.endsWith('/') ? r : r + '/')
}

/** `(dev, ino)` of a regular file `target` names (no symlink followed at the leaf), or null. */
export function fileIdentity(target: string): string | null {
  try {
    const st = fs.lstatSync(target)
    return st.isFile() ? st.dev + ':' + st.ino : null
  } catch {
    return null
  }
}
