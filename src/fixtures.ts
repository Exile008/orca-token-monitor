// Synthetic snapshots for `orca plugin check` scenarios and tests. No real transcript content.

import { SNAPSHOT_VERSION, type TelemetrySnapshot } from './protocol.ts'

export const FIXTURE_WS = 'repo-fixture::/tmp/token-monitor-fixture'
const T0 = Date.UTC(2026, 11, 8, 12, 0, 0)

export function baseSnapshot(over: Partial<TelemetrySnapshot> = {}): TelemetrySnapshot {
  return {
    v: SNAPSHOT_VERSION,
    rev: 1,
    ws: FIXTURE_WS,
    sel: 'all',
    at: T0,
    isRemote: false,
    degraded: false,
    backfilling: false,
    mode: 'IDLE',
    tps: null,
    live: 0,
    peak: null,
    lastTurnTps: null,
    gen: null,
    spark: '',
    sparkKind: 'none',
    stepsBase: 0,
    steps: [],
    working: 0,
    b: [0, 0, 0, 0, 0],
    g: 0,
    ctx: null,
    quota: null,
    agents: [],
    sessions: [],
    sessionN: 0,
    ...over
  }
}

export const emptySnapshot = (): TelemetrySnapshot => baseSnapshot()

export function liveSnapshot(now = Date.now()): TelemetrySnapshot {
  const base = now - 108_000
  return baseSnapshot({
    at: now,
    mode: 'LIVE',
    tps: 114.2,
    live: 114.2,
    peak: 182.6,
    lastTurnTps: 88.1,
    gen: now - 12_000,
    spark: '▁▁▂▃▅▆▇█▆▅▃▂▁▁▂▄▆▇█▇▅▃▂▁',
    sparkKind: 'live-120s',
    stepsBase: base,
    steps: [
      [0, 8_400, 740, 0, 0],
      [16_000, 12_200, 1_190, 0, 0],
      [22_000, 9_500, 396, 1, 0],
      [40_000, 14_800, 2_702, 0, 0],
      [58_000, 7_600, 318, 1, 0],
      [71_000, 11_400, 1_240, 0, 0],
      [88_000, 8_000, 914, 0, 0]
    ],
    working: 2,
    b: [14_200, 6_170_000, 147_800, 70_100, 3_900],
    g: 6_402_100 + 210_000,
    ctx: [148_000, 475_000],
    quota: 42,
    agents: [
      {
        k: 'claude',
        m: 'claude-opus-5-5',
        tps: 96.4,
        last: 88.1,
        b: [9_100, 5_200_000, 120_000, 52_000, 3_900],
        g: 5_381_100,
        pct: 81,
        w: true,
        subs: [
          { m: 'claude-sonnet-5-5', out: 8_400, tps: 61.2 },
          { m: 'claude-haiku-5-5', out: 2_100, tps: null }
        ],
        subN: 2
      },
      {
        k: 'codex',
        m: 'gpt-6.2-astra',
        tps: 41.7,
        last: 39.9,
        b: [4_800, 950_000, 27_800, 17_300, 0],
        g: 999_900,
        pct: 15,
        w: true,
        subs: [],
        subN: 0
      },
      { k: 'antigravity', m: 'gemini-4-carbon-high', tps: null, last: 55.0, b: [300, 20_000, 0, 800, 0], g: 21_100, pct: 1, w: false, subs: [], subN: 0 },
      { k: 'opencode', m: '', tps: null, last: null, b: null, g: 210_000, pct: 3, w: false, subs: [], subN: 0 }
    ],
    sessions: [
      { id: 's-claude-1', k: 'claude', t: 'Fix auth token refresh', tps: 96.4, g: 5_381_100, u: now - 2_000, w: true },
      { id: 's-codex-1', k: 'codex', t: 'Review resolver', tps: 41.7, g: 999_900, u: now - 5_000, w: true },
      { id: 's-agy-1', k: 'antigravity', t: 'Plan migration', tps: null, g: 21_100, u: now - 3_600_000, w: false },
      { id: 's-oc-1', k: 'opencode', t: 'Docs pass', tps: null, g: 210_000, u: now - 86_400_000, w: false }
    ],
    sessionN: 4
  })
}

export function idleSnapshot(now = Date.now()): TelemetrySnapshot {
  const base = now - 660_000
  return baseSnapshot({
    at: now,
    mode: 'LAST_TURN',
    tps: 88.1,
    live: 0,
    peak: 142.3,
    lastTurnTps: 88.1,
    spark: '▂▃▅▇█▆▅▃▂▂▃▅▆▇▆▅▄▃▂▂▃▄▅▃',
    sparkKind: 'turn-steps',
    stepsBase: base,
    steps: [
      [0, 6_200, 490, 0, 0],
      [14_000, 11_000, 1_565, 0, 0],
      [31_000, 9_400, 828, 0, 0],
      [48_000, 12_000, 1_012, 0, 0]
    ],
    b: [9_100, 5_200_000, 120_000, 52_000, 3_900],
    g: 5_381_100,
    ctx: [131_000, 0],
    agents: [
      { k: 'claude', m: 'claude-opus-5-5', tps: null, last: 88.1, b: [9_100, 5_200_000, 120_000, 52_000, 3_900], g: 5_381_100, pct: 100, w: false, subs: [], subN: 0 }
    ],
    sessions: [{ id: 's-claude-1', k: 'claude', t: 'Fix auth token refresh', tps: null, g: 5_381_100, u: now - 600_000, w: false }],
    sessionN: 1
  })
}

export function backfillingSnapshot(now = Date.now()): TelemetrySnapshot {
  const s = liveSnapshot(now)
  return { ...s, backfilling: true, b: [3_100, 1_900_000, 40_000, 21_000, 900], g: 1_964_100 }
}

export function remoteSnapshot(now = Date.now()): TelemetrySnapshot {
  return baseSnapshot({
    at: now,
    isRemote: true,
    working: 1,
    mode: 'LIVE',
    tps: null,
    gen: now - 30_000,
    g: 1_250_000,
    agents: [
      { k: 'claude', m: '', tps: null, last: null, b: null, g: 1_000_000, pct: 80, w: true, subs: [], subN: 0 },
      { k: 'codex', m: '', tps: null, last: null, b: null, g: 250_000, pct: 20, w: false, subs: [], subN: 0 }
    ],
    sessions: [
      { id: 'r-claude-1', k: 'claude', t: 'Remote build fix', tps: null, g: 1_000_000, u: now - 60_000, w: true },
      { id: 'r-codex-1', k: 'codex', t: 'Remote tests', tps: null, g: 250_000, u: now - 7_200_000, w: false }
    ],
    sessionN: 2
  })
}
