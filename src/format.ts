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
