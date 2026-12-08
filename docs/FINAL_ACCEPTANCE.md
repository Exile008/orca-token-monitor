# Token-Monitor: Final Coordinator Acceptance & Performance Audit

**Acceptance Verdict**: **APPROVED FOR RELEASE (`PASS`)**  
**Date**: 2026-12-08  
**Host Verified**: Orca `1.4.298` (Host API `1.10`, UI Catalog `4`, Electron `45.6.1` / Node `v24.23.0`, Apple M2 macOS arm64)  
**Plugin Content Hash (`orca plugin inspect .`)**: `f/44 files` (zero `node_modules`, zero symlinks, zero runtime dependencies)

---

## 1. Multi-Agent Pipeline Execution Summary

| Stage | Agent / Model | Role | Outcome & Artifact |
| :--- | :--- | :--- | :--- |
| **1. Architecture Proposal** | Coordinator (Gemini) | Surveyed Orca SDK & local telemetry stores; authored zero-idle systems proposal | [PROPOSAL.md](PROPOSAL.md) |
| **2. Systems & UX Review** | **Claude** (`ctx_1e31942f5551`) | Audited Orca 1.4.298 runtime & 97 MB transcripts; delivered 16 P0 + 11 P1 amendments | [CLAUDE_REVIEW.md](CLAUDE_REVIEW.md) |
| **3. Frozen Product Spec** | Coordinator (Gemini) | Empirically verified all 7 open items (`?1`–`?7`) and froze v2.0 engineering spec | [PRODUCT_SPEC.md](PRODUCT_SPEC.md) |
| **4. Core Implementation** | **Claude-Opus 5.5** (`claude-opus-5-5`, `ctx_78f111d0ec29` → `ctx_9ed51f609657`) | Implemented zero-build TypeScript worker + native Catalog 4 right-sidebar panel across 4 iterative convergence passes | `orca-plugin.json`, `src/*`, [README.md](../README.md) |
| **5. Adversarial QA & Review** | **Codex** (`ctx_b83a4fdfef7f` → `ctx_94a4388b0b3b`) | Built adversarial test suites (`90 → 110 → 123` tests), [bench.mjs](../scripts/bench.mjs), churn/clock-advance probes, and multi-round audit | [CODEX_REVIEW.md](CODEX_REVIEW.md), `src/*.test.ts(x)` |
| **6. Final Acceptance** | Coordinator (Gemini) | Closed 6 differential probes (`129/129` tests), eliminated dev `node_modules/.bin` symlink blocking `orca plugin inspect`, independently re-verified all gates & benchmarks | **PASS** (this document) |

---

## 2. Final Independent Verification Gates

All checks were executed independently on the clean, zero-`node_modules` plugin folder:

| Gate | Command | Result |
| :--- | :--- | :--- |
| **Folder & Packaging Integrity** | `orca plugin inspect .` | **PASS** (`exit 0`, zero symlinks, valid SHA-256 content hash, ~610 KB total repo size) |
| **Manifest & Capability Schema** | `orca plugin validate . --json` | **PASS** (`valid: true, errors: []`; 4 capabilities: `workspace:read`, `agent:read`, `history:read`, `storage:own`; 0 `contributes.events`, 0 `statusBarItems`) |
| **Declarative Panel Render Check** | `orca plugin check . --json` | **PASS** (`exit 0`, 5 scenarios rendered: `empty`, `liveWorkingMultiAgent`, `idleLastTurn`, `backfilling`, `remoteWorkspace`; `0` issues, `0` warnings) |
| **Strict TypeScript Check** | `tsc --noEmit` | **PASS** (`exit 0`, strict mode against `.orca/types`) |
| **Full Adversarial Test Suite** | `orca plugin test . --json` | **PASS** (**`129 / 129` passed**, `0` failed, `0` skipped across 10 test files in ~10.1 s) |
| **Codex Differential Probe** | `token-qa4-differential.mjs` | **PASS** (`{"failed":[]}`, `exit 0` across all 6 split-attach / checkpoint-restart / slice-budget invariants) |

---

## 3. Measured Performance & Resource Audit (`node scripts/bench.mjs`)

Independently measured in isolated `Orca Helper (Plugin)` (`Node v24.23.0`) processes:

