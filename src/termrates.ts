// Remote fallback: live output speed estimated from an agent's terminal text.
//
// A workspace on an SSH host or a paired Orca server keeps its transcripts on that machine, out of
// the worker's reach, and Orca's session history lists only this computer's sessions. What Orca does
// relay is the agent's terminal. Claude Code's working line carries the turn's elapsed time and its
// running output-token count, e.g. `✻ Thinking… (1m 3s · ↓ 2.4k tokens · esc to interrupt)`, so
// sampling it gives an output rate. The count is rounded (`2.4k`), so rates are estimates and are
// shown as such; nothing else is read from the terminal and no text is kept.

export type TermReading = { tokens: number; elapsedMs: number | null }

const TOKENS_RE = /(?:^|[\s(·•|])(?:[↓↑⚒]\s*)?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([kKmM])?\s+tokens\b/
const ELAPSED_RE = /\((?:[^()]*?·\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(\d+)s\b/

/** The working line's token count (and elapsed time), searching the newest lines first. */
export function parseTerminalTokens(lines: readonly string[]): TermReading | null {
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < 12; i--) {
    const line = lines[i]
    if (!line || !line.trim()) continue
    seen++
    // Only an agent's live status line: it names the interrupt key or shows the output arrow.
    if (!/esc to interrupt|[↓↑⚒]\s*\d/i.test(line)) continue
    const m = TOKENS_RE.exec(line)
    if (!m) continue
    const base = Number(m[1].replace(/,/g, ''))
    if (!Number.isFinite(base)) continue
    const unit = (m[2] ?? '').toLowerCase()
    const tokens = Math.round(base * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1))
    const e = ELAPSED_RE.exec(line)
    const elapsedMs = e ? ((Number(e[1] ?? 0) * 60 + Number(e[2] ?? 0)) * 60 + Number(e[3])) * 1000 : null
    return { tokens, elapsedMs }
  }
  return null
}

export type TermTurn = { startMs: number; endMs: number; out: number }

const WINDOW_MS = 10_000
const MAX_TURNS = 12

/** One terminal's sampled counter: a short sample window, the open turn and recent finished turns. */
export class TerminalRate {
  private samples: { t: number; n: number }[] = []
  private turn: { startMs: number; out: number; lastMs: number } | null = null
  readonly turns: TermTurn[] = []
  lastReadMs = 0

  /** Feeds one reading (`null` when no working line is visible). Returns true if anything changed. */
  feed(r: TermReading | null, now: number): boolean {
    if (!r) {
      if (!this.turn) return false
      this.finish()
      return true
    }
    const t = this.turn
    // A smaller count, or an elapsed time that went backwards, starts a new turn.
    const elapsedStart = r.elapsedMs !== null ? now - r.elapsedMs : null
    if (t && (r.tokens < t.out || (elapsedStart !== null && elapsedStart > t.startMs + 3_000))) this.finish()
    if (!this.turn) {
      this.turn = { startMs: elapsedStart ?? now, out: r.tokens, lastMs: now }
      this.samples = [{ t: now, n: r.tokens }]
      return true
    }
    const changed = r.tokens !== this.turn.out
    this.turn.out = r.tokens
    this.turn.lastMs = now
    this.samples.push({ t: now, n: r.tokens })
    while (this.samples.length > 2 && now - this.samples[0].t > WINDOW_MS) this.samples.shift()
    return changed
  }

  private finish(): void {
    const t = this.turn
    this.turn = null
    this.samples = []
    if (t && t.out > 0 && t.lastMs > t.startMs) {
      this.turns.push({ startMs: t.startMs, endMs: t.lastMs, out: t.out })
      if (this.turns.length > MAX_TURNS) this.turns.shift()
    }
  }

  get active(): boolean {
    return this.turn !== null
  }

  /** Output tok/s over the sample window, else the open turn's average; null when idle. */
  rate(now: number): number | null {
    const t = this.turn
    if (!t || now - t.lastMs > 5_000) return null
    const s = this.samples
    if (s.length >= 2) {
      const first = s[0]
      const last = s[s.length - 1]
      const dt = (last.t - first.t) / 1000
      if (dt >= 2 && last.n > first.n) return (last.n - first.n) / dt
    }
    const dur = (t.lastMs - t.startMs) / 1000
    return dur >= 1 && t.out > 0 ? t.out / dur : null
  }

  /** The open turn so far, then the newest finished turn. */
  lastTurn(): TermTurn | null {
    if (this.turn && this.turn.out > 0) return { startMs: this.turn.startMs, endMs: this.turn.lastMs, out: this.turn.out }
    return this.turns.length ? this.turns[this.turns.length - 1] : null
  }

  /** Finished turns plus the open one, oldest first. */
  allTurns(): TermTurn[] {
    const open = this.turn && this.turn.out > 0 ? [{ startMs: this.turn.startMs, endMs: this.turn.lastMs, out: this.turn.out }] : []
    return [...this.turns, ...open]
  }
}

export const turnTps = (t: TermTurn | null): number | null => (t && t.endMs > t.startMs ? t.out / Math.max(1, (t.endMs - t.startMs) / 1000) : null)
