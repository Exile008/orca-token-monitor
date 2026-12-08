// Scenarios `orca plugin check` (and `orca plugin shot --scenario`) render. The worker is replaced
// by canned answers so each scenario is deterministic and reads no files.

import { defineCheck, type CheckScenario } from 'orca/testing'
import { FIXTURE_WS, backfillingSnapshot, emptySnapshot, idleSnapshot, liveSnapshot, remoteSnapshot } from './fixtures.ts'
import type { TelemetrySnapshot } from './protocol.ts'

const context = { workspaceId: FIXTURE_WS, branch: 'main', displayName: 'fixture', terminals: [] }

function scenario(snapshot: TelemetrySnapshot, extra: Partial<CheckScenario> = {}): CheckScenario {
  return {
    results: { 'workspace.readContext': context, 'agents.list': { agents: [] } },
    requests: {
      'telemetry.select': { ok: true, snapshot },
      'telemetry.poke': { ok: true },
      'telemetry.attach': () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, reason: 'expired' }), 20))
    },
    ...extra
  }
}

export default defineCheck({
  empty: scenario(emptySnapshot()),
  liveWorkingMultiAgent: scenario(liveSnapshot()),
  idleLastTurn: scenario(idleSnapshot(), { persisted: { workspace: { 'lastSnapshot.v1': idleSnapshot() } } }),
  backfilling: scenario(backfillingSnapshot()),
  remoteWorkspace: scenario(remoteSnapshot())
})
