// Compact formatters for a 260–340 px sidebar. Pure; shared by the panel and tests.

import type { BucketTuple } from './protocol.ts'

/** 950 -> "950", 14_200 -> "14.2k", 6_170_000 -> "6.17M", 1.2e9 -> "1.20B". */
export function fmtTokens(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  if (a < 1000) return String(Math.round(v))
  if (a < 100_000) return trim((v / 1000).toFixed(1)) + 'k'
  if (a < 1_000_000) return Math.round(v / 1000) + 'k'
  if (a < 1e9) return (v / 1e6).toFixed(a < 1e7 ? 2 : 1) + 'M'
  return (v / 1e9).toFixed(2) + 'B'
}

function trim(s: string): string {
  return s.endsWith('.0') ? s.slice(0, -2) : s
}

/** tok/s with one decimal under 1000, else whole numbers; null -> "—". */
export function fmtRate(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return v >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1)
}

export function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return (v * 100).toFixed(digits) + '%'
}

export const gross = (b: BucketTuple): number => b[0] + b[1] + b[2] + b[3]

export function cacheHit(b: BucketTuple): number | null {
  const d = b[0] + b[1] + b[2]
  return d > 0 ? b[1] / d : null
}

/** Model ids, shortened for a narrow column: "claude-opus-5-5" -> "opus-5-5". */
export function shortModel(m: string | null | undefined): string {
  if (!m) return ''
  return m.replace(/^claude-/, '').replace(/-\d{8}$/, '').slice(0, 24)
}

/** Context occupancy percent (0..100, integer), or null when the window is unknown. */
export function contextPct(ctx: [number, number] | null): number | null {
  if (!ctx || ctx[1] <= 0) return null
  return Math.max(0, Math.min(100, Math.round((ctx[0] / ctx[1]) * 100)))
}

const AGENT_LABEL: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  opencode2: 'OpenCode',
  cursor: 'Cursor',
  copilot: 'Copilot',
  grok: 'Grok',
  kimi: 'Kimi',
  'qwen-code': 'Qwen',
  gemini: 'Gemini'
}
export const agentLabel = (k: string): string => AGENT_LABEL[k] ?? (k ? k[0].toUpperCase() + k.slice(1) : 'Agent')

export type UiLang = 'en' | 'zh'

export function detectLang(locale: string | null | undefined): UiLang {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/** Code-point middle truncation (`claude-…5-5`) so distinguishing suffixes stay visible. */
export function midEllipsis(s: string, maxChars = 22): string {
  const cps = [...s]
  if (cps.length <= maxChars) return s
  if (maxChars <= 3) return cps.slice(0, maxChars).join('')
  const head = Math.ceil((maxChars - 1) / 2)
  const tail = Math.floor((maxChars - 1) / 2)
  return cps.slice(0, head).join('') + '…' + cps.slice(cps.length - tail).join('')
}

/** Compact duration: `6.1s`, `24s`, `2m 05s`, `1h 04m`. */
export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  const sec = ms / 1000
  if (sec < 10) return sec.toFixed(1) + 's'
  if (sec < 60) return Math.round(sec) + 's'
  const m = Math.floor(sec / 60)
  const remS = Math.round(sec - m * 60)
  if (m < 60) return remS > 0 ? `${m}m ${String(remS).padStart(2, '0')}s` : `${m}m`
  const h = Math.floor(m / 60)
  const remM = m - h * 60
  return remM > 0 ? `${h}h ${String(remM).padStart(2, '0')}m` : `${h}h`
}

/** Plain relative age without timers when idle; short and unambiguous. */
export function fmtAgo(atMs: number, nowMs: number, lang: UiLang = 'en'): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return '—'
  const diffSec = Math.max(0, Math.round((nowMs - atMs) / 1000))
  if (diffSec < 3) return lang === 'zh' ? '刚刚' : 'just now'
  if (diffSec < 60) return lang === 'zh' ? `${diffSec} 秒前` : `${diffSec}s ago`
  const m = Math.floor(diffSec / 60)
  if (m < 60) return lang === 'zh' ? `${m} 分钟前` : `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return lang === 'zh' ? `${h} 小时前` : `${h}h ago`
  const d = Math.floor(h / 24)
  return lang === 'zh' ? `${d} 天前` : `${d}d ago`
}