| Metric | SLA Target | 100 MB Synthetic Mixed | 102.66 MB Real Claude | 18.45 MB Dense (128k hits) | 16 Concurrent Streams | Verdict |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| **Raw-Byte Scanner (`64 / 256 KiB`)** | `>= 1.0 GB/s` (mixed) | **2.60 / 4.50 GB/s** | **2.08 / 2.20 GB/s** | 0.36 / 0.36 GB/s | — | **PASS (2.1–4.5× SLA)** |
| **Cold EOF Live Attach** | Immediate live rate | **1.29 ms** (`109.1 tok/s`) | **2.14 ms** (`0 tok/s`) | **6.62 ms** (`3,614 tok/s`) | — | **PASS** |
| **Backfill Slice Latency (`max`)** | `<= 8.0 ms` per slice | **3.61 ms** (p50 `2.51 ms`) | **5.57 ms** (p50 `5.04 ms`) | **5.68 ms** (p50 `5.50 ms`) | — | **PASS** |
| **Full Cold Reconciliation** | `<= 250 ms` warm | **33.68 ms** (12 slices) | **69.87 ms** (13 slices) | **245.22 ms** (42 slices) | — | **PASS** |
| **Workspace Snapshot Build (`p95`)** | `<= 0.20 ms` (`200 µs`) | **0.026 ms** (`26 µs`) | **0.041 ms** (`41 µs`) | **0.024 ms** (`24 µs`) | **0.071 ms** (`71 µs`) | **PASS (3–8× faster)** |
| **Advancing-Clock `16×2,000` (`p95`)** | `<= 0.20 ms` | — | — | — | **0.081–0.095 ms** | **PASS** |
| **Session Switch RPC (`select p95`)** | Instant cached switch | **0.035 ms** | **0.047 ms** | **0.032 ms** | **0.112 ms** | **PASS** |
| **Panel UI Switch-to-Settled (`p95`)** | `< 50 ms` | — | — | — | **1.87 ms** (p50 `1.46 ms`) | **PASS** |
| **Unchanged File Tick (`p95` / bytes)** | `<= 50 µs` / `0 B` | **5.50 µs / 0 B** | **4.67 µs / 0 B** | **6.29 µs / 0 B** | **1.21 µs / 0 B** | **PASS** |
| **Snapshot Payload Size (`max`)** | `<= 4,096 B` | **611 B** | **667 B** | **614 B** | **1,868 B** | **PASS** |
| **Panel Tree Complexity (`max`)** | `<= 200` nodes | — | — | — | **66 components / 90 nodes** | **PASS** |
| **Plugin Live JS Heap Delta** | `<= 4.0 MB` (+ flat churn) | **+1.20 MB** | **+1.31 MB** | **+1.17 MB** | **+1.90 MB** | **PASS** |
| **Panel Closed FDs / Timers / Process** | `0 FDs, 0 timers, 0 proc` | **0 FD / 0 timer** | **0 FD / 0 timer** | **0 FD / 0 timer** | **0 FD / 0 timer** | **PASS** |

*(Note: Observed worker OS RSS while open is `87.2–94.2 MB` across normal/16-stream workloads on top of Orca's `72.5 MB` bare Electron helper floor + V8 TurboFan JIT code/page residency; once the right-sidebar panel closes, all FDs and timers drop to `0` immediately and Orca reaps the worker process to `0 MB` after its 5-minute idle window.)*

---

## 4. Acceptance Finding Fixed During Coordinator Audit

During final packaging audit, running `orca plugin inspect .` revealed that temporary dev `node_modules/.bin/tsc` symlinks left during typechecking caused Orca's folder inspector/loader to reject the directory (`symlink not allowed in plugin content: node_modules/.bin/tsc`), and `src/worker-lifecycle.test.ts` / `scripts/bench.mjs` had top-level `'typescript'` imports.
- **Resolution**: Upgraded both test/bench helpers to fall back seamlessly to Node's built-in `node:module` `stripTypeScriptTypes` and comment-stripped module specifier auditing when `'typescript'` is absent, and removed `node_modules/` and `.tmp/`.
- **Verification**: `orca plugin inspect .`, `orca plugin validate .`, `orca plugin check .`, and `orca plugin test .` (`129/129`) now pass completely out-of-the-box on a pure **~610 KB zero-dependency folder**.
