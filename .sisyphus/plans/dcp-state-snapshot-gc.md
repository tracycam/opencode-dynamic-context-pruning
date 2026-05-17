# DCP State-as-Snapshot Reachability GC + Transactional Compress

## TL;DR

> **Quick Summary**: Stop DCP session-state files from growing unbounded across compressions/rollups by enforcing the invariant that persisted state is a *bounded current-rendering snapshot*, not an append-only ledger. Reachability GC follows only `refBlockIds`; `consumedBlockIds` is supersession metadata, not a graph edge. Serialize-time GC stops the bleed; `/dcp vacuum` + on-load auto-migrate cleans existing fleet (3319 sessions); transactional compress with hard budgets prevents future regression.
>
> **Deliverables**:
> - `lib/state/gc.ts` (new): pure `compactPruneMessagesState` helper (reachability + reindex) shared by serialize, vacuum, on-load
> - `lib/state/utils.ts`: `serializePruneMessagesState` runs GC pre-write (env-gated by `OPENCODE_DCP_GC`)
> - `lib/state/persistence.ts`: top-level `prune.snapshot.version` marker, atomic tmp+rename writes, `.bak` retention with 7-day TTL
> - `lib/commands/vacuum.ts` (new): `/dcp vacuum` with lock + dry-run + before/after report
> - `lib/compress/state.ts`: `wrapCompressedSummary` placeholder backfill for range-mode AND **squash semantics confirmed** for block-rollup-mode (`refBlockIds` stays `[]`, fix hardcoded `summaryTokens=0`); draft-state transactional shallow-clone
> - `lib/compress/pipeline.ts`: `rebasePlannedCompression` checks inactive `consumedBlockIds`; `reloadLatestState` merges rebuilt `byMessageId`
> - `lib/compress/summary-limits.ts`: budgets (maxStoredBlockBytes 128 KiB, maxSerializedStateBytes 1 MiB, maxBlocksPerSession 512, maxRollupRatio 0.80, bodyLeakGuard 2 KiB)
> - `lib/commands/decompress.ts` + `lib/commands/recompress.ts`: squash decompress restores raw messages; recompress handles GC'd inactive gracefully
> - 11 new `tests/*.test.ts` (node:test) covering GC reachability, rollup regression, rebase conflict, placeholder backfill, vacuum, migration, decompress/recompress UX, transactional budgets, concurrent vacuum+compress, atomic write, byMessageId consumer correctness
> - Production sample-100 dry-run + re-baseline of `ses_1d3a77f50ffeaS1NcyP2XlA9lB`
> - Deployed via `oc-switch build → test → switch`
> - New PR on fork branch `feat/state-snapshot-gc` (separate from PR #530)
>
> **Estimated Effort**: Large (3-5 days)
> **Parallel Execution**: YES — 8 waves (including Phase 0)
> **Critical Path**: T0d → T1 → T6 → T9 → T16 → T19 → T30 → T32 → F1-F4 → user okay
> **Absorbs**: snowball-fix F1-F4 (avoids rubber-stamping the residual snowball-fix gaps: range-mode dedup never engaged, `summaryTokens=0` hardcoding in block-rollup, no serialize-time GC)

---

## Context

### Original Request
"看一下的 dcp opencode oma 源码和 ocswitch，分析，session ses_1d3a77f50ffeaS1NcyP2XlA9lB 为什么越压缩越大" — followed by "怎样才是正确的处理方式", "原文难道不应该被移除吗", "rollup 反复生成新的大摘要这是谁干的", "谁写的", "这套机制怎么改才能根本性解决问题", "你认可吗？这是正道吗", and finally "跟Oracle讨论可行性和潜在问题后，生成计划".

User wants a fundamental architectural fix that prevents DCP session state files from growing unbounded with each compression/rollup. Existing `dcp-snowball-fix.md` plan is the foundation (T1-T27 [x], F1-F4 [ ]); this plan complements it by fixing the residual snowball-fix gaps (range-mode placeholder backfill, `summaryTokens=0` hardcoding) AND adding reachability GC + transactional compress + migration tooling. Block-rollup retains intentional squash semantics (`refBlockIds = []`).

### Interview Summary

**Key Decisions** (from compressed discussion):
- DCP state = current rendering snapshot, NOT append-only history ledger.
- Raw OpenCode messages remain audit truth; DCP discards inactive blocks at serialize time.
- Rollup binary: squash (default, GC consumed) OR structural DAG (refBlockIds populated). NO third option of "fresh prose + retain consumed bodies".
- "状态机不变量是根，prompt 是叶" — mechanism level, not prompt level.

**Investigation Findings**:
- Target session `ses_1d3a77f50ffeaS1NcyP2XlA9lB.json`: 869,676 bytes, 66 blocks (1 active b66, 65 inactive retained), 9 rollups (b44→b45→b47→b52→b57→b60→b62→b64→b66), 402,050 chars of summary text, ALL blocks have `refBlockIds: []` (DAG dedup never engaged).
- Bloat channels: (1) `lib/state/utils.ts:48-76` `serializePruneMessagesState` iterates ALL blocks; (2) `lib/compress/state.ts:159-171` `wrapCompressedSummary` hard-codes `refBlockIds: []` for block-rollup mode; (3) `applyCompressionState` deactivates but never deletes.
- Fleet: `~/.local/share/opencode/storage/plugin/dcp/*.json` has 3,319 session files in production.

**Existing Implementation State** (snowball-fix `.sisyphus/plans/dcp-snowball-fix.md`):
- T1-T27 [x] complete per checkboxes (verified by commits between 2026-05-15 and 2026-05-16).
  - **Exception**: snowball-fix plan line 810 shows `T13 [ ]` un-checked. New plan does NOT absorb T13 (out of scope); leaves to snowball-fix owner. New plan does not depend on T13.
- F1-F4 [ ] pending — **absorbed** into this plan's Final Wave per Metis recommendation.
- Snowball-fix introduced refBlockIds + dedup + lock + renderer + rollup mode, but the rollup mode's `refBlockIds: []` design + serializer-iterates-all combine to leak.

### Oracle Review (synchronous, accepted)
- Implementation order: pure GC helper → block-rollup rebase fix → serialize-wired GC (stop-bleed) → vacuum + migrate → transactional gates last (measure post-GC shape).
- Reachability rule: `refBlockIds` = authoritative child allowlist (renderer.ts:74 confirms); `consumedBlockIds` = supersession metadata, NOT a graph edge.
- Identified hidden bugs (in scope):
  - (a) `rebasePlannedCompression` (`pipeline.ts:120-142`) checks only `selection.requiredBlockIds`; block-rollup sets that to `[]` → concurrent rollups can consume already-inactive blocks. Fix: also check `consumedBlockIds`.
  - (b) `wrapCompressedSummary` (`state.ts:159-171`) doesn't backfill `refBlockIds` from `(bN)` placeholders in summary text → GC may delete a child still textually referenced. Fix: parse placeholders, backfill.
  - (c) `reloadLatestState` (`pipeline.ts:113-117`) reloads `blocksById`/`activeBlockIds` but NOT `byMessageId` → after GC/reindex, in-memory `byMessageId` is stale. Fix: also reload rebuilt `byMessageId`.
  - (d) Hook-triggered saves in `persistence.ts:152` are outside compression lock → vacuum/migration must use same lock and atomic tmp+rename.
- Budget defaults (post-GC commit boundary only): 128 KiB stored block, 1 MiB serialized state, 512 max blocks, 0.80 rollup ratio, 2 KiB body leak.
- Decompress policy: squash decompress restores raw OpenCode messages, NOT child DCP summaries. `deactivatedByUser` blocks preserved as extra GC roots (preserves `/dcp recompress` UX).
- Subagent isolation OK (sessionId-keyed; `parentID` only used in `utils.ts:78`).

### Metis Review (gap analysis, applied)

**Invalidated assumption**: byMessageId is used in **14** non-test source files, not 4. Includes `lib/ui/notification.ts`, `lib/commands/{stats,context,decompress,recompress}.ts`, `lib/messages/sync.ts`, `lib/compress/protected-content.ts`, plus internal state files. T0d audit task + T14 verification task added.

**Critical clarifications captured as defaults**:
- Branch: `feat/state-snapshot-gc` off current `feat/blockids-rollup` HEAD (NEW PR, not appended to #530).
- F1-F4 absorption: YES. Snowball-fix F1-F4 superseded by this plan's Final Wave.
- Rollup binary: **squash** default per ultrabrain consensus (children GC'd, rollup body absorbs). DAG mode also supported when `refBlockIds` is populated (kept for range-mode dedup).
- Migration: fail-soft + atomic tmp+rename + `.bak` retention 7-day TTL + env kill-switch `OPENCODE_DCP_GC=0` to disable.
- Budget breach: log+continue in production; throws under `OPENCODE_DCP_BUDGET_STRICT=1` (used by tests).
- `prune.snapshot.version` marker (NOT reusing top-level `schemaVersion: 1`).
- `(bN)` backfill grammar-constrained (parser-driven, not regex over arbitrary body text).
- Sample-100 production dry-run mandatory before deploy.

---

## Work Objectives

### Core Objective
Make persisted DCP state a bounded current-rendering snapshot (reachable from active roots via `refBlockIds`, plus `deactivatedByUser` roots). Eliminate unbounded growth across rollups while preserving `/dcp recompress` UX, subagent isolation, and decompress capability via raw OpenCode messages.

### Concrete Deliverables
- `lib/state/gc.ts` (new): exports `compactPruneMessagesState(messagesState, opts): PruneMessagesState`
- `lib/state/utils.ts`: `serializePruneMessagesState` invokes GC pre-write
- `lib/state/persistence.ts`: `prune.snapshot.version` marker, atomic tmp+rename, `.bak` retention
- `lib/state/types.ts`: `PruneMessagesState` adds `snapshot?: { version: number }` field; CompressionBlock unchanged
- `lib/commands/vacuum.ts` (new): `/dcp vacuum [--dry-run]` command
- `lib/compress/state.ts`: `wrapCompressedSummary` placeholder backfill (range mode) + `summaryTokens` fix (block-rollup keeps squash `refBlockIds = []`) + draft-state transactional shallow-clone
- `lib/compress/pipeline.ts`: `rebasePlannedCompression` checks inactive `consumedBlockIds`; `reloadLatestState` merges `byMessageId`
- `lib/compress/summary-limits.ts`: budgets at commit boundary (post-GC)
- `lib/commands/decompress.ts`: squash decompress restores raw messages
- `lib/commands/recompress.ts` + `lib/commands/compression-targets.ts`: graceful when inactive blocks GC'd
- 11 new test files under `tests/`
- `.sisyphus/notes/bymessageid-consumer-audit.md` (T0d output)
- `.sisyphus/notes/branch-pr-strategy.md` (T0a output)
- `.sisyphus/notes/snowball-fix-f-absorption.md` (T0c output)
- `.sisyphus/notes/target-session-baseline.md` (T0b output)
- `.sisyphus/evidence/task-N-*.{txt,json,tsv}` per task
- Deployed via `oc-switch build → test → switch` to inactive DCP slot
- New PR on `feat/state-snapshot-gc`

### Definition of Done
- [ ] `npm test` in `~/opencode-dynamic-context-pruning` passes (0 new failures across all 11 new test files + existing snowball-fix tests)
- [ ] `npm run typecheck` clean (0 errors)
- [ ] After 10 sequential rollups on a fresh session, file size ≤ 1.5 × size after first rollup (snowball-rollup-regression bound)
- [ ] Sample-100 production dry-run: 0 throws, ≥ 95% sessions shrink or stay equal, 100% active-block render bit-identical pre/post
- [ ] Target session `ses_1d3a77f50ffeaS1NcyP2XlA9lB.json` post-vacuum: ≤ 100 KB, only b66 + any deactivatedByUser blocks remain
- [ ] DCP slot deployed via `oc-switch` (not direct `cp`)
- [ ] 24h production smoke: no new outliers > 500 KB across v2-schema sessions
- [ ] New PR opened on `feat/state-snapshot-gc`, body documents the fix
- [ ] All 4 absorbed Final Wave reviewers (F1-F4) APPROVE BOTH snowball-fix + this plan's Must Have/Must NOT Have
- [ ] User explicit "okay" after Final Wave

### Must Have
- Pure `compactPruneMessagesState` helper that traverses ONLY `refBlockIds` for reachability
- `deactivatedByUser === true` blocks preserved as extra GC roots (recompress UX)
- byMessageId rebuilt from kept blocks; tokenCount preserved when entry survives
- Block-rollup mode keeps `refBlockIds = []` (intentional squash semantics: consumed children become unreachable via active roots, GC'd by compactor; rollup's stored summary is canonical). Real bug fixed: hardcoded `summaryTokens = 0` becomes computed.
- `wrapCompressedSummary` range-mode: parser-driven `(bN)` extraction backfills missing `refBlockIds`
- `rebasePlannedCompression` rejects when ANY inactive ID appears in either `requiredBlockIds` OR `consumedBlockIds`
- `reloadLatestState` merges rebuilt `byMessageId` from disk (last-write-wins for entries)
- Top-level `prune.snapshot.version` marker (NEW field, not overload of `schemaVersion`)
- Atomic write: tmp file + rename + fsync. `.bak` retention with 7-day TTL.
- `/dcp vacuum` command with lock + dry-run + report
- On-load auto-migrate gated by `prune.snapshot.version` < current; fail-soft on corruption (keep loaded as legacy, log warning, no GC)
- Env kill-switch: `OPENCODE_DCP_GC=0` disables all GC paths (serialize, vacuum, on-load)
- Squash decompress restores raw OpenCode messages (not child summaries)
- Recompress UX preserved: `compression-targets.ts:80` handles missing inactive blocks gracefully
- Transactional commit: shallow-clone draft state, validate, GC, measure, commit OR reject
- Budget gates at commit boundary post-GC: 128 KiB block / 1 MiB state / 512 blocks / 0.80 ratio / 2 KiB body leak
- Budget breach default: log+continue. `OPENCODE_DCP_BUDGET_STRICT=1` makes them throw (test env).
- All save paths use existing `lib/state/lock.ts` primitive (vacuum and compress share the lock)
- Sample-100 production dry-run before deploy
- F1-F4 absorbed from snowball-fix; one unified verification surface

### Must NOT Have (Guardrails)
- **No "retention policy"** — user said snapshot, not history. No "keep last N inactive blocks for diagnostics."
- **No new `/dcp ` commands** beyond `/dcp vacuum`. Resist `/dcp gc`, `/dcp inspect-bleed`, `/dcp prune-history`.
- **No `byMessageId` schema changes** — rebuild logic only, no new fields, no renamed fields.
- **No refactoring** of `decompress`/`recompress` flows beyond what's needed for GC'd inactive handling.
- **No multi-tier hierarchical compression** (Oracle rejection from snowball-fix Round 2 stands).
- **No telemetry / metrics** additions to GC path.
- **No `bun test`** — `node:test` only (snowball-fix rule inherits).
- **No undo journal** — shallow-clone draft state pattern only.
- **No reuse of top-level `schemaVersion`** for snapshot version marker.
- **No regex-over-arbitrary-text** for placeholder backfill — must be grammar-constrained to the structural-ref token position.
- **No GC of any block** with `deactivatedByUser === true` (preserve recompress UX).
- **No deletion of `byMessageId` entry** whose `activeBlockIds.length > 0`.
- **No session lock held** during model API calls.
- **No on-load migration** without env kill-switch.
- **No push to remote** until snowball-fix F1-F4 absorbed AND this plan's Final Wave passes.
- **No vacuum across parent/child subagent sessions** (key by sessionId only).
- **No direct writes** to `~/.cache/opencode/node_modules/@tarquinen/opencode-dcp` (use `oc-switch`).
- **No build into active slot** — always inactive, switch only after `oc-switch test dcp` passes.
- **No `--force-with-lease` push** unless explicitly requested.
- **No `oc-switch ship dcp`** until all phases + Final Wave pass.
- **No changes** to OMA, opencode core, reasoning-strip, prompts (except prompt nudge improvements explicitly listed in scope), strategies.
- **No top-level `schemaVersion` bump** (stays at 1).
- **No new `(bN)` semantic** beyond existing placeholder form.
- **No "fix block-rollup once and for all" creep** — explicit fix is `summaryTokens=0` correction + GC compatibility. Squash `refBlockIds=[]` is preserved. No alternate rollup modes, two-tier rollups, DAG retention of consumed children.

---

## Verification Strategy (MANDATORY)

> **ZERO HUMAN INTERVENTION** — ALL verification is agent-executed. Acceptance criteria requiring "user manually tests/confirms" are FORBIDDEN.

### Test Decision
- **Infrastructure exists**: YES
- **Automated tests**: TDD — RED → GREEN → REFACTOR per task
- **Framework**: `node:test` (NOT `bun test`; snowball-fix rule inherits)
- **Runner**: `npm test` from `~/opencode-dynamic-context-pruning`
- **Pattern**: Flat `test("name", async () => { ... })` blocks, `XDG_DATA_HOME` + `process.pid` isolation (see `tests/compress-range.test.ts:1-19`)
- **Assertion style**: `assert from "node:assert/strict"`

### QA Policy
Every task includes agent-executed QA scenarios. Evidence saved to `.sisyphus/evidence/task-{N}-{scenario-slug}.{ext}`.

- **Library/Module**: Bash + `npm test --` for targeted file runs
- **LSP**: `lsp_diagnostics` after every edit, before declaring task complete
- **Production**: jq/du/find queries against `~/.local/share/opencode/storage/plugin/dcp/`
- **Lock semantics**: Two-process spawn test via `child_process.fork`
- **Sample dry-run**: 100 random production sessions copied to tmpdir, migration run, jq verification

---

## Execution Strategy

### Parallel Execution Waves

```
Phase 0 / Wave 0 (Markdown audits — all parallel, no deps):
├── T0a: Reconcile branch + PR strategy [quick]
├── T0b: Re-baseline target session diagnostic [quick]
├── T0c: Absorb snowball-fix F1-F4 cross-reference [quick]
└── T0d: byMessageId 14-consumer audit [quick]

Wave 1 / Foundation (parallel, code, depend: T0d):
├── T1: lib/state/gc.ts compactPruneMessagesState [unspecified-high]
├── T2: wrapCompressedSummary range-mode placeholder backfill [unspecified-high]
├── T3: wrapCompressedSummary block-rollup squash semantics + summaryTokens fix [quick]
├── T4: rebasePlannedCompression check inactive consumedBlockIds [quick]
└── T5: reloadLatestState merges byMessageId [quick]

Wave 2 / Wiring (depend on Wave 1):
├── T6: Wire compact into serializePruneMessagesState (env-gated) [quick]
├── T7: prune.snapshot.version marker (types + persistence) [quick]
└── T8: Atomic write tmp+rename + .bak retention [unspecified-high]

Wave 3 / Commands (depend on Wave 2):
├── T9: /dcp vacuum command [unspecified-high]
├── T10: On-load auto-migrate (fail-soft) [unspecified-high]
├── T11: Logger rate-limit for migration warnings [quick]
├── T12: /dcp decompress raw-restore semantic [unspecified-high]
└── T13: /dcp recompress + compression-targets graceful missing-inactive [unspecified-high]

Wave 4 / Audit & Transactional (depend on Wave 1-3):
├── T14: byMessageId 14-consumer post-rebuild contract verification [unspecified-high]
├── T15: Hook saves lock audit [unspecified-high]
├── T16: Draft state shallow-clone for transactional compress [unspecified-high]
├── T17: Budget gates at commit boundary [unspecified-high]
└── T18: Body leak guard formal impl [unspecified-high]

Wave 5 / Tests (depend on Wave 1-4 modules touched):
├── T19: tests/state-gc.test.ts [unspecified-high]
├── T20: tests/snowball-rollup-regression.test.ts [unspecified-high]
├── T21: tests/rebase-conflict.test.ts [quick]
├── T22: tests/placeholder-backfill.test.ts [quick]
├── T23: tests/dcp-vacuum.test.ts [unspecified-high]
├── T24: tests/migrate-on-load.test.ts [unspecified-high]
├── T25: tests/decompress-recompress-ux.test.ts [unspecified-high]
├── T26: tests/transactional-budget.test.ts [unspecified-high]
├── T27: tests/concurrent-vacuum-compress.test.ts [unspecified-high]
├── T28: tests/atomic-write.test.ts [unspecified-high]
└── T29: tests/bymessageid-consumers.test.ts [unspecified-high]

Wave 6 / Production dry-run (depend on Wave 5):
├── T30: Sample-100 prod dry-run [unspecified-high]
└── T31: Re-baseline target session post-vacuum [quick]

Wave 7 / Deploy (depend on Wave 6):
├── T32: oc-switch build dcp <inactive-slot> [quick]
├── T33: oc-switch test dcp <slot> [quick]
├── T34: oc-switch dcp <slot> + verify symlink [quick]
├── T35: 24h production smoke (du + jq) [quick]
└── T36: Atomic commits + push to feat/state-snapshot-gc + open PR [quick]

Wave FINAL (Absorbed F1-F4 — depend on Wave 7):
├── F1: Plan compliance audit covering BOTH plans (oracle)
├── F2: Code quality review merged tree (unspecified-high)
├── F3: Real manual QA covering BOTH plans + production smoke (unspecified-high)
└── F4: Scope fidelity check across BOTH plans (deep)
-> Present results -> User explicit "okay"

Critical Path: T0d → T1 → T6 → T9 → T16 → T19 → T30 → T32 → F1-F4 → user okay
Parallel Speedup: ~65% faster than sequential
Max Concurrent: 5 (Wave 4)
```

### Dependency Matrix

- **T0a-T0c**: — | blocks: documentation only, F-wave context
- **T0d**: — | blocks T14
- **T1 (gc helper)**: T0d | blocks T6, T9, T10, T16, T19, T29
- **T2 (range placeholder backfill)**: — | blocks T22
- **T3 (block-rollup refs)**: — | blocks T20
- **T4 (rebase fix)**: — | blocks T21
- **T5 (reload byMessageId)**: — | blocks T14, T27
- **T6 (serialize GC)**: T1 | blocks T28
- **T7 (snapshot.version)**: T1 | blocks T10
- **T8 (atomic write)**: T7 | blocks T28
- **T9 (/dcp vacuum)**: T1, T8 | blocks T23, T31
- **T10 (on-load migrate)**: T1, T7, T8 | blocks T24
- **T11 (logger rate-limit)**: T10 | blocks T24
- **T12 (decompress)**: T1 | blocks T25
- **T13 (recompress)**: T1, T12 | blocks T25
- **T14 (byMessageId verify)**: T0d, T1, T5 | blocks T29
- **T15 (hook saves audit)**: T8 | blocks T27
- **T16 (draft state)**: T1 | blocks T17, T26
- **T17 (budget gates)**: T16 | blocks T26
- **T18 (body leak)**: T17 | blocks T26
- **T19-T29 (tests)**: per-task deps above | block T30
- **T30 (sample-100)**: T19-T29 | blocks T31, T32
- **T31 (re-baseline)**: T9, T30 | blocks T32
- **T32-T34 (oc-switch)**: T30, T31 | block T35
- **T35 (24h smoke)**: T34 | blocks T36
- **T36 (commits+push)**: T35 | blocks F1-F4

### Agent Dispatch Summary

- **Wave 0** (4): T0a-T0d → `quick` (markdown audits)
- **Wave 1** (5): T1, T2 → `unspecified-high`; T3, T4, T5 → `quick`
- **Wave 2** (3): T6, T7 → `quick`; T8 → `unspecified-high`
- **Wave 3** (5): T9, T10, T12, T13 → `unspecified-high`; T11 → `quick`
- **Wave 4** (5): T14-T18 → `unspecified-high`
- **Wave 5** (11): T19, T20, T23, T24, T25, T26, T27, T28, T29 → `unspecified-high`; T21, T22 → `quick`
- **Wave 6** (2): T30 → `unspecified-high`; T31 → `quick`
- **Wave 7** (5): T32-T36 → `quick`
- **FINAL** (4): F1 → `oracle`, F2 → `unspecified-high`, F3 → `unspecified-high`, F4 → `deep`

---

## Phase 0 Cross-Task Contracts (MUST READ BEFORE OTHER TASKS)

These contracts encode the architectural invariants every implementer must respect. They override task-level descriptions where they conflict.

### Contract α: Reachability Source-of-Truth

**Authoritative**: `refBlockIds`. Renderer (`lib/compress/renderer.ts:74`) already treats it as the child allowlist.

**Supersession metadata, NOT a graph edge**: `consumedBlockIds`. Used to deactivate via `applyCompressionState:281-306`. GC must NOT follow.

**Rule for block-rollup mode**: `wrapCompressedSummary` keeps `refBlockIds = []` for the block-rollup branch (intentional squash). Consumed children are deactivated (`active=false`, recorded under `consumedBlockIds` as supersession metadata) but the rollup does NOT preserve them via `refBlockIds`. The compactor therefore drops consumed children whenever the rollup itself is the only active reachable ancestor. The rollup's stored summary is the canonical record; consumed children are not preserved on disk.

**Decompress UX under squash**: `/dcp decompress` (T12) sets `deactivatedByUser=true` on the rollup block; the rollup stays alive as a `deactivatedByUser` GC root, but consumed children are already gone. Raw OpenCode messages render in their place (Oracle finding b3: "decompressing a squash rollup restores raw OpenCode messages, not child summaries").

**Why squash (not DAG retention)**: Persisted state must be a bounded snapshot. Populating `refBlockIds = consumedBlockIds` would defeat reachability GC — the rollup would keep every consumed child alive forever, reproducing the unbounded-growth bug. Squash + raw-message-restore on decompress is the only design that satisfies the 1.5× snowball bound at T20.

### Contract β: byMessageId Rebuild Contract

**Rebuild trigger**: any `compactPruneMessagesState` call.

**Rebuild algorithm**:
1. Start with empty `byMessageId` Map.
2. For each KEPT block `b`:
   - For each `messageId` in `b.effectiveMessageIds`:
     - Get or create entry. Add `b.id` to `allBlockIds`. If `b.active`, also add to `activeBlockIds`. Preserve existing `tokenCount` from input state when present.
3. NEVER delete an entry whose `activeBlockIds.length > 0` post-rebuild.
4. Entries with no associated kept blocks are removed.

**Consumer audit (T0d)** must verify the **14 canonical consumers** of `byMessageId` (verified via `grep -rl 'byMessageId' lib --include='*.ts' | grep -v -E '\.test\.|\.spec\.' | sort -u`):

```
lib/ui/notification.ts
lib/compress/protected-content.ts
lib/compress/state.ts
lib/compress/message-utils.ts
lib/commands/decompress.ts
lib/commands/recompress.ts
lib/commands/stats.ts
lib/commands/context.ts
lib/messages/prune.ts
lib/messages/sync.ts
lib/state/utils.ts
lib/state/persistence.ts
lib/state/coverage.ts
lib/state/types.ts
```

All 14 must tolerate rebuilt-but-equivalent semantics. T14 verifies post-rebuild correctness via property test.

### Contract γ: Transactional Commit (Wave 4+)

**Critical section** inside `withSessionLock(sessionId, async () => { ... })`:
1. `reloadLatestState` — re-read disk, merge with in-memory (latest disk wins for blocks; in-memory wins for messageRefs/selections; rebuilt `byMessageId` from disk per Contract β; **T5 fix required**).
2. `rebasePlannedCompression` — reject if any inactive ID in `requiredBlockIds` OR `consumedBlockIds` (**T4 fix required**).
3. `previewBlockId` + `wrapCompressedSummary` — produces draft block with populated `refBlockIds` (range: backfilled from placeholders — T2; block-rollup: stays `[]` for squash, and `summaryTokens` is computed — T3).
4. **Draft state shallow-clone** (T16): `draftMessagesState = { ...messagesState, blocksById: new Map(messagesState.blocksById), byMessageId: new Map(messagesState.byMessageId), activeBlockIds: new Set(messagesState.activeBlockIds), activeByAnchorMessageId: new Map(messagesState.activeByAnchorMessageId) }`. Block/entry objects cloned only when about to mutate.
5. `applyCompressionState(draftMessagesState, ...)` — mutates draft, not live.
6. `compactPruneMessagesState(draftMessagesState)` — GC on draft (T1).
7. Budget gates against compacted draft (T17): rejects with `BudgetExceeded` if any threshold breached AND `OPENCODE_DCP_BUDGET_STRICT=1`; else logs and continues.
8. `persistCompressionState(state, sessionId)` — commits draft (assign Maps back), atomic tmp+rename (T8).
9. NOTIFICATIONS run OUTSIDE the lock (unchanged).

### Contract δ: prune.snapshot.version Marker

**Location**: `state.prune.snapshot = { version: 1 }`. Add to `PruneMessagesState` types.

**NOT**: top-level `schemaVersion` (stays at 1), block `schemaVersion` (already populated by snowball-fix).

**Migration rule**: on load, if `state.prune.snapshot?.version` is undefined or < current (1), run `compactPruneMessagesState` once, set `version: 1`, save atomically. Fail-soft: on any throw, keep loaded state as legacy (no GC), log warning, mark in stats.

**Env gates**:
- `OPENCODE_DCP_GC=0` → disable ALL GC paths (serialize, vacuum, on-load).
- `OPENCODE_DCP_BUDGET_STRICT=1` → budget breach throws instead of log+continue.

### Contract ε: Placeholder Backfill Grammar

**Input**: stored summary text (output of `wrapBlockSummary`).

**Algorithm** (parser, not raw regex):
1. Locate the structural-ref token positions in the summary (the marker pattern `(bN)` that appears as a standalone token surrounded by whitespace, punctuation, or line boundaries — NOT inside another word, NOT inside a code block, NOT inside quoted prose).
2. Extract numeric IDs.
3. Cross-check against `consumedBlocks` map — keep only IDs that exist as consumed.
4. Return as `refBlockIds`.

**Forbid**: matching `(bN)` anywhere in arbitrary prose (e.g., `"see (b3) for context"` in a human-readable line). Only structural-ref positions count.

---

## TODOs

> Implementation + Test = ONE Task. Never separate. EVERY task MUST have: Recommended Agent Profile + Parallelization info + QA Scenarios.

### Phase 0 — Reconcile Prior State (markdown-only)

- [x] T0a. **Reconcile branch + PR strategy**

  **What to do**:
  - Verify current branch is `feat/blockids-rollup` (snowball-fix HEAD).
  - Create new branch `feat/state-snapshot-gc` off `feat/blockids-rollup` HEAD. Do NOT push yet.
  - Update `.sisyphus/plans/dcp-snowball-fix.md` branch field to actual `feat/blockids-rollup` (it currently claims stale `fix/compress-summary-limits`).
  - Document branch chain in `.sisyphus/notes/branch-chain.md`: `main → feat/blockids-rollup (snowball-fix PR #530) → feat/state-snapshot-gc (this plan, new PR)`.
  - Confirm: new plan opens its own PR; does NOT append to #530.

  **Must NOT do**:
  - Push `feat/state-snapshot-gc` to remote before T36.
  - Modify snowball-fix commit history.
  - Rebase snowball-fix into new branch (keep linear chain).

  **Recommended Agent Profile**:
  - **Category**: `quick` — Branch reconcile + 2 short markdown edits, no code.
  - **Skills**: [`git-master`]
    - `git-master`: branch creation, branch chain documentation.
  - **Skills Evaluated but Omitted**: none (pure git+markdown).

  **Parallelization**: Can Run In Parallel: NO (must be first). Blocks: T0b, T0c, T0d. Blocked By: None.

  **References**:
  - `.sisyphus/plans/dcp-snowball-fix.md:1237` — Stale branch field to correct.
  - Pattern: snowball-fix Phase 0 reconcile style.

  **Acceptance Criteria**:
  - [ ] `git branch --show-current` reports `feat/state-snapshot-gc` after creation.
  - [ ] `git log -1 --format=%H feat/state-snapshot-gc` equals `git log -1 --format=%H feat/blockids-rollup` (branched from HEAD).
  - [ ] `grep "fix/compress-summary-limits" .sisyphus/plans/dcp-snowball-fix.md` returns zero lines.
  - [ ] `.sisyphus/notes/branch-chain.md` exists and documents chain.

  **QA Scenarios**:
  ```
  Scenario: Branch chain verified
    Tool: Bash
    Preconditions: On `feat/blockids-rollup`, tree clean except .sisyphus/.
    Steps:
      1. `git checkout -b feat/state-snapshot-gc`
      2. `git rev-parse HEAD` → record SHA-A
      3. `git rev-parse feat/blockids-rollup` → record SHA-B
      4. Assert SHA-A == SHA-B
    Expected Result: Two SHAs match (new branch points at snowball-fix HEAD).
    Failure Indicators: SHAs diverge → branch created off wrong base.
    Evidence: `.sisyphus/evidence/task-0a-branch-shas.txt`
  ```

  **Commit**: NO (Phase 0 audit, no code changes).

- [x] T0b. **Re-baseline target session diagnostic from clean `feat/blockids-rollup` HEAD**

  **What to do**:
  - On `feat/state-snapshot-gc` (no GC code yet), copy `~/.local/share/opencode/storage/plugin/dcp/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json` to `.sisyphus/evidence/baseline/`.
  - Run jq queries documented in draft to produce diagnostic report: total bytes, total blocks, active count, inactive count, blocks_with_nonempty_refBlockIds, deactivatedByUser_count, rollup chain map, largest block sizes (top 10).
  - Save report as `.sisyphus/evidence/task-0b-baseline.md` with all jq outputs inline.
  - Confirm reproducibility: the snowball-fix `refBlockIds: []` bug is **structural** (all 66 blocks), not session-specific.
  - Run same jq queries against 5 other random production sessions in `~/.local/share/opencode/storage/plugin/dcp/*.json` — confirm refBlockIds=[] universal.

  **Must NOT do**:
  - Modify the production session file (read-only copy).
  - Run any GC or migration code (none exists yet).

  **Recommended Agent Profile**:
  - **Category**: `unspecified-low` — jq + bash analysis, markdown report.
  - **Skills**: [] — pure shell/jq.
  - **Skills Evaluated but Omitted**:
    - `bf-wsl-build-flash-msp`: no firmware; skip.

  **Parallelization**: Can Run In Parallel: YES (with T0c, T0d after T0a). Wave: Phase 0. Blocked By: T0a.

  **References**:
  - `~/.local/share/opencode/storage/plugin/dcp/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json` — Target session, 869,676 bytes.
  - **Diagnostic jq queries to run** (inline, no external draft needed):
    - `jq '.prune.messages.blocksById | length'` → total blocks
    - `jq '[.prune.messages.blocksById | to_entries[] | select(.value.active==true)] | length'` → active block count
    - `jq '[.prune.messages.blocksById | to_entries[] | select(.value.refBlockIds and (.value.refBlockIds|length>0))] | length'` → blocks_with_nonempty_refBlockIds
    - `jq '[.prune.messages.blocksById | to_entries[] | select(.value.deactivatedByUser==true)] | length'` → deactivatedByUser count
    - `jq '.prune.messages.blocksById | to_entries | sort_by(.value | tostring | length) | reverse | .[0:10] | map({id: .key, size: (.value | tostring | length)})'` → top-10 largest blocks
    - `jq '.prune.messages.byMessageId | length'` → indexed raw messages
    - `jq '[.prune.messages.blocksById | to_entries[] | select(.value.compressedTokens==0 and .value.consumedBlockIds and (.value.consumedBlockIds|length>0))] | length'` → rollup chain block count
    - `du -b <file>` → total bytes

  **Acceptance Criteria**:
  - [ ] `.sisyphus/evidence/baseline/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json` exists; matches production byte-for-byte (`cmp` clean).
  - [ ] `.sisyphus/evidence/task-0b-baseline.md` documents: total_bytes=869676, total_blocks=66, active_blocks=1, deactivatedByUser_count=0, blocks_with_nonempty_refBlockIds=0.
  - [ ] 5 other prod sessions sampled also show `blocks_with_nonempty_refBlockIds == 0` (confirms structural bug).

  **QA Scenarios**:
  ```
  Scenario: Diagnostic numbers match prior investigation
    Tool: Bash
    Preconditions: Target session copied to baseline dir.
    Steps:
      1. `jq '.prune.messages.blocksById | length' .sisyphus/evidence/baseline/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json` → expect `66`
      2. `jq '[.prune.messages.blocksById | to_entries[] | select(.value.active==true)] | length'` → expect `1`
      3. `jq '[.prune.messages.blocksById | to_entries[] | select(.value.refBlockIds and (.value.refBlockIds|length>0))] | length'` → expect `0`
    Expected Result: Numbers match documented baseline; snowball-fix dedup never engaged across entire session.
    Failure Indicators: Different counts → state shifted since prior investigation; re-investigate before proceeding.
    Evidence: `.sisyphus/evidence/task-0b-baseline.md`
  ```
  ```
  Scenario: Bug structural across production fleet
    Tool: Bash
    Preconditions: 5 random sessions copied to tmpdir.
    Steps:
      1. For each session: `jq '[.prune.messages.blocksById | to_entries[] | select(.value.refBlockIds and (.value.refBlockIds|length>0))] | length'`
      2. Assert all return `0`
    Expected Result: 5/5 sessions show no block with non-empty refBlockIds → bug is universal.
    Evidence: `.sisyphus/evidence/task-0b-fleet-sample.tsv`
  ```

  **Commit**: NO (Phase 0 audit).

- [x] T0c. **Absorb snowball-fix F1-F4 into new plan's Final Wave (cross-reference both plans)**

  **What to do**:
  - Edit `.sisyphus/plans/dcp-snowball-fix.md`: mark `F1.` `F2.` `F3.` `F4.` checkboxes with `⛔ SUPERSEDED — see dcp-state-snapshot-gc Final Wave (F1-F4)` annotation below each.
  - Verify this plan's Final Wave already covers BOTH plans' Must Have / Must NOT (already done in skeleton).
  - Add a forward-pointer at top of snowball-fix plan in TL;DR: "Final verification absorbed into [`dcp-state-snapshot-gc`](./dcp-state-snapshot-gc.md). Run that plan's F1-F4 to satisfy both."
  - Do NOT delete snowball-fix F1-F4 text — keep as historical record.

  **Must NOT do**:
  - Modify snowball-fix Must Have / Must NOT items.
  - Delete snowball-fix F1-F4 task bodies.
  - Mark snowball-fix as "plan complete" — T13 is still open.

  **Recommended Agent Profile**:
  - **Category**: `quick` — Markdown edits only.
  - **Skills**: [] — no specialized skill needed.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T0b, T0d). Wave: Phase 0. Blocked By: T0a.

  **References**:
  - `.sisyphus/plans/dcp-snowball-fix.md` — F1-F4 section to annotate.
  - This plan's Final Verification Wave — already absorbs F1-F4 deliverables.

  **Acceptance Criteria**:
  - [ ] `grep -c "SUPERSEDED" .sisyphus/plans/dcp-snowball-fix.md` ≥ 4 (one per F-task).
  - [ ] `grep "dcp-state-snapshot-gc" .sisyphus/plans/dcp-snowball-fix.md` ≥ 1 (forward pointer present).
  - [ ] snowball-fix Must Have / Must NOT sections unchanged (verify via `git diff`).

  **QA Scenarios**:
  ```
  Scenario: Cross-reference inserted, semantics preserved
    Tool: Bash
    Preconditions: Both plan files exist.
    Steps:
      1. `git diff .sisyphus/plans/dcp-snowball-fix.md | grep '^+'` → count `+SUPERSEDED` lines = 4
      2. `git diff .sisyphus/plans/dcp-snowball-fix.md | grep '^-' | grep -E 'Must Have|Must NOT'` → empty (no removed must-haves)
    Expected Result: Pure annotation edit; no semantic changes to snowball-fix.
    Evidence: `.sisyphus/evidence/task-0c-snowball-diff.patch`
  ```

  **Commit**: NO (Phase 0; final commit groups both plan edits via C1).

- [x] T0d. **`byMessageId` 14-consumer audit (Contract β groundwork)**

  **What to do**:
  - Use `lsp_find_references` on `byMessageId` symbol from `lib/state/types.ts` (where defined).
  - For EACH non-test consumer file: read the access pattern (mutation vs read-only, atomicity expectations, fields accessed: `activeBlockIds`, `allBlockIds`, `tokenCount`, `summarySavingsTokens`).
  - Produce `.sisyphus/evidence/task-0d-bymessageid-consumers.md` table: `file:line | kind (read/mutate) | fields | rebuild-safety verdict`.
  - **Enumerate ALL 14 canonical consumers** (verified by `grep -rl 'byMessageId' lib --include='*.ts' | grep -v -E '\.test\.|\.spec\.' | sort -u`):
    1. `lib/ui/notification.ts`
    2. `lib/compress/protected-content.ts`
    3. `lib/compress/state.ts`
    4. `lib/compress/message-utils.ts`
    5. `lib/commands/decompress.ts`
    6. `lib/commands/recompress.ts`
    7. `lib/commands/stats.ts`
    8. `lib/commands/context.ts`
    9. `lib/messages/prune.ts`
    10. `lib/messages/sync.ts`
    11. `lib/state/utils.ts`
    12. `lib/state/persistence.ts`
    13. `lib/state/coverage.ts`
    14. `lib/state/types.ts`
  - Flag any consumer that requires `allBlockIds` (full history including inactive). If present, T14 must preserve via `block.summary === undefined ? skip : entry`.
  - List preservation contracts to honor in T1+T14: `tokenCount` carry-over, `activeBlockIds = allBlockIds ∩ active`, anchor stability, summarySavingsTokens carry-over.

  **Must NOT do**:
  - Modify any code; this is audit only.
  - Skip a consumer because it "looks safe" — every site documented.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — LSP introspection + careful read of many files.
  - **Skills**: [] — LSP + grep + markdown.
  - **Skills Evaluated but Omitted**:
    - `git-master`: no commits; skip.

  **Parallelization**: Can Run In Parallel: YES (with T0b, T0c). Wave: Phase 0. Blocked By: T0a.

  **References**:
  - `lib/state/types.ts` — `byMessageId` field declaration; start of LSP find-references.
  - Metis finding: 14 non-test consumers (canonical list above). Notable access sites: `lib/messages/sync.ts:107`, `lib/state/coverage.ts:41`, `lib/commands/decompress.ts`, `lib/commands/recompress.ts`, `lib/compress/protected-content.ts`, `lib/compress/message-utils.ts`, `lib/messages/prune.ts`, plus UI/notification/stats/context.
  - Oracle finding: `coverage.ts:41` only reads `entry.activeBlockIds.length`; `summarySavingsTokens` per-block.

  **Acceptance Criteria**:
  - [ ] `.sisyphus/evidence/task-0d-bymessageid-consumers.md` exists; table has ≥ 14 rows; each row has file:line + kind + fields + verdict.
  - [ ] Every consumer marked either `SAFE-TO-REBUILD` or `REQUIRES-PRESERVATION` (with named preservation contract).
  - [ ] Preservation contracts list in audit references T1 + T14 by name.

  **QA Scenarios**:
  ```
  Scenario: All consumers enumerated
    Tool: Bash + grep
    Preconditions: Audit doc written.
    Steps:
      1. `grep -rl 'byMessageId' lib --include='*.ts' | grep -v -E '\.test\.|\.spec\.' | sort -u | wc -l` → expect **exactly 14**
      2. `grep -c '|.*|.*|.*|' .sisyphus/evidence/task-0d-bymessageid-consumers.md` (count table rows) → ≥ 14
    Expected Result: Audit covers every grep-found consumer.
    Evidence: `.sisyphus/evidence/task-0d-grep-consumers.txt`
  ```
  ```
  Scenario: Preservation contracts derived, not invented
    Tool: Read
    Preconditions: Audit doc written.
    Steps:
      1. Read audit doc; pick 3 random `REQUIRES-PRESERVATION` rows.
      2. For each: open the cited file:line; verify the documented field access matches actual code.
    Expected Result: Every contract traceable to a real code site.
    Evidence: `.sisyphus/evidence/task-0d-spot-check.md`
  ```

  **Commit**: NO (Phase 0 audit).

---

### Wave 1 — Foundation (pure helpers + bug fixes, no wiring yet)

- [x] T1. **`lib/state/gc.ts` — `compactPruneMessagesState` pure helper (Contract α + β implementation)**

  **What to do**:
  - Create new file `lib/state/gc.ts`.
  - Export `compactPruneMessagesState(state: PruneMessagesState, opts?: {logger?: Logger}): PruneMessagesState`.
  - Algorithm:
    1. **Compute roots**: `roots = activeBlockIds ∪ {b | b.deactivatedByUser === true}`.
    2. **Reachability DFS** through `refBlockIds` only (NOT `consumedBlockIds`): mark reachable set `live = closure(roots, b ↦ b.refBlockIds)`.
    3. **Build new `blocksById`**: keep only blocks in `live`. Preserve every field on kept blocks (do not strip metadata).
    4. **Rebuild `byMessageId`**: for each entry in old `byMessageId`, compute new `activeBlockIds = oldEntry.activeBlockIds ∩ live` and `allBlockIds = oldEntry.allBlockIds ∩ live`. Preserve `tokenCount`, `summarySavingsTokens`. Drop entry if both arrays become empty AND `tokenCount === 0` AND `summarySavingsTokens === 0` (avoid dangling zero-row entries); otherwise keep.
    5. **Rebuild `activeBlockIds`** (top-level Set): `= {id ∈ live | blocksById.get(id).active === true}`.
    6. **Rebuild `activeByAnchorMessageId`**: filter to entries whose value is in `live` and `active === true`; preserve mapping.
    7. **Preserve `nextBlockId`, `nextRunId`** unchanged (do not renumber).
  - Function is **pure**: takes state, returns new state. Does NOT mutate input.
  - Add JSDoc explaining: Contract α reachability, root rule, refBlockIds-only traversal, idempotency guarantee.
  - Helper is NOT wired anywhere in this task. Just exported + tested.

  **Must NOT do**:
  - Wire into `serializePruneMessagesState` (that's T6).
  - Traverse `consumedBlockIds` (would defeat squash semantics).
  - Renumber block IDs.
  - Recompute `renderedTokens` (carry over from existing blocks).
  - Add new fields to blocks/entries.
  - Throw on missing refs — log warning + drop reference silently (defensive).

  **Recommended Agent Profile**:
  - **Category**: `ultrabrain` — graph algorithm, must satisfy 10 Oracle invariants on first PR.
  - **Skills**: [] — pure TS, no external system.
  - **Skills Evaluated but Omitted**:
    - `bf-wsl-build-flash-msp` / `chrome-cdp`: not relevant to TS module.

  **Parallelization**: Can Run In Parallel: YES (with T2, T3, T4, T5). Wave: 1. Blocks: T6, T9, T10, T19, T26. Blocked By: T0a, T0d.

  **References**:
  - `lib/state/types.ts` — `PruneMessagesState`, `CompressionBlock`, `MessageBlockEntry` types. Use existing shapes.
  - `lib/compress/state.ts:267` — `consumedBlockIds` populated; reference but do NOT traverse.
  - `lib/compress/renderer.ts:74` — `refBlockIds` as authoritative child allowlist; same semantic.
  - `lib/state/coverage.ts:41` — `entry.activeBlockIds.length` consumer; must remain correct after rebuild.
  - Oracle invariants #1–6 (Contract α).
  - T0d audit doc — preservation contracts for `byMessageId` consumers.

  **Acceptance Criteria** (TDD; tests live in T19 — this task's GREEN means T19 passes against this code):
  - [ ] `lib/state/gc.ts` exists; `compactPruneMessagesState` exported with documented signature.
  - [ ] `npm run typecheck` clean.
  - [ ] Function is pure: `JSON.stringify(state)` before/after equal (input unchanged).
  - [ ] Idempotency: `compact(compact(s)) === compact(s)` (deep-equal).
  - [ ] On the T0b baseline session: applying compact reduces `blocksById.size` from 66 to 1 (b66 only, since deactivatedByUser is 0 and refBlockIds=[] across all blocks).
  - [ ] `byMessageId` entries for `m0001..m0510` have `activeBlockIds` containing `66` (anchor for b66); entries outside b66 coverage have `activeBlockIds = []`.
  - [ ] No block in output has `active === false` AND `deactivatedByUser !== true` (verify).

  **QA Scenarios**:
  ```
  Scenario: Compact target session in-memory — size drops to 1 block
    Tool: Bash (node REPL via `node --input-type=module -e ...`)
    Preconditions: T0b baseline file exists.
    Steps:
      1. Load `.sisyphus/evidence/baseline/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json` into JS state object.
      2. Call `compactPruneMessagesState(state.prune.messages)`.
      3. Assert `result.blocksById.size === 1`.
      4. Assert `result.blocksById.has(66) === true`.
      5. Assert `result.activeBlockIds.size === 1 && result.activeBlockIds.has(66)`.
    Expected Result: Compacting the production-bloated session collapses 66→1 block; b66 retained.
    Failure Indicators: Size > 1 (over-retention) OR size === 0 (active root dropped — critical bug).
    Evidence: `.sisyphus/evidence/task-1-baseline-compact.json` (output state).
  ```
  ```
  Scenario: Structural DAG preserved through compact
    Tool: Bash (node REPL)
    Preconditions: Fabricate state with active b3 → refBlockIds [b1, b2] (both inactive but reachable).
    Steps:
      1. Build state: b1.active=false, b2.active=false, b3.active=true, b3.refBlockIds=[1,2].
      2. Call compact.
      3. Assert result.blocksById has b1, b2, b3 all retained.
      4. Mutate fabricated input: b3.refBlockIds = [] (snap the only DAG edge).
      5. Re-call compact; assert b1, b2 dropped, only b3 retained.
    Expected Result: DAG edges (refBlockIds) preserve, severing them drops orphans.
    Failure Indicators: b1/b2 dropped despite ref → traversal bug.
    Evidence: `.sisyphus/evidence/task-1-dag-preservation.json`
  ```
  ```
  Scenario: Purity — input not mutated
    Tool: Bash (node REPL)
    Preconditions: Fresh state object loaded.
    Steps:
      1. `before = JSON.stringify(state)`
      2. `compactPruneMessagesState(state)`
      3. `after = JSON.stringify(state)`
      4. Assert `before === after`.
    Expected Result: Input untouched; only return value reflects compaction.
    Failure Indicators: `before !== after` → helper mutates input → violates transactional commit (T16).
    Evidence: `.sisyphus/evidence/task-1-purity-diff.txt` (empty diff).
  ```

  **Commit**: C2 (`feat(state): add compactPruneMessagesState reachability helper`).

- [x] T2. **`wrapCompressedSummary` range-mode — placeholder backfill (Contract ε)**

  **What to do**:
  - Edit `lib/compress/state.ts:173-194` (range branch of `wrapCompressedSummary`).
  - After existing `deduplicateBlockContent` call: invoke new parser `parseStructuralRefs(storedSummary): number[]`.
  - Algorithm of parser (in same file or new `lib/compress/placeholder-parser.ts`):
    1. Tokenize summary into lines; for each line, find `(bN)` tokens where N is digits 1–3 and the token is positioned as standalone (preceded by start-of-line / whitespace / opening punctuation `[({,;`; followed by end-of-line / whitespace / closing punctuation `]),.;:`).
    2. Skip tokens inside fenced code blocks (lines between ```` ``` ````).
    3. Skip tokens inside inline backticks (`` `(b3)` ``).
    4. Extract numeric IDs; dedupe; preserve order of first occurrence.
  - Merge results: `refBlockIds = unique(dedupResults ∪ parseResults).filter(id => consumedBlocks.has(id) || blocksById.has(id))`.
  - Backfilled IDs surface as legitimate structural references; future GC preserves them.

  **Must NOT do**:
  - Use raw regex on entire summary (false-positive risk on prose like `"see (b3) for context"` outside structural position).
  - Mutate the summary text — only extract refs.
  - Backfill IDs that do not exist in `consumedBlocks` AND `blocksById` (drop silently).
  - Touch block-rollup branch (that's T3).

  **Recommended Agent Profile**:
  - **Category**: `ultrabrain` — Grammar-constrained parser, false-positive sensitivity high.
  - **Skills**: [] — pure TS string parsing.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T1, T3, T4, T5). Wave: 1. Blocks: T22. Blocked By: T0a.

  **References**:
  - `lib/compress/state.ts:140-195` — `wrapCompressedSummary` current code.
  - `lib/compress/dedup.ts` — `deduplicateBlockContent` (call sequence; backfill runs AFTER dedup).
  - Oracle's CRITICAL pitfall: "range summaries can contain intentional `(bN)` placeholders, but `wrapCompressedSummary` only records `refBlockIds` when dedup replaces body text".
  - Contract ε grammar (parser-driven, structural position only).

  **Acceptance Criteria** (TDD; T22 owns the tests):
  - [ ] `parseStructuralRefs("see (b3) and (b7)")` returns `[3, 7]` ONLY if positions are structural; on free-prose mention, returns `[]`.
  - [ ] After T2 lands, a fabricated range summary with `(b3)` standalone token + b3 in consumedBlocks returns `refBlockIds: [3]` from `wrapCompressedSummary`.
  - [ ] `parseStructuralRefs("the code path (b3) was tested")` (b3 inside prose) returns `[]` (structural position requires structural surround).
  - [ ] `parseStructuralRefs("```\n(b3)\n```")` (fenced code) returns `[]`.
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Backfill recovers structural ref dedup missed
    Tool: Bash (node REPL)
    Preconditions: Fabricate `consumedBlocks` Map containing b3, b7; summary contains "`Compressed (b3), see also (b7).`" (structural positions).
    Steps:
      1. Call `wrapCompressedSummary({mode:'range', modelSummary, consumedBlocks, blocksById, blockId:99})`.
      2. Inspect returned `draftBlock.refBlockIds`.
      3. Assert `refBlockIds.includes(3) && refBlockIds.includes(7)`.
    Expected Result: Both structural refs recovered → GC will preserve b3, b7.
    Failure Indicators: Empty refBlockIds → GC would orphan b3/b7 on next save.
    Evidence: `.sisyphus/evidence/task-2-backfill-recovers.json`
  ```
  ```
  Scenario: False positive on prose mention rejected
    Tool: Bash (node REPL)
    Preconditions: Summary contains "the algorithm in (b3) was refactored" — prose, not structural.
    Steps:
      1. Call parser directly: `parseStructuralRefs("the algorithm in (b3) was refactored")`.
      2. Assert returns `[]`.
    Expected Result: Prose mentions NOT backfilled — prevents false retention of unrelated blocks.
    Failure Indicators: Returns `[3]` → grammar too permissive.
    Evidence: `.sisyphus/evidence/task-2-prose-rejected.txt`
  ```

  **Commit**: C2 (`fix(compress): backfill structural refBlockIds in range wrap`).

- [x] T3. **`wrapCompressedSummary` block-rollup — squash semantics: keep `refBlockIds = []`, fix `summaryTokens = 0` bug**

  **What to do**:
  - Edit `lib/compress/state.ts:159-171` (block-rollup branch).
  - **KEEP** `refBlockIds: []` unchanged — this is **intentional squash semantics**: consumed children become unreachable via active roots and are GC'd by `compactPruneMessagesState` (T1). The empty `refBlockIds` is by design, NOT a bug.
  - **FIX** the real bug: replace hard-coded `summaryTokens: 0` with computed token count (use existing `computeTokens` if available, else `Math.ceil(storedSummary.length / 4)` as conservative estimate; preserve the snowball-fix `summarySavingsTokens` calculation path).
  - Ensure `consumedBlockIds` is populated (already done at `state.ts:267` — verify only, no change).
  - Add inline comment: "Block-rollup is SQUASH: consumed children become unreachable via active roots and are dropped by compactor. On user decompress (`/dcp decompress` sets `deactivatedByUser=true` — T12), the rollup itself becomes a GC root (kept), but consumed children are already gone; raw OpenCode messages render in their place (Oracle finding)."
  - Verify against Oracle finding (b3): "decompressing a squash rollup restores raw OpenCode messages, not child summaries. Do not retain consumed inactive children for this."

  **Must NOT do**:
  - Populate `refBlockIds` from `consumedBlocks.keys()` — that would be DAG mode, contradicts the squash design and breaks the T20 snowball-regression bound (1.5× cap requires consumed children to be GC'd).
  - Backfill via placeholder parser (T2's job; rollup summaries don't have structural placeholders).
  - Change rollup semantic (squash is intentional; DAG mode is reserved for range-mode blocks via T2's placeholder backfill).
  - Touch range branch (T2).

  **Recommended Agent Profile**:
  - **Category**: `deep` — Single-site fix, but tied to GC + decompress semantic. Requires understanding of squash vs DAG.
  - **Skills**: [] — pure TS.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T1, T2, T4, T5). Wave: 1. Blocks: T20, T25. Blocked By: T0a.

  **References**:
  - `lib/compress/state.ts:159-171` — current block-rollup code with `refBlockIds: []`.
  - `lib/compress/state.ts:267` — `consumedBlockIds` populated source.
  - Oracle finding: "`refBlockIds` is the authoritative child allowlist; `consumedBlockIds` is supersession metadata NOT a graph edge. consumed != deleted (b10 consumed by squash but structurally refed elsewhere must be kept)." — For block-rollup: consumed children have no other structural refs → unreachable → GC'd. CORRECT.
  - Metis finding (b2): "block-rollup `refBlockIds=[]` is also a SNOWBALL-FIX BUG" — RECLASSIFIED: the **real** bug is `summaryTokens=0` (hardcoded, breaks stats/notification). `refBlockIds=[]` is correct under squash design. The dedup branch (b2) issue applies to **range mode**, fixed by T2 (placeholder backfill).

  **Acceptance Criteria** (TDD; T20 owns regression tests):
  - [ ] `lib/compress/state.ts:159-171` still shows `refBlockIds: []` (unchanged — intentional squash).
  - [ ] `lib/compress/state.ts:159-171` `summaryTokens` is now a computed expression (NOT literal `0`).
  - [ ] `npm run typecheck` clean.
  - [ ] Fabricate a block-rollup invocation with `consumedBlocks = {1, 2, 3}`; returned `draftBlock.refBlockIds = []` AND `draftBlock.summaryTokens > 0`.
  - [ ] After applying rollup + compact: only the rollup block (b4) survives in `blocksById`; b1, b2, b3 dropped (squash semantics confirmed).
  - [ ] After user-decompress on rollup (`b4.deactivatedByUser=true; b4.active=false`): b4 retained (deactivatedByUser GC root); b1–b3 remain absent (already GC'd in earlier compact).

  **QA Scenarios**:
  ```
  Scenario: block-rollup squash drops consumed children + summaryTokens fix
    Tool: Bash (node REPL)
    Preconditions: Fabricate state with b1, b2, b3 active. Trigger block-rollup consuming b1–b3 producing b4.
    Steps:
      1. Call `wrapCompressedSummary({mode:'block-rollup', blockId:4, modelSummary, consumedBlocks, blocksById})`.
      2. Assert returned `draftBlock.refBlockIds.length === 0` (squash intent).
      3. Assert returned `draftBlock.summaryTokens > 0` (bug fix verified — was 0 before).
      4. Apply compression → b1–b3 deactivated, b4 active.
      5. Run `compactPruneMessagesState`.
      6. Assert `blocksById.size === 1` and `blocksById.has(4)` (only b4 survives; b1–b3 GC'd).
      7. Set `b4.deactivatedByUser = true; b4.active = false`. Run compact again.
      8. Assert `blocksById.size === 1` and `blocksById.has(4)` (b4 retained as deactivatedByUser GC root; b1–b3 still absent).
      9. Render frame: assert raw OpenCode messages for the b4-anchored range render (no DCP substitution; raw-message takeover confirmed).
    Expected Result: Squash semantics intact; consumed children dropped; decompress falls back to raw OpenCode messages (Oracle's design).
    Failure Indicators: `blocksById.size > 1` after compact → DAG mode leaked in; consumed children retained → 1.5× snowball bound at T20 will fail.
    Evidence: `.sisyphus/evidence/task-3-squash-drops-children.json`
  ```
  ```
  Scenario: refBlockIds=[] intentional in block-rollup branch (squash invariant)
    Tool: Bash + grep
    Preconditions: T3 applied.
    Steps:
      1. `grep -nE 'refBlockIds:\s*\[\]' lib/compress/state.ts`
      2. Inspect: the block-rollup branch (lines 159-171) MUST still contain `refBlockIds: []`.
      3. Assert grep output includes a hit in lines 159-171 range.
    Expected Result: Empty `refBlockIds` preserved → compactor will drop consumed children (squash).
    Failure Indicators: No `refBlockIds: []` in block-rollup branch → squash invariant violated.
    Evidence: `.sisyphus/evidence/task-3-squash-invariant.txt`
  ```

  **Commit**: C2 (`fix(compress): compute summaryTokens in block-rollup wrap (squash semantics preserved)`).

- [x] T4. **`rebasePlannedCompression` — reject inactive `consumedBlockIds`**

  **What to do**:
  - Edit `lib/compress/pipeline.ts:120-142` (function `rebasePlannedCompression`).
  - Current check: rejects rebase if any block in `selection.requiredBlockIds` is inactive after reload.
  - Extend: also reject if any block in `selection.consumedBlockIds` is inactive after reload.
  - Reason: block-rollup sets `requiredBlockIds: []` (per `range-utils.ts:166`); current check misses block-rollup conflicts. Inactive consumedBlocks indicate concurrent rollup consumed them; current rollup is stale and must be reconsidered.
  - Add a structured warning log with conflicting IDs.
  - Return same `RebaseResult` shape on rejection (no new error type).

  **Must NOT do**:
  - Change rebase result shape.
  - Reject if blocks merely changed `active=true → false` due to deactivation by current rollup (only earlier deactivations matter — check timestamp or deactivatedByBlockId).
  - Add retry logic; caller decides.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Concurrency edge case; off-by-one risk.
  - **Skills**: [] — pure TS.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T1, T2, T3, T5). Wave: 1. Blocks: T21. Blocked By: T0a.

  **References**:
  - `lib/compress/pipeline.ts:120-142` — `rebasePlannedCompression` current code.
  - `lib/compress/range-utils.ts:166` — block-rollup sets `requiredBlockIds: []` (the gap).
  - Oracle finding: "concurrent rollups can consume already-inactive blocks".

  **Acceptance Criteria** (TDD; T21 owns tests):
  - [ ] `lib/compress/pipeline.ts` rebase function checks BOTH `requiredBlockIds` and `consumedBlockIds`.
  - [ ] Fabricate scenario: rollup-A consumes b1, b2 in flight; concurrent rollup-B consumes b2 first → rollup-A rebase REJECTS with conflict on b2.
  - [ ] Single-rollup scenario (no concurrent consumption): rebase succeeds unchanged.
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Concurrent block-rollup detected by consumedBlockIds check
    Tool: Bash (node REPL)
    Preconditions: Fabricate state with b1, b2 active. Plan rollup-A consuming b1, b2. Simulate rollup-B applied first deactivating b2.
    Steps:
      1. Call `rebasePlannedCompression(rollupA_selection, reloadedState)`.
      2. Assert result indicates conflict (`rebased: false` or equivalent).
      3. Assert log mentions b2.
    Expected Result: Rollup-A correctly rejected; no double-consumption.
    Failure Indicators: Rebase returns success despite b2 inactive → silent corruption.
    Evidence: `.sisyphus/evidence/task-4-concurrent-rollup.json`
  ```

  **Commit**: C2 (`fix(pipeline): rebase rejects inactive consumedBlockIds in block-rollup mode`).

- [x] T5. **`reloadLatestState` — merge `byMessageId` on reload**

  **What to do**:
  - Edit `lib/compress/pipeline.ts:108-117` (`reloadLatestState`).
  - Current: reloads `blocksById`, `activeBlockIds`, `activeByAnchorMessageId`, `nextBlockId`, `nextRunId` but NOT `byMessageId`.
  - Add: replace `state.prune.messages.byMessageId` with reloaded `byMessageId` (Map). Semantics: last-write-wins from disk.
  - Reason: after GC lands (T6), serialize will rewrite `byMessageId`. If reload skips it, stale in-memory entries leak (Oracle's hidden bug).

  **Must NOT do**:
  - Merge entries selectively — just replace wholesale (disk is canonical post-GC).
  - Preserve in-memory entries not present on disk (they were transient or GC'd).
  - Touch other reload semantics.

  **Recommended Agent Profile**:
  - **Category**: `quick` — Two-line fix + test.
  - **Skills**: [] — pure TS.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T1, T2, T3, T4). Wave: 1. Blocks: T26. Blocked By: T0a.

  **References**:
  - `lib/compress/pipeline.ts:108-117` — current reload code.
  - Oracle hidden-bug finding: "`reloadLatestState` reloads blocks and active maps but not `byMessageId`".

  **Acceptance Criteria** (TDD; T26 covers):
  - [ ] `lib/compress/pipeline.ts` reloadLatestState now assigns `state.prune.messages.byMessageId = reloaded.byMessageId`.
  - [ ] Test: in-memory state has byMessageId entry `{m042: {activeBlockIds:[99], allBlockIds:[99]}}`; disk has same entry post-GC as `{m042: {activeBlockIds:[], allBlockIds:[]}}`; after reload, in-memory matches disk.
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Reload picks up GC'd byMessageId
    Tool: Bash (node REPL)
    Preconditions: Fabricate in-memory state with extra byMessageId entries; disk has GC'd subset.
    Steps:
      1. Call `reloadLatestState(state, sessionId)`.
      2. Assert `state.prune.messages.byMessageId` matches disk (subset).
    Expected Result: In-memory aligns with disk; no leaked entries.
    Failure Indicators: Extra entries remain → confirms Oracle's hidden bug not fixed.
    Evidence: `.sisyphus/evidence/task-5-reload-byMessageId.json`
  ```

  **Commit**: C2 (`fix(pipeline): reloadLatestState now refreshes byMessageId`).

### Wave 2 — Wiring (serialize-time GC stop-bleed + atomic write)

- [x] T6. **Wire `compactPruneMessagesState` into `serializePruneMessagesState` (env-gated)**

  **What to do**:
  - Edit `lib/state/utils.ts:38-76` (`serializePruneMessagesState`).
  - At top of function, if `process.env.OPENCODE_DCP_GC !== '0'`, call `compactPruneMessagesState(state)` and use the returned compacted state for serialization. Otherwise use input state unchanged (kill-switch path).
  - The compaction step is **before** the existing iteration loop. The loop now iterates compacted state's `blocksById`, which guarantees all serialized blocks are reachable.
  - Reindex outputs: `activeBlockIds`, `activeByAnchorMessageId`, `byMessageId` come from compacted state.
  - Bump `prune.snapshot.version` to `1` in the serialized output (T7 owns the type/field declaration).
  - Add structured log: `dcp.gc.serialize blocks_pre=N blocks_post=M bytes_pre=B1 bytes_post=B2` at info level (rate-limited; see T11).

  **Must NOT do**:
  - Run compact when `OPENCODE_DCP_GC=0` (kill-switch sacred).
  - Mutate input state (compaction is pure; uses return value).
  - Skip compaction on type errors — fail-soft requires try/catch with fallback to uncompacted state + warning log.
  - Renumber blocks; remove `nextBlockId` advancement.
  - Change persisted shape beyond adding `prune.snapshot.version`.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Hot path; affects every save. Fail-soft contract critical.
  - **Skills**: [] — pure TS.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T7, T8). Wave: 2. Blocks: T9, T10, T19, T26, T30, T31. Blocked By: T1.

  **References**:
  - `lib/state/utils.ts:38-76` — current serialize code.
  - T1 — helper signature/semantics.
  - T7 — `prune.snapshot.version` type.
  - T11 — logger rate-limit.
  - Oracle minimum-stop-bleed prescription.

  **Acceptance Criteria** (TDD; T19 + T26 cover):
  - [ ] Save target session after deploy: file shrinks to ≤ 100 KB (from 870 KB) with only b66 retained.
  - [ ] `OPENCODE_DCP_GC=0 npm test -- serialize` — GC path skipped, file size unchanged for known fixture.
  - [ ] Type errors thrown by compact are caught; serialize completes with uncompacted state and emits warning.
  - [ ] `npm run typecheck` clean.
  - [ ] Serialized output now includes `prune.snapshot.version: 1`.

  **QA Scenarios**:
  ```
  Scenario: Target session shrinks on save
    Tool: Bash
    Preconditions: T6+T7 deployed locally; baseline copy of ses_1d3a77f50ffeaS1NcyP2XlA9lB.json available.
    Steps:
      1. Load baseline into a runner that invokes `serializePruneMessagesState` + write.
      2. `du -b <output>` → record bytes.
      3. Assert bytes ≤ 100_000 (down from 869_676).
      4. `jq '.prune.messages.blocksById | length' <output>` → expect 1.
    Expected Result: Massive size reduction; only active block remains.
    Failure Indicators: Bytes still > 200 KB → GC not engaged.
    Evidence: `.sisyphus/evidence/task-6-shrink.txt`
  ```
  ```
  Scenario: Kill-switch disables GC
    Tool: Bash
    Preconditions: same baseline.
    Steps:
      1. `OPENCODE_DCP_GC=0` env set; run serialize.
      2. `du -b <output>` → assert bytes ≈ input (within 1% JSON re-serialization tolerance).
    Expected Result: File size unchanged when kill-switch active.
    Failure Indicators: File shrinks → kill-switch leaks.
    Evidence: `.sisyphus/evidence/task-6-killswitch.txt`
  ```
  ```
  Scenario: Fail-soft on synthetic compact error
    Tool: Bash (node REPL)
    Preconditions: Monkey-patch `compactPruneMessagesState` to throw.
    Steps:
      1. Call serialize; assert no throw at top level.
      2. Inspect output — matches input shape (uncompacted).
      3. Capture logs; assert warning emitted.
    Expected Result: Save succeeds with fallback path.
    Failure Indicators: Throw propagates → fail-soft contract broken; production saves would crash.
    Evidence: `.sisyphus/evidence/task-6-failsoft.log`
  ```

  **Commit**: C3 (`feat(state): wire GC into serialize behind OPENCODE_DCP_GC kill-switch`).

- [x] T7. **Declare `prune.snapshot.version` marker in types**

  **What to do**:
  - Edit `lib/state/types.ts`: add `snapshot?: { version: number }` to `PruneState` (or whatever top-level type owns `prune`).
  - Choose value `1` for current GC era.
  - Update zod schema (if present in `lib/state/persistence.ts` or `lib/state/types.ts`) to validate optional `snapshot.version` as positive int.
  - Do NOT bump top-level `schemaVersion` (stays at 1 — forward-compat with snowball-fix readers).
  - Add JSDoc explaining semantics: version 0 = legacy pre-GC; version 1 = compacted reachability snapshot.
  - Migration check (T10) consults this field to decide on-load action.

  **Must NOT do**:
  - Bump top-level `schemaVersion`.
  - Make field required (forward-compat needs optional).
  - Reuse `block.schemaVersion` for state-level versioning.
  - Add other fields under `snapshot` (resist scope creep).

  **Recommended Agent Profile**:
  - **Category**: `quick` — Type addition + schema bump.
  - **Skills**: [] — pure TS.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T6, T8). Wave: 2. Blocks: T10, T19. Blocked By: T0a.

  **References**:
  - `lib/state/types.ts` — type declarations.
  - `lib/state/persistence.ts:181` — top-level `schemaVersion: 1` (do NOT touch).
  - Oracle prescription: "add a dedicated marker rather than overloading block `schemaVersion`".
  - Metis directive: field name `prune.snapshot.version`.

  **Acceptance Criteria**:
  - [ ] `lib/state/types.ts` exports the new field; `npm run typecheck` clean.
  - [ ] zod schema (if present) accepts both presence and absence of `snapshot.version`.
  - [ ] `grep -n 'schemaVersion' lib/state/persistence.ts` shows top-level value still `1` (unchanged).
  - [ ] Loading a legacy fixture (no `snapshot` field) parses successfully.
  - [ ] Loading a fixture with `snapshot.version: 1` parses successfully.

  **QA Scenarios**:
  ```
  Scenario: Legacy + new fixtures both parse
    Tool: Bash (node REPL)
    Preconditions: Two fixtures: legacy.json (no snapshot field), new.json (snapshot.version=1).
    Steps:
      1. Parse each via zod schema; assert no throw.
      2. Assert top-level schemaVersion === 1 in both.
    Expected Result: Both load; snowball-fix forward-compat preserved.
    Failure Indicators: Either fixture throws → schema too strict / too loose.
    Evidence: `.sisyphus/evidence/task-7-schema-roundtrip.txt`
  ```

  **Commit**: C3 (`feat(state): add prune.snapshot.version marker for GC era`).

- [x] T8. **Atomic write — tmp file + rename + `.bak` retention**

  **What to do**:
  - Edit `lib/state/persistence.ts:152` and surrounding write code.
  - Wrap state save: write to `<path>.tmp.<pid>.<random>`, fsync, `rename(tmp, target)`. POSIX `rename` is atomic.
  - On rewrite: before `rename`, copy existing target to `<path>.bak` (overwrite previous `.bak`; keep one rolling backup).
  - `.bak` retention: 7 days. Add cleanup pass on session load that deletes `.bak` files older than `Date.now() - 7*24*3600*1000` (only the current session's `.bak`; no fleet scan).
  - On write failure (disk full, EPERM): remove tmp file, rethrow.
  - Lock interaction: stay under existing `lib/state/lock.ts` session lock for the entire write+rename sequence.

  **Must NOT do**:
  - Introduce parallel lock primitive (reuse `lib/state/lock.ts`).
  - Skip fsync (data loss risk on crash).
  - Keep more than one `.bak` per session (storage discipline).
  - Touch hook-triggered saves outside the lock without an audit (T15 owns audit).
  - Run fleet-wide `.bak` cleanup; only current session.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Filesystem atomicity + crash safety.
  - **Skills**: [] — fs/promises + tests.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T6, T7). Wave: 2. Blocks: T28. Blocked By: T0a.

  **References**:
  - `lib/state/persistence.ts:152` — non-atomic write current location.
  - `lib/state/lock.ts` — existing session lock primitive.
  - Oracle pitfall: "direct writes in persistence.ts are not atomic, and some hook-triggered saves occur outside the compression lock".

  **Acceptance Criteria** (TDD; T28 covers):
  - [ ] All state writes go through tmp+rename path; grep finds no direct `writeFile(targetPath, ...)`.
  - [ ] After successful save, `<path>.bak` exists with previous content.
  - [ ] After save with `.bak` older than 7 days, that `.bak` is deleted on next session load.
  - [ ] Crash injection (process.kill mid-write): target file unchanged; tmp file may exist as orphan (acceptable; cleaned on next save).
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Tmp+rename produces atomic save
    Tool: Bash (node test harness)
    Preconditions: Existing state file with content `V0`.
    Steps:
      1. Spawn child node process that saves new content `V1`.
      2. Mid-write, `kill -9` the child (use `setTimeout` + signal injection).
      3. Inspect target file — should contain either `V0` (unchanged) or `V1` (committed).
      4. Assert NEVER partial JSON.
      5. Inspect `.tmp.*` orphan — may exist; allowed.
    Expected Result: Atomicity holds; no partial-write corruption possible.
    Failure Indicators: Target file partial → atomic contract violated.
    Evidence: `.sisyphus/evidence/task-8-atomic-crash.txt`
  ```
  ```
  Scenario: .bak rollover
    Tool: Bash
    Preconditions: Session with state file present.
    Steps:
      1. Save state with content X.
      2. Save state with content Y; assert `.bak` exists with X.
      3. Save state with content Z; assert `.bak` now has Y (rolled over, not appended).
    Expected Result: One rolling backup per session.
    Evidence: `.sisyphus/evidence/task-8-bak-rollover.txt`
  ```
  ```
  Scenario: .bak TTL cleanup
    Tool: Bash
    Preconditions: Stale `.bak` exists with mtime 8 days ago.
    Steps:
      1. Touch `.bak` to 8d ago.
      2. Trigger session load.
      3. Assert `.bak` deleted; recent state file unchanged.
    Expected Result: Old `.bak` reaped on load; no manual janitor needed.
    Evidence: `.sisyphus/evidence/task-8-bak-ttl.txt`
  ```

  **Commit**: C3 (`feat(persistence): atomic tmp+rename writes with .bak retention`).

### Wave 3 — Commands & Migration

- [x] T9. **`/dcp vacuum` command — explicit compaction with backup + lock + report**

  **What to do**:
  - Create `lib/commands/vacuum.ts` exporting `vacuumCommand`.
  - Behavior:
    1. Acquire session lock via `lib/state/lock.ts`.
    2. Reload latest state from disk.
    3. Compute `pre = {blocks: state.prune.messages.blocksById.size, bytes: statSync(path).size}`.
    4. Run `compactPruneMessagesState(state)`.
    5. Backup current target file to `<path>.vacuum.bak.<ISO>` (separate from rolling `.bak`; keep one per vacuum invocation; reap after 30 days on next vacuum).
    6. Serialize + atomic write (via T8 path).
    7. Compute `post = {blocks, bytes}`.
    8. Release lock.
    9. Return report `{pre, post, blocks_removed, bytes_saved, snapshot_version}`.
  - Register command in `lib/commands/index.ts` (or wherever `/dcp` commands enumerate).
  - Document in `lib/commands/help.ts` (or equivalent).

  **Must NOT do**:
  - Add `/dcp gc`, `/dcp prune-history`, or any other new command.
  - Skip backup when running interactively (always backup; 30d retention).
  - Run vacuum on subagent sessions sharing parent sessionId (already keyed correctly per Oracle; no special handling).
  - Auto-invoke vacuum on schedule (manual only).

  **Recommended Agent Profile**:
  - **Category**: `deep` — Command UX + lock + atomic write + reporting.
  - **Skills**: [] — TS + fs.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T10, T11, T12, T13). Wave: 3. Blocks: T23, T27. Blocked By: T1, T6, T8.

  **References**:
  - `lib/commands/` directory — existing `/dcp` command structure to mirror.
  - `lib/state/lock.ts` — session lock primitive.
  - T1 (compact helper), T8 (atomic write).

  **Acceptance Criteria** (TDD; T23 covers):
  - [ ] `/dcp vacuum` registered; help text mentions it.
  - [ ] On target session: blocks 66→1, bytes 870KB→90KB; `<path>.vacuum.bak.<ISO>` written.
  - [ ] Concurrent `/dcp vacuum` + compress: second caller waits on lock; both complete.
  - [ ] `OPENCODE_DCP_GC=0 /dcp vacuum` → logs "GC disabled by kill-switch; no-op"; file unchanged.
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Vacuum target session end-to-end
    Tool: Bash (invoke command via runner)
    Preconditions: Copy baseline to scratch `~/.local/share/opencode-test/storage/plugin/dcp/`.
    Steps:
      1. Set XDG_DATA_HOME to scratch path.
      2. Run vacuum on session id.
      3. `jq '.prune.messages.blocksById | length' <new file>` → 1.
      4. `du -b <new file>` → ≤ 100KB.
      5. `ls <new file>.vacuum.bak.*` → one file present.
      6. Report includes `blocks_removed >= 60`.
    Evidence: `.sisyphus/evidence/task-9-vacuum-report.json`
  ```
  ```
  Scenario: Kill-switch makes vacuum a no-op
    Tool: Bash
    Preconditions: Same scratch.
    Steps:
      1. `OPENCODE_DCP_GC=0` and run vacuum.
      2. Assert file size unchanged; log mentions kill-switch.
    Evidence: `.sisyphus/evidence/task-9-vacuum-killswitch.txt`
  ```

  **Commit**: C4 (`feat(commands): add /dcp vacuum with backup + report`).

- [x] T10. **On-load auto-migrate (fail-soft + env kill-switch)**

  **What to do**:
  - Edit `lib/state/persistence.ts` load path (around `loadSessionState`).
  - After parse, check `state.prune.snapshot?.version`. If undefined / < 1 AND `OPENCODE_DCP_GC !== '0'`:
    1. Wrap in try/catch.
    2. Acquire session lock.
    3. Copy current file to `<path>.migrate.bak.<ISO>` (7d retention).
    4. Run `compactPruneMessagesState`.
    5. Set `state.prune.snapshot = {version: 1}`.
    6. Serialize + atomic write via T8 path.
    7. Release lock.
    8. Log info: `dcp.gc.migrate session=<id> blocks_pre=N blocks_post=M`.
  - On any throw: keep loaded (legacy) state in memory, do NOT crash, log warning with stack, increment `stats.migrate_failed`.
  - Use logger from T11 (rate-limit applies).
  - The migration must complete BEFORE the load function returns (inline blocking is acceptable per Metis directive; document latency expectation ≤ 1s for 1MB session).

  **Must NOT do**:
  - Migrate when `OPENCODE_DCP_GC=0`.
  - Migrate inside session lock held by an in-flight compress (lock contention handled by waiting).
  - Schedule background migration without explicit user opt-in (inline only).
  - Hold lock during the parse step (parse first, lock only for migrate path).
  - Delete `.migrate.bak.*` files inside the current load call (reap on next load only).
  - Fleet-scan; per-session only.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Hot path on every session load; fail-soft critical; rollback semantics important.
  - **Skills**: [] — TS + fs.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T9, T11, T12, T13). Wave: 3. Blocks: T24, T30. Blocked By: T1, T6, T7, T8.

  **References**:
  - `lib/state/persistence.ts` — load path.
  - T7 — `snapshot.version` field.
  - T8 — atomic write.
  - Oracle prescription: "on-load auto-migrate gated by separate gcVersion marker".
  - Metis directives: fail-soft + `.bak` + kill-switch.

  **Acceptance Criteria** (TDD; T24 covers):
  - [ ] Loading a legacy session (no `snapshot.version`) triggers migration; file shrinks; `<path>.migrate.bak.<ISO>` written.
  - [ ] Second load of same session: `snapshot.version === 1` present; no migration runs (idempotent).
  - [ ] Synthetic throw injected into compact — load returns uncompacted state; warning logged; no crash.
  - [ ] `OPENCODE_DCP_GC=0` load: no migration; `snapshot.version` remains undefined.
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: First load migrates
    Tool: Bash
    Preconditions: Scratch dir with legacy target session (no snapshot.version).
    Steps:
      1. Load session.
      2. Assert file shrinks to ≤ 100KB.
      3. Assert `<path>.migrate.bak.<ISO>` exists with pre-migration content.
      4. Assert `jq '.prune.snapshot.version' <file>` → `1`.
    Evidence: `.sisyphus/evidence/task-10-first-load.txt`
  ```
  ```
  Scenario: Second load is no-op
    Tool: Bash
    Preconditions: Already-migrated session.
    Steps:
      1. Record mtime.
      2. Load again.
      3. Assert mtime unchanged (no rewrite).
    Evidence: `.sisyphus/evidence/task-10-idempotent.txt`
  ```
  ```
  Scenario: Fail-soft on compact throw
    Tool: Bash (node REPL with monkey-patch)
    Preconditions: Monkey-patch compact to throw on first call.
    Steps:
      1. Load session.
      2. Assert no throw at top level.
      3. Assert state has all 66 blocks intact in memory.
      4. Assert warning log present; `stats.migrate_failed` incremented.
    Expected Result: Production never crashes due to GC bug.
    Failure Indicators: Throw propagates → production session loads break.
    Evidence: `.sisyphus/evidence/task-10-failsoft.log`
  ```
  ```
  Scenario: Kill-switch blocks migration
    Tool: Bash
    Preconditions: Legacy session in scratch.
    Steps:
      1. `OPENCODE_DCP_GC=0` load.
      2. Assert file unchanged.
      3. Assert state loaded with all 66 blocks (legacy mode).
    Evidence: `.sisyphus/evidence/task-10-killswitch.txt`
  ```

  **Commit**: C4 (`feat(persistence): on-load auto-migrate to snapshot.version=1 with fail-soft`).

- [x] T11. **Logger rate-limit for migration / GC warnings**

  **What to do**:
  - Edit existing logger module (likely `lib/state/log.ts` or `lib/observability/log.ts`; verify via grep).
  - Add `rateLimitedWarn(key: string, message: string, opts?: {windowMs?: number, maxPerWindow?: number})`.
  - Defaults: `windowMs = 60_000`, `maxPerWindow = 5`.
  - Track per-key counter + window start in module-level Map.
  - When over limit: write single summary line `dcp.log.suppressed key=<key> dropped=N within=<windowMs>ms` at end of window.
  - Apply rate-limit to: migration warnings (T10), GC fallback warnings (T6), budget breach logs (T17), placeholder backfill mismatch logs (T2).

  **Must NOT do**:
  - Rate-limit info/debug logs (only warn).
  - Drop ERROR-level entries.
  - Share rate-limit state across sessions (key includes sessionId).
  - Introduce new logging dependency.

  **Recommended Agent Profile**:
  - **Category**: `quick` — Small utility + wire to 4 call sites.
  - **Skills**: [] — pure TS.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T9, T10, T12, T13). Wave: 3. Blocks: none. Blocked By: T0a.

  **References**:
  - Existing logger module (grep `lib/` for `warn(`).
  - Metis directive: "Logger rate-limit for migration warnings".

  **Acceptance Criteria**:
  - [ ] `rateLimitedWarn` exported and wired to 4 callsites.
  - [ ] Test: invoke same key 100 times in tight loop → only 5 warnings + 1 summary printed.
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Rate-limit suppresses flood
    Tool: Bash (node REPL)
    Preconditions: Logger imported in test.
    Steps:
      1. Loop 100 calls of `rateLimitedWarn('test', 'msg')` within 1 second.
      2. Capture stderr.
      3. Assert ≤ 6 lines emitted (5 warnings + 1 summary).
    Expected Result: Bounded log volume even on flood.
    Evidence: `.sisyphus/evidence/task-11-ratelimit.log`
  ```

  **Commit**: C4 (`feat(log): add rateLimitedWarn for GC/migration warnings`).

- [x] T12. **`/dcp decompress` — squash decompress restores raw messages**

  **What to do**:
  - Edit `lib/commands/decompress.ts`.
  - On decompress of a block:
    1. Set `block.active = false` and `block.deactivatedByUser = true`.
    2. Update `byMessageId` entries: remove block ID from `activeBlockIds` for every covered message (keep in `allBlockIds`).
    3. Update `activeBlockIds` and `activeByAnchorMessageId`.
    4. Save state (serialize → atomic write).
  - The block STAYS in `blocksById` (because `deactivatedByUser=true` makes it a GC root in compact). User can `/dcp recompress` it (T13).
  - Document UX shift: messages covered by the now-deactivated rollup re-render as raw OpenCode messages on next context build. If raw messages were compacted by core, they may be partially unavailable — emit notice in command output.

  **Must NOT do**:
  - Delete block from `blocksById`.
  - Restore consumed children to active (squash semantics: only the rollup itself is the unit of decompression).
  - Touch raw OpenCode messages (DCP does not own them).
  - Skip the `deactivatedByUser=true` flag (T13 + GC root rule depend on it).

  **Recommended Agent Profile**:
  - **Category**: `deep` — Cross-module UX (state + render + raw fallback).
  - **Skills**: [] — TS + state.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T9, T10, T11, T13). Wave: 3. Blocks: T25. Blocked By: T1, T3, T6.

  **References**:
  - `lib/commands/decompress.ts` — current command.
  - `lib/state/types.ts` — `deactivatedByUser` field (must already exist for snowball-fix; verify in T0d audit).
  - `lib/compress/renderer.ts` — active-block render path.
  - Oracle finding: "squash decompress restores raw OpenCode messages, not child summaries".

  **Acceptance Criteria** (TDD; T25 covers):
  - [ ] Decompressing the target session's b66: `b66.active === false`, `b66.deactivatedByUser === true`; b66 still in blocksById.
  - [ ] Subsequent compact retains b66 (root via deactivatedByUser); does not promote children.
  - [ ] `byMessageId` entries previously anchored by b66 no longer list b66 in `activeBlockIds`.
  - [ ] On next context build, messages m0001–m0510 render as raw (or as available raw subset).
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Decompress rollup, raw messages re-render
    Tool: Bash (node REPL)
    Preconditions: Scratch session with active b66 covering m0001–m0510.
    Steps:
      1. Run decompress for b66.
      2. Inspect state: assert flags as documented.
      3. Trigger context build.
      4. Assert active block list no longer contains b66.
      5. Assert raw messages emitted (if present in core state).
    Evidence: `.sisyphus/evidence/task-12-decompress.json`
  ```

  **Commit**: C4 (`feat(commands): /dcp decompress restores raw via deactivatedByUser flag`).

- [x] T13. **`/dcp recompress` + `compression-targets.ts` graceful with GC'd siblings**

  **What to do**:
  - Edit `lib/commands/compression-targets.ts:80` (scan-for-recompress location).
  - Currently scans inactive blocks; with GC active most inactive non-user-deactivated blocks are GONE. Update to:
    1. Filter to `blocksById` entries with `deactivatedByUser === true` (these survive GC as roots).
    2. Sort by `deactivatedAt` desc (or stable order).
    3. Present as recompress candidates.
  - Edit `lib/commands/recompress.ts` (or equivalent):
    1. On recompress invocation: set `block.active = true`, `block.deactivatedByUser = false`.
    2. Re-register `byMessageId.activeBlockIds`.
    3. Save via T8 atomic path.
  - Edge case: if a recompressed block's `refBlockIds` point to blocks that have themselves been GC'd (because user decompressed both, then vacuum collapsed them later), emit warning and render with `[block N: referenced data unavailable]` placeholder (renderer fallback already supports this per `renderer.ts:74` semantics).

  **Must NOT do**:
  - Resurrect GC'd non-user-deactivated blocks (data is gone; that's the point of squash).
  - Restore children when recompressing a rollup (rollup is self-contained).
  - Auto-recompress on schedule (manual only).

  **Recommended Agent Profile**:
  - **Category**: `deep` — UX preservation + renderer fallback.
  - **Skills**: [] — TS.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T9, T10, T11, T12). Wave: 3. Blocks: T25. Blocked By: T1, T3, T6, T12.

  **References**:
  - `lib/commands/compression-targets.ts:80` — inactive scan location.
  - `lib/commands/recompress.ts` (or sibling) — recompress action.
  - `lib/compress/renderer.ts:74` — `[not found]` fallback semantics.
  - Oracle finding: "keep `deactivatedByUser` as extra GC roots".

  **Acceptance Criteria** (TDD; T25 covers):
  - [ ] Recompress candidates list includes only `deactivatedByUser === true` blocks.
  - [ ] Recompressing such a block: flips `active=true`, `deactivatedByUser=false`; byMessageId updates.
  - [ ] Recompressing a block whose refBlockIds child has been GC'd: renders with placeholder; no throw.
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Recompress decompressed block
    Tool: Bash (node REPL)
    Preconditions: After T12 scenario; b66 is deactivatedByUser.
    Steps:
      1. List recompress candidates → b66 present.
      2. Run recompress on b66.
      3. Assert state: `b66.active === true`, `b66.deactivatedByUser === false`.
      4. Trigger context build; assert b66 active rendering.
    Evidence: `.sisyphus/evidence/task-13-recompress.json`
  ```
  ```
  Scenario: Recompress with missing sibling renders placeholder
    Tool: Bash (node REPL)
    Preconditions: Fabricate state with rollup R with refBlockIds=[1,2]; vacuum collapsed b1 (deactivatedByUser then deeper vacuum cleared it).
    Steps:
      1. Recompress R.
      2. Render context.
      3. Assert no throw; rendered output contains placeholder for b1.
    Evidence: `.sisyphus/evidence/task-13-missing-sibling.txt`
  ```

  **Commit**: C4 (`feat(commands): recompress lists deactivatedByUser blocks; graceful missing refs`).

### Wave 4 — Audit & Transactional Commit

- [x] T14. **`byMessageId` 14-consumer verification (Contract β implementation)**

  **What to do**:
  - For each consumer listed in T0d audit doc:
    1. Open consumer file.
    2. Verify the post-rebuild byMessageId shape matches consumer's expectations (read patterns documented in audit).
    3. If preservation contract documented (e.g., `tokenCount` carry-over), verify T1 implementation honors it; if not honored, file a fix-up edit to T1 in this task's commit.
    4. Add a one-line audit comment in the consumer file: `// byMessageId: rebuilt by lib/state/gc.ts; preserved fields: <list>` (above the relevant import or first access).
  - Produce `.sisyphus/evidence/task-14-consumer-verification.md` matrix: `file:line | contract | T1 honors? | comment-added?`.
  - Each row must be `YES` for T1-honors before this task can complete; otherwise patch T1 (within this same commit batch C5) and re-verify.

  **Must NOT do**:
  - Modify consumer semantics (only one-line audit comment).
  - Change `byMessageId` schema.
  - Skip a consumer because it "looks unaffected" — every site verified end-to-end.
  - Add new fields to entries.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — 14 files of audit, careful read.
  - **Skills**: [] — LSP + careful read.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T15, T16, T17, T18). Wave: 4. Blocks: T29. Blocked By: T0d, T1, T6.

  **References**:
  - T0d audit doc — consumer list with preservation contracts.
  - T1 implementation — rebuild logic.
  - Metis directive: "audit + rebuild + verify across 14 consumers".

  **Acceptance Criteria**:
  - [ ] Verification matrix exists; every row marked `T1-honors: YES` and `comment-added: YES`.
  - [ ] `grep -r 'byMessageId: rebuilt by lib/state/gc.ts' lib --include='*.ts' | wc -l` ≥ 14.
  - [ ] No consumer file logic changed (only comment additions); `git diff --stat` shows minimal lines per file.
  - [ ] `npm run typecheck` clean.
  - [ ] `npm test` passes for all 14 consumer-related test files (regression).

  **QA Scenarios**:
  ```
  Scenario: Every consumer documented in source
    Tool: Bash
    Preconditions: T14 patches applied.
    Steps:
      1. `grep -l 'byMessageId: rebuilt by lib/state/gc.ts' lib --include='*.ts'` → count files ≥ 14.
      2. `git diff lib | grep -E '^\+' | grep -v 'byMessageId: rebuilt' | wc -l` → 0 (no semantic changes).
    Evidence: `.sisyphus/evidence/task-14-comment-coverage.txt`
  ```
  ```
  Scenario: Property-test contract for active/all/preservation
    Tool: npm test
    Preconditions: T29 test file present.
    Steps:
      1. `npm test -- bymessageid-consumers`
      2. Inspect output: every assertion across 14 consumer surfaces passes.
    Evidence: `.sisyphus/evidence/task-14-property.log`
  ```

  **Commit**: C5 (`audit(state): verify byMessageId 14-consumer contracts post-rebuild`).

- [x] T15. **Hook-triggered save lock audit**

  **What to do**:
  - Grep all `saveSessionState` / `serializePruneMessagesState` callers.
  - For each: verify call is inside `lib/state/lock.ts` lock acquisition.
  - Specifically check: `lib/hooks/`, `lib/commands/`, any background timer that triggers save.
  - For any uncovered call site: wrap with lock acquisition.
  - Document audit in `.sisyphus/evidence/task-15-save-callsites.md`: `file:line | locked? | fix applied?`.

  **Must NOT do**:
  - Introduce a parallel lock; reuse `lib/state/lock.ts`.
  - Hold lock during model API calls or rendering (only the save itself).
  - Change save semantics; only wrap with lock if missing.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — Audit across hooks + commands.
  - **Skills**: [] — grep + careful read.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T14, T16, T17, T18). Wave: 4. Blocks: T27. Blocked By: T8.

  **References**:
  - `lib/state/lock.ts` — lock primitive.
  - Oracle pitfall: "some hook-triggered saves occur outside the compression lock".

  **Acceptance Criteria**:
  - [ ] Audit matrix complete; every save call site marked `locked: YES`.
  - [ ] `npm run typecheck` clean.
  - [ ] `npm test -- save-lock` (test added in T27) passes.

  **QA Scenarios**:
  ```
  Scenario: All save sites covered by lock
    Tool: Bash
    Preconditions: T15 audit + patches applied.
    Steps:
      1. `grep -rn 'saveSessionState\|serializePruneMessagesState' lib --include='*.ts'` → enumerate call sites.
      2. Cross-check matrix: every site → `locked: YES`.
    Evidence: `.sisyphus/evidence/task-15-save-callsites.md`
  ```

  **Commit**: C5 (`audit(state): wrap remaining save call sites in session lock`).

- [x] T16. **Draft state shallow-clone (Contract γ transactional commit)**

  **What to do**:
  - Edit `lib/compress/state.ts:281` (`applyCompressionState`) and `lib/compress/pipeline.ts`.
  - Refactor compression apply to:
    1. Build `draftMessagesState` via shallow clone: new Map for `blocksById`, `byMessageId`, `activeByAnchorMessageId`; new Set for `activeBlockIds`. Block / entry objects shallow-copied only when about to mutate.
    2. Run all current `applyCompressionState` mutations against `draft`, NOT live `messagesState`.
    3. After apply: call `compactPruneMessagesState(draft)` and budget gates (T17).
    4. If validations pass: atomically swap live state to draft (assign Maps/Sets back, no field-by-field copy).
    5. If validations fail: discard draft; emit warning; live state untouched.
  - This is the production transactional commit pattern; budget breach in test mode (T17) throws here.

  **Must NOT do**:
  - Use undo journal (per Oracle: state.ts mutates too many places).
  - Deep-clone (perf cost; shallow is sufficient).
  - Commit partially on validation failure.
  - Skip the swap if validation passes (must commit on green).

  **Recommended Agent Profile**:
  - **Category**: `ultrabrain` — Refactor of hot mutation site; must preserve all existing semantics.
  - **Skills**: [] — pure TS refactor.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T14, T15, T17, T18). Wave: 4. Blocks: T26. Blocked By: T1.

  **References**:
  - `lib/compress/state.ts:281` — `applyCompressionState` body.
  - `lib/compress/pipeline.ts` — compose order.
  - Oracle prescription: shallow-copy maps/sets + cloned block/entry objects only when mutating.
  - Contract γ in this plan.

  **Acceptance Criteria** (TDD; T26 covers):
  - [ ] Live state untouched when budget gate fails (verified via deep-equal before/after).
  - [ ] Live state matches draft when gate passes (deep-equal).
  - [ ] All existing compress tests still pass (regression).
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Failed gate leaves live state intact
    Tool: Bash (node REPL)
    Preconditions: Force budget gate failure via env (T17 `OPENCODE_DCP_BUDGET_STRICT=1` + low cap).
    Steps:
      1. `before = deepClone(state)`
      2. Run compress; expect throw or rejection.
      3. `after = deepClone(state)`
      4. Assert `deepEqual(before, after)`.
    Expected Result: Atomicity preserved; partial state never visible.
    Failure Indicators: State diverges → transactional contract broken.
    Evidence: `.sisyphus/evidence/task-16-atomicity.json`
  ```

  **Commit**: C5 (`feat(compress): transactional draft commit with shallow clone`).

- [x] T17. **Budget gates (post-GC, commit-boundary)**

  **What to do**:
  - Add `lib/state/budgets.ts` exporting `enforceBudgets(state, opts): {ok: boolean, breaches: BudgetBreach[]}`.
  - Budgets:
    1. `maxStoredBlockBytes`: 128 KiB per block (`JSON.stringify(block).length`).
    2. `maxSerializedStateBytes`: 1 MiB post-GC.
    3. `maxBlocksPerSession`: 512 kept blocks post-GC.
    4. `maxRollupAfterBeforeRatio`: 0.80 for squash rollups when consumed live summaries combined > 32 KiB.
    5. `bodyLeakBytes`: 2 KiB — if a squash rollup's stored summary contains a verbatim substring (≥ 256 chars) from a consumed child's stored body, count breach (T18 owns the formal scanner).
  - On breach:
    - Default (production): log warn via T11 rate-limited logger; continue.
    - When `process.env.OPENCODE_DCP_BUDGET_STRICT === '1'`: throw `BudgetExceeded(breaches)`.
  - Wire into T16 commit pipeline: called against draft state AFTER `compactPruneMessagesState`, BEFORE swap.

  **Must NOT do**:
  - Apply budgets against pre-GC state (existing bloated sessions would fail before migration could help).
  - Add cumulative-session bounds.
  - Throw in production by default (log+continue).
  - Add new budget fields beyond the 5 listed (resist scope creep).

  **Recommended Agent Profile**:
  - **Category**: `deep` — Multi-budget logic + env-dependent posture.
  - **Skills**: [] — TS.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T14, T15, T16, T18). Wave: 4. Blocks: T26. Blocked By: T1.

  **References**:
  - Oracle budget recommendations.
  - T11 logger.
  - T18 body-leak scanner.

  **Acceptance Criteria** (TDD; T26 covers):
  - [ ] All 5 budget checks implemented; each independently testable.
  - [ ] Production breach: log + continue; commit succeeds.
  - [ ] Strict env breach: throws `BudgetExceeded`; commit aborts.
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Strict env throws on rollup ratio breach
    Tool: Bash (node REPL)
    Preconditions: Fabricate rollup with consumed summaries 100 KiB total; rollup summary 95 KiB (ratio 0.95 > 0.80).
    Steps:
      1. `OPENCODE_DCP_BUDGET_STRICT=1` env.
      2. Apply compress.
      3. Assert throws `BudgetExceeded` with `rollupRatio` in breach list.
    Evidence: `.sisyphus/evidence/task-17-strict-throw.log`
  ```
  ```
  Scenario: Production logs and continues
    Tool: Bash (node REPL)
    Preconditions: Same fabricated state; env unset.
    Steps:
      1. Apply compress.
      2. Assert no throw.
      3. Capture warn log via T11 rate-limit — contains breach details.
    Evidence: `.sisyphus/evidence/task-17-prod-logs.log`
  ```

  **Commit**: C5 (`feat(state): enforceBudgets at commit boundary (env-gated strict mode)`).

- [x] T18. **Body leak guard (formal scanner)**

  **What to do**:
  - Add `lib/state/body-leak.ts` exporting `detectBodyLeak(draftBlock, consumedBlocks): {leak: boolean, bytes: number}`.
  - Algorithm:
    1. For each consumed block: extract `storedSummary` (or `renderedSummary` if stored is empty).
    2. Tokenize child body into shingles of length 256 chars (sliding window, step 128).
    3. For each shingle: check if present as substring of draft rollup's stored summary.
    4. If any shingle matches: record `bytes += shingle.length`.
    5. Return aggregate. If `bytes > 2048` (= 2 KiB): `leak: true`.
  - Called by T17 as part of `bodyLeakBytes` budget.
  - Performance: cap shingle iteration to 10k operations per block pair; if exceeded, emit warn and skip (conservative pass).

  **Must NOT do**:
  - Use semantic similarity / embeddings (substring match only).
  - Mutate either body.
  - Block compression on near-miss (≤ 2 KiB is allowed; this is a leak GUARD, not a perfect dedup).

  **Recommended Agent Profile**:
  - **Category**: `deep` — String algorithm + perf budget.
  - **Skills**: [] — TS.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T14, T15, T16, T17). Wave: 4. Blocks: T26. Blocked By: T0a.

  **References**:
  - Oracle: "2 KiB verbatim body leak guard".
  - T17 wiring.

  **Acceptance Criteria** (TDD; T26 covers):
  - [ ] Fabricate rollup containing 5 KiB verbatim slice of consumed child → `leak: true, bytes ≥ 5000`.
  - [ ] Fabricate rollup with paraphrase of child (no 256-char substring overlap) → `leak: false`.
  - [ ] Pathological large child (1 MiB): completes within perf cap; emits skip warning.
  - [ ] `npm run typecheck` clean.

  **QA Scenarios**:
  ```
  Scenario: Verbatim leak detected
    Tool: Bash (node REPL)
    Preconditions: Fabricate child body 10 KiB; rollup summary embeds first 5 KiB verbatim.
    Steps:
      1. Call `detectBodyLeak(rollup, {child})`.
      2. Assert `leak === true && bytes >= 5000`.
    Evidence: `.sisyphus/evidence/task-18-leak-detected.json`
  ```
  ```
  Scenario: Paraphrase allowed
    Tool: Bash (node REPL)
    Preconditions: Rollup is a true summary, no 256-char overlap.
    Steps:
      1. Call `detectBodyLeak`.
      2. Assert `leak === false`.
    Evidence: `.sisyphus/evidence/task-18-paraphrase-clean.json`
  ```

  **Commit**: C5 (`feat(state): detectBodyLeak shingle-based 2KiB guard`).

### Wave 5 — Tests (node:test framework, ONE test file per task)

> All test tasks: framework is `node:test` (NEVER `bun test`). Each file uses `XDG_DATA_HOME` + `process.pid` isolation pattern (see `tests/compress-range.test.ts:1-19`). Each task creates ONE test file with full coverage matrix for its target module.

- [x] T19. **`tests/state-gc.test.ts` — reachability + idempotency + purity (T1 coverage)**

  **What to do**:
  - 10 test cases covering Oracle invariants 1–6 + 10:
    1. Empty state → compact no-op.
    2. Single active block, no refs → only that block retained.
    3. Squash chain (b1 inactive, b2 active w/ refBlockIds=[1]) → b1 retained.
    4. Inactive block not referenced → dropped.
    5. `deactivatedByUser=true` block (active=false) → retained as root.
    6. Deep DAG (10 levels) → fully retained when root references chain.
    7. Re-rollup N=10 times → size bounded.
    8. Idempotency: compact(compact(s)) deep-equals compact(s).
    9. Purity: input state byte-equal before/after.
    10. byMessageId rebuild: tokenCount preserved; allBlockIds = activeBlockIds ∪ (live ∩ oldAllBlockIds).
  - Use `node:test` `describe`/`it`; assertions via `node:assert/strict`.

  **Must NOT do**: use `bun test`; deep-clone fixtures unnecessarily; share state across tests.

  **Recommended Agent Profile**: `unspecified-high`. Skills: [].

  **Parallelization**: YES (with T20–T29). Wave: 5. Blocked By: T1, T6.

  **References**: Oracle invariants 1–6, 10; `tests/compress-range.test.ts:1-19` isolation pattern.

  **Acceptance Criteria**:
  - [ ] `npm test -- state-gc` → 10 passing, 0 failing.
  - [ ] Coverage report shows `lib/state/gc.ts` branch coverage ≥ 95%.

  **QA Scenarios**:
  ```
  Scenario: Full suite green
    Tool: Bash
    Preconditions: T1 + T6 deployed.
    Steps: 1. `npm test -- state-gc.test.ts 2>&1 | tee .sisyphus/evidence/task-19-suite.log`. 2. Assert exit 0 + `10 pass`.
    Evidence: `.sisyphus/evidence/task-19-suite.log`
  ```

  **Commit**: C6 (`test(state): cover compactPruneMessagesState invariants`).

- [x] T20. **`tests/snowball-rollup-regression.test.ts` — block-rollup squash semantics + 10-rollup bound (T3 coverage)**

  **What to do**:
  - 5 cases:
    1. Single block-rollup consuming 3 blocks → `refBlockIds = []` (squash) AND `summaryTokens > 0` (bug fix).
    2. After apply + compact: ONLY the rollup block survives in `blocksById` (consumed children dropped).
    3. User-decompress rollup (T12 sets `deactivatedByUser=true`, `active=false`) + compact: rollup retained as `deactivatedByUser` GC root; consumed children remain absent (already GC'd).
    4. Subsequent rollup consuming the user-decompressed rollup + compact: chain collapses to the newest rollup; previous artifacts dropped (no retention).
    5. Snowball bound: 10 sequential rollups on a fresh session → final `blocksById.size ≤ 2` (active newest rollup + at most one `deactivatedByUser` root) AND on-disk file size ≤ 1.5 × size after first rollup.

  **Must NOT do**: use synthetic fake `wrapCompressedSummary`; call the real one.

  **Recommended Agent Profile**: `unspecified-high`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T3, T6.

  **References**: `lib/compress/state.ts:159-171`; Metis snowball regression note (10 rollups bound).

  **Acceptance Criteria**:
  - [ ] `npm test -- snowball-rollup-regression` → 5 passing.
  - [ ] Test 5 asserts file size after 10 rollups ≤ 1.5 × size after first rollup (regression bound from Metis).

  **QA Scenarios**:
  ```
  Scenario: 10-rollup snowball bounded
    Tool: Bash
    Steps: 1. Run test. 2. Assert pass. 3. Inspect captured size ratio in test output.
    Evidence: `.sisyphus/evidence/task-20-snowball.log`
  ```

  **Commit**: C6 (`test(compress): block-rollup squash drops consumed children + 10-rollup bound`).

- [x] T21. **`tests/rebase-conflict.test.ts` — inactive consumedBlockIds rejection (T4 coverage)**

  **What to do**: 4 cases: (1) single rollup no conflict → rebase OK; (2) concurrent rollup deactivates consumed block → reject; (3) block-rollup with `requiredBlockIds: []` and inactive `consumedBlockIds` → reject (the gap closed); (4) consumed block deactivated by *this* rollup's apply — not a conflict.

  **Recommended Agent Profile**: `unspecified-high`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T4.

  **References**: `lib/compress/pipeline.ts:120-142`; Oracle concurrency finding.

  **Acceptance Criteria**: `npm test -- rebase-conflict` → 4 passing.

  **QA Scenarios**:
  ```
  Scenario: Concurrent rebase rejection
    Tool: Bash
    Steps: 1. Run test. 2. Assert pass.
    Evidence: `.sisyphus/evidence/task-21-rebase.log`
  ```

  **Commit**: C6 (`test(pipeline): rebase rejects on inactive consumedBlockIds`).

- [x] T22. **`tests/placeholder-backfill.test.ts` — parser grammar (T2 coverage)**

  **What to do**: 8 cases: structural standalone token `(b3)` → [3]; prose mention `the algorithm (b3) was tested` → []; fenced code `\`\`\`\n(b3)\n\`\`\`` → []; inline backtick `\`(b3)\`` → []; multiple `(b3) (b7)` → [3,7]; dedupe `(b3) (b3)` → [3]; non-existent target `(b999)` with no b999 in consumedBlocks/blocksById → dropped; mixed `(b3, b7)` comma-grouped → [3,7].

  **Recommended Agent Profile**: `ultrabrain`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T2.

  **References**: Contract ε; T2 parser.

  **Acceptance Criteria**: `npm test -- placeholder-backfill` → 8 passing.

  **QA Scenarios**:
  ```
  Scenario: Grammar precision
    Tool: Bash
    Steps: 1. Run test. 2. Inspect output for prose-rejection case explicit pass.
    Evidence: `.sisyphus/evidence/task-22-parser.log`
  ```

  **Commit**: C6 (`test(compress): placeholder backfill grammar`).

- [x] T23. **`tests/dcp-vacuum.test.ts` — vacuum command (T9 coverage)**

  **What to do**: 5 cases: (1) vacuum target baseline → size drops, vacuum.bak written; (2) vacuum on already-compact session → no-op except `snapshot.version` set; (3) concurrent vacuum + compress → both complete via lock; (4) kill-switch `OPENCODE_DCP_GC=0` → no-op + log; (5) vacuum.bak older than 30d cleaned on next vacuum.

  **Recommended Agent Profile**: `unspecified-high`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T9.

  **References**: T9 implementation; Oracle vacuum prescription.

  **Acceptance Criteria**: `npm test -- dcp-vacuum` → 5 passing; concurrency test uses `Promise.all` + lock.

  **QA Scenarios**:
  ```
  Scenario: Vacuum end-to-end against baseline
    Tool: Bash
    Steps: 1. Copy baseline to test scratch. 2. Run test. 3. Assert size pre 870KB → post ≤ 100KB.
    Evidence: `.sisyphus/evidence/task-23-vacuum.log`
  ```

  **Commit**: C6 (`test(commands): /dcp vacuum invariants and concurrency`).

- [x] T24. **`tests/migrate-on-load.test.ts` — on-load auto-migrate (T10 coverage)**

  **What to do**: 6 cases: (1) legacy fixture migrates; (2) v1 fixture no-op; (3) compact throw → fail-soft + warn; (4) kill-switch blocks; (5) `.migrate.bak.<ISO>` created with pre-migration content; (6) old `.migrate.bak` reaped after 7d.

  **Recommended Agent Profile**: `unspecified-high`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T10.

  **References**: T10; Metis fail-soft directive.

  **Acceptance Criteria**: `npm test -- migrate-on-load` → 6 passing; case (3) injected via module mock for `compactPruneMessagesState`.

  **QA Scenarios**:
  ```
  Scenario: Fail-soft on synthetic throw
    Tool: Bash
    Steps: 1. Run test. 2. Inspect output for `warn` + state unmigrated.
    Evidence: `.sisyphus/evidence/task-24-migrate.log`
  ```

  **Commit**: C6 (`test(persistence): on-load migration fail-soft + idempotency`).

- [x] T25. **`tests/decompress-recompress-ux.test.ts` — squash UX preserved (T12 + T13 coverage)**

  **What to do**: 5 cases: (1) decompress rollup sets `deactivatedByUser=true`, retains via compact; (2) decompress + serialize round-trip preserves flag; (3) recompress flips flag back, b66 active; (4) recompress with missing refBlockIds child → renders placeholder, no throw; (5) compression-targets candidate scan returns only `deactivatedByUser` blocks.

  **Recommended Agent Profile**: `unspecified-high`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T12, T13.

  **References**: T12, T13; Oracle decompress UX guidance.

  **Acceptance Criteria**: `npm test -- decompress-recompress-ux` → 5 passing.

  **QA Scenarios**:
  ```
  Scenario: Full UX round-trip
    Tool: Bash
    Steps: 1. Run test. 2. Assert pass.
    Evidence: `.sisyphus/evidence/task-25-ux.log`
  ```

  **Commit**: C6 (`test(commands): decompress + recompress UX continuity`).

- [x] T26. **`tests/transactional-budget.test.ts` — atomic commit + budget gates (T16 + T17 + T18 coverage)**

  **What to do**: 8 cases: (1) gate passes → live state == draft (deep-equal); (2) strict gate fails → live state unchanged (deep-equal pre vs post); (3) production gate fails → live state == draft (commit anyway, warn logged); (4) maxStoredBlockBytes breach detected; (5) maxSerializedStateBytes breach detected; (6) maxBlocksPerSession breach detected; (7) maxRollupAfterBeforeRatio breach when consumed live summaries > 32 KiB; (8) bodyLeak ≥ 2 KiB breach via T18 scanner.

  **Recommended Agent Profile**: `unspecified-high`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T16, T17, T18.

  **References**: T16, T17, T18; Oracle budget thresholds.

  **Acceptance Criteria**: `npm test -- transactional-budget` → 8 passing.

  **QA Scenarios**:
  ```
  Scenario: Strict gate atomic rollback
    Tool: Bash
    Steps: 1. Run test. 2. Inspect output for deep-equal before/after on strict failure.
    Evidence: `.sisyphus/evidence/task-26-tx-budget.log`
  ```

  **Commit**: C6 (`test(state): transactional commit + budget enforcement`).

- [x] T27. **`tests/concurrent-vacuum-compress.test.ts` — lock interleave (T9 + T15 coverage)**

  **What to do**: 4 cases: (1) sequential vacuum + compress: both succeed; (2) concurrent vacuum + compress launched via `Promise.all` → lock serializes, both succeed, final state consistent; (3) compress holding lock; vacuum waits; (4) hook-triggered save during vacuum → waits for lock.

  **Recommended Agent Profile**: `ultrabrain`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T9, T15.

  **References**: `lib/state/lock.ts`; T15 audit.

  **Acceptance Criteria**: `npm test -- concurrent-vacuum-compress` → 4 passing; no deadlock within 10s timeout.

  **QA Scenarios**:
  ```
  Scenario: Concurrent path serialized
    Tool: Bash
    Steps: 1. Run test with 10s timeout. 2. Assert pass + final blocksById.size matches expected post-both.
    Evidence: `.sisyphus/evidence/task-27-concurrent.log`
  ```

  **Commit**: C6 (`test(state): concurrent vacuum+compress lock serialization`).

- [x] T28. **`tests/atomic-write.test.ts` — tmp+rename crash safety (T8 coverage)**

  **What to do**: 4 cases: (1) successful save: target updated, `.bak` rolls; (2) injected `process.kill` mid-write via child process: target unchanged OR fully new content (never partial JSON); (3) disk-full (mocked `writeFile` throws ENOSPC): tmp removed, target unchanged, error rethrown; (4) `.bak` TTL: aged `.bak` reaped on load.

  **Recommended Agent Profile**: `deep`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T8.

  **References**: T8; Oracle atomicity note.

  **Acceptance Criteria**: `npm test -- atomic-write` → 4 passing; crash test spawns child via `child_process.fork`.

  **QA Scenarios**:
  ```
  Scenario: Mid-write crash leaves target valid
    Tool: Bash
    Steps: 1. Run test. 2. Inspect: target file JSON.parse() succeeds in all 100 random crash attempts.
    Evidence: `.sisyphus/evidence/task-28-atomic.log`
  ```

  **Commit**: C6 (`test(persistence): atomic write under crash injection`).

- [x] T29. **`tests/bymessageid-consumers.test.ts` — 14-consumer property tests (T14 coverage)**

  **What to do**: For each of the 14 consumers from T0d audit: 1 property assertion that consumer's expected invariant holds post-rebuild. Cases include: (a) `coverage.ts:41`: `entry.activeBlockIds.length === count(live active blocks anchored at messageId)`; (b) `sync.ts:107`: sync emits no orphan entries; (c) `decompress.ts`: deactivatedByUser block remains in `byMessageId.allBlockIds`; (d-n) all other consumers, one assertion each. Total ≥ 14 test cases.

  **Recommended Agent Profile**: `unspecified-high`. Skills: [].

  **Parallelization**: YES. Wave: 5. Blocked By: T14.

  **References**: T0d audit; T14 verification matrix.

  **Acceptance Criteria**: `npm test -- bymessageid-consumers` → ≥ 14 passing; matches T14 audit row count.

  **QA Scenarios**:
  ```
  Scenario: Every consumer invariant holds
    Tool: Bash
    Steps: 1. Run test. 2. Assert count of passing matches T14 matrix row count.
    Evidence: `.sisyphus/evidence/task-29-consumers.log`
  ```

  **Commit**: C6 (`test(state): byMessageId consumer property invariants`).

### Wave 6 — Production Dry-Run

- [x] T30. **Sample-100 production migration dry-run**

  **What to do**:
  - Pick 100 random session files from `~/.local/share/opencode/storage/plugin/dcp/*.json`.
  - `cp` each to `/tmp/dcp-dryrun/` (read-only access; no production mutation).
  - For each: run on-load auto-migrate (T10) against the local copy with `XDG_DATA_HOME=/tmp/dcp-dryrun`. Implementation: **author `scripts/dryrun-migrate.mjs`** (ESM module, committed in C5) that imports DCP's load path, iterates target sessions, captures metrics, emits TSV. Wire it to honor `XDG_DATA_HOME` for fixture isolation.
  - Capture metrics per session: `pre_bytes`, `post_bytes`, `pre_blocks`, `post_blocks`, `throw?`, `active_render_diff?`.
  - Acceptance:
    1. 0% throw rate (100/100 succeed).
    2. ≥ 95% sessions: `post_bytes ≤ pre_bytes`.
    3. 100% sessions: active block rendered output bit-identical before vs after migration (via `renderBlockForContext` round-trip comparison).
    4. 100% sessions: `byMessageId` rebuilt entries cover every anchor in `activeByAnchorMessageId`.
  - Output: `.sisyphus/evidence/task-30-dryrun-100.tsv` with one row per session.

  **Must NOT do**:
  - Touch production files (read-copy only).
  - Sample biased toward target session (random selection only).
  - Skip render-diff verification (the critical correctness check).
  - Aggregate; per-session metrics required.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — Production-scale validation; careful metrics collection.
  - **Skills**: [] — bash + jq + node.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T31). Wave: 6. Blocks: T32. Blocked By: T10.

  **References**: T10; Metis production-sample-100 directive.

  **Acceptance Criteria**:
  - [ ] `.sisyphus/evidence/task-30-dryrun-100.tsv` exists; 100 rows.
  - [ ] `awk -F'\t' '$5=="throw"' .sisyphus/evidence/task-30-dryrun-100.tsv | wc -l` → 0.
  - [ ] `awk -F'\t' '$2>$3' .sisyphus/evidence/task-30-dryrun-100.tsv | wc -l` ≥ 95 (post ≤ pre).
  - [ ] `awk -F'\t' '$6=="diff"' .sisyphus/evidence/task-30-dryrun-100.tsv | wc -l` → 0 (render bit-identical).
  - [ ] Summary report appended at bottom of TSV: aggregate bytes saved, p50/p95/p99 reduction ratios.

  **QA Scenarios**:
  ```
  Scenario: 100-sample migration dry-run
    Tool: Bash
    Preconditions: 100 random session files copied to /tmp/dcp-dryrun/.
    Steps:
      1. Run dry-run script authored above: `XDG_DATA_HOME=/tmp/dcp-dryrun node scripts/dryrun-migrate.mjs`.
      2. Inspect TSV output.
      3. Assert 4 acceptance metrics above.
    Expected Result: Zero throws, broad-fleet shrinkage, perfect render preservation.
    Failure Indicators: Any throw, any render diff → production blocked until fix.
    Evidence: `.sisyphus/evidence/task-30-dryrun-100.tsv`
  ```
  ```
  Scenario: Worst-case session
    Tool: Bash
    Preconditions: Identify largest of 100 samples.
    Steps:
      1. Record migration latency for largest.
      2. Assert latency ≤ 1.5s (latency-budget margin).
    Evidence: `.sisyphus/evidence/task-30-worst-case.txt`
  ```

  **Commit**: NO (Phase 6 audit; results inform deploy gate, not code).

- [x] T31. **Re-baseline target session POST-vacuum**

  **What to do**:
  - On a SCRATCH copy of `ses_1d3a77f50ffeaS1NcyP2XlA9lB.json`:
    1. Apply T9 vacuum.
    2. Run jq queries from T0b again.
    3. Compare to T0b numbers.
  - Expected post-vacuum:
    - `total_bytes` ≤ 100,000 (from 869,676 — ≥ 88% reduction).
    - `total_blocks` == 1 (just b66; deactivatedByUser=0).
    - `active_blocks` == 1.
    - `byMessageId` entries pruned to those covering b66.
  - Save report `.sisyphus/evidence/task-31-postvacuum.md` with side-by-side T0b vs post columns.
  - Inspect the renderable context for the active block: assert identical to T0b's active rendering (bit-equal via SHA-256 of `renderBlockForContext(b66, postState)`).

  **Must NOT do**:
  - Touch the real production session (scratch copy only).
  - Skip render-equivalence check.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-low` — Reuse T0b queries + diff.
  - **Skills**: [] — jq + bash.
  - **Skills Evaluated but Omitted**: none.

  **Parallelization**: Can Run In Parallel: YES (with T30). Wave: 6. Blocks: T35, F3. Blocked By: T9.

  **References**: T0b, T9; Oracle render-equivalence invariant.

  **Acceptance Criteria**:
  - [ ] `.sisyphus/evidence/task-31-postvacuum.md` exists; side-by-side table populated.
  - [ ] Post-vacuum bytes ≤ 100,000.
  - [ ] Active b66 render SHA-256 matches T0b's active rendering SHA-256.
  - [ ] `byMessageId` covers only b66's anchor range.

  **QA Scenarios**:
  ```
  Scenario: Render-equivalence preserved through vacuum
    Tool: Bash
    Preconditions: T0b SHA recorded.
    Steps: 1. Vacuum scratch copy. 2. Compute render SHA. 3. Assert equality.
    Evidence: `.sisyphus/evidence/task-31-render-sha.txt`
  ```

  **Commit**: NO (audit).

### Wave 7 — Deploy

- [ ] T32. **`oc-switch` DCP build**

  **What to do**:
  - On `feat/state-snapshot-gc` branch with all T1–T29 commits applied.
  - Run `cd /home/rate/opencode-dynamic-context-pruning && bun run build` (or repo's documented build command).
  - Verify build artifacts (dist or bundle) produced under expected path.
  - Inspect `~/.opencode/bin/oc-switch` to confirm DCP slot management points at this artifact dir.

  **Must NOT do**: switch slots yet (T34 owns switch); push branch (T36 owns push).

  **Recommended Agent Profile**: `quick`. Skills: [`bf-wsl-build-flash-msp` evaluated but omitted; pure node build, no firmware].

  **Parallelization**: Can Run In Parallel: NO. Wave: 7. Blocks: T33. Blocked By: T1–T29.

  **References**: `~/.opencode/bin/oc-switch` slot semantics.

  **Acceptance Criteria**: build exits 0; artifact size reasonable (< 5 MB); typecheck clean during build.

  **QA Scenarios**:
  ```
  Scenario: Build succeeds
    Tool: Bash
    Steps: 1. `bun run build 2>&1 | tee .sisyphus/evidence/task-32-build.log`. 2. Assert exit 0.
    Evidence: `.sisyphus/evidence/task-32-build.log`
  ```

  **Commit**: NO (deploy step, not code).

- [ ] T33. **`oc-switch` DCP test**

  **What to do**:
  - `npm test` (or equivalent) against the built artifact; all suites green.
  - Run regression: target session migration in scratch dir; assert 870KB → ≤ 100KB.

  **Must NOT do**: switch slots; ignore failing tests.

  **Recommended Agent Profile**: `quick`. Skills: [].

  **Parallelization**: NO. Wave: 7. Blocks: T34. Blocked By: T32.

  **References**: T32 artifact; T31 baseline.

  **Acceptance Criteria**: `npm test` exits 0; ≥ 70 tests pass (existing + 11 new); target session regression check passes.

  **QA Scenarios**:
  ```
  Scenario: All tests green on built artifact
    Tool: Bash
    Steps: 1. `npm test 2>&1 | tee .sisyphus/evidence/task-33-test.log`. 2. Assert exit 0.
    Evidence: `.sisyphus/evidence/task-33-test.log`
  ```

  **Commit**: NO.

- [ ] T34. **`oc-switch dcp` switch to new artifact**

  **What to do**:
  - Verify current symlink: `readlink ~/.cache/opencode/node_modules/@tarquinen/opencode-dcp`.
  - Use `oc-switch` to switch DCP slot to the newly built artifact directory.
  - Confirm symlink updated.
  - Document old slot for rollback.

  **Must NOT do**: switch any other slot (OpenCode core, OMA stays unchanged); skip rollback documentation.

  **Recommended Agent Profile**: `quick`. Skills: [].

  **Parallelization**: NO. Wave: 7. Blocks: T35. Blocked By: T33.

  **References**: `~/.opencode/bin/oc-switch`.

  **Acceptance Criteria**: symlink points at new artifact; rollback note recorded in `.sisyphus/notes/deploy-rollback.md`.

  **QA Scenarios**:
  ```
  Scenario: Slot switched cleanly
    Tool: Bash
    Steps: 1. `readlink` old vs new. 2. Assert change.
    Evidence: `.sisyphus/evidence/task-34-slot.txt`
  ```

  **Commit**: NO.

- [ ] T35. **24h production smoke**

  **What to do**:
  - Let live OpenCode sessions use the new DCP for at least 24 wall-clock hours.
  - At end of window, run jq summary across active production sessions in `~/.local/share/opencode/storage/plugin/dcp/`:
    1. Count sessions with `snapshot.version == 1` → expect > 50% (migrated).
    2. p50 / p95 / max bytes → compare against pre-deploy baseline.
    3. Any session with throw logged in `~/.config/opencode/logs/dcp/` → must be 0.
    4. Any new `.migrate.bak` younger than 24h → expect for every migrated session.
  - Document in `.sisyphus/evidence/task-35-smoke-24h.md`.

  **Must NOT do**: switch slot back during the 24h (unless smoke fails); modify production files.

  **Recommended Agent Profile**: `unspecified-low`. Skills: [].

  **Parallelization**: NO. Wave: 7. Blocks: T36, F3. Blocked By: T34.

  **References**: Metis 24h smoke directive.

  **Acceptance Criteria**:
  - [ ] Throw count: 0.
  - [ ] ≥ 50% of touched sessions show `snapshot.version: 1`.
  - [ ] No alert from rate-limited warn logger above 5 events/min across 24h.
  - [ ] Smoke report `.sisyphus/evidence/task-35-smoke-24h.md` populated.

  **QA Scenarios**:
  ```
  Scenario: 24h smoke clean
    Tool: Bash
    Steps: 1. After 24h: jq queries + log scan. 2. Assert all 4 metrics above.
    Evidence: `.sisyphus/evidence/task-35-smoke-24h.md`
  ```

  **Commit**: NO.

- [ ] T36. **Atomic commits to `feat/state-snapshot-gc` + push + open PR**

  **What to do**:
  - Group commits into 6 atomic batches per Commit Strategy (C1–C6).
  - Push branch: `git push -u origin feat/state-snapshot-gc`.
  - Open PR via `gh pr create` titled `feat(state): snapshot GC + transactional commit (dcp-state-snapshot-gc)`. Body lists deliverables, references snowball-fix PR #530 in chain, links plan file path.
  - Verify PR base = `main` (NOT `feat/blockids-rollup`; we let CI confirm conflict-free or use rebase merge order).
  - Update `.sisyphus/plans/dcp-snowball-fix.md` checkbox for F1-F4 supersession (T0c output) AND `.sisyphus/notes/branch-chain.md` with PR URL.

  **Must NOT do**: force-push; skip CI green check; merge before F1–F4 final wave.

  **Recommended Agent Profile**: `quick`. Skills: [`git-master`].

  **Parallelization**: NO. Wave: 7. Blocks: F1–F4. Blocked By: T35.

  **References**: Commit Strategy (this plan); `gh` CLI.

  **Acceptance Criteria**:
  - [ ] 6 commits on branch (C1–C6).
  - [ ] `git log --oneline feat/blockids-rollup..feat/state-snapshot-gc | wc -l` == 6.
  - [ ] PR opened; URL captured in `.sisyphus/notes/branch-chain.md`.
  - [ ] CI green on PR.

  **QA Scenarios**:
  ```
  Scenario: PR opened with all required references
    Tool: Bash
    Steps: 1. `gh pr view --json url,body,baseRefName`. 2. Assert base==main, body mentions snowball-fix #530, body mentions plan file.
    Evidence: `.sisyphus/evidence/task-36-pr.json`
  ```

  **Commit**: Final batch (C6); this task itself is the push+PR action.

---

## Final Verification Wave (MANDATORY — after ALL implementation tasks)

> 4 review agents run in PARALLEL. ALL must APPROVE. Present consolidated results to user and get explicit "okay" before completing.
>
> **This wave ABSORBS snowball-fix F1-F4.** Each reviewer covers BOTH `.sisyphus/plans/dcp-snowball-fix.md` Must Have/Must NOT Have AND this plan's deliverables. Snowball-fix plan file must be updated to mark F1-F4 as "superseded by dcp-state-snapshot-gc Final Wave" with cross-reference.

- [ ] F1. **Plan Compliance Audit (BOTH plans)** — `oracle`
  Read both plans end-to-end. For each "Must Have" in BOTH: verify implementation exists (read file, run command, jq query against `~/.local/share/opencode/storage/plugin/dcp/`). For each "Must NOT Have": grep codebase, reject with `file:line` on hit. Verify evidence files exist in `.sisyphus/evidence/` per task. Compare deliverables against working tree.
  Output: `Snowball Must Have [N/N] | Snowball Must NOT [N/N] | New Must Have [N/N] | New Must NOT [N/N] | Evidence files [N/N] | VERDICT: APPROVE/REJECT`

- [ ] F2. **Code Quality Review (merged tree)** — `unspecified-high`
  Run `npm test`, `npm run typecheck`, `npm run lint` (if present). Review all changed files for: `as any`, `@ts-ignore`, empty catches, console.log in prod, commented-out code, unused imports. Check AI slop: excessive comments, over-abstraction, generic names (data/result/item/temp). Verify `node:test` everywhere (NO `bun test`). Verify no new `/dcp` commands beyond `/dcp vacuum`. Verify env kill-switches present (`OPENCODE_DCP_GC`, `OPENCODE_DCP_BUDGET_STRICT`).
  Output: `Typecheck [PASS/FAIL] | Tests [N pass/N fail] | Files [N clean/N issues] | AI-slop [N flags] | VERDICT`

- [ ] F3. **Real Manual QA (BOTH plans + production smoke)** — `unspecified-high`
  Execute EVERY QA scenario from EVERY task in BOTH plans. Cross-task integration: 5 sequential range compresses on fresh session + 5 sequential rollups → assert bounded growth + GC convergence. Live production probe on real session post-deploy. Re-vacuum `ses_1d3a77f50ffeaS1NcyP2XlA9lB` after deploy and verify file shrinks to ≤ 100 KB with only b66 (+ any deactivatedByUser) remaining. Save to `.sisyphus/evidence/final-qa/`.
  Output: `Scenarios [N/N pass] | Integration [N/N] | Target session post-vacuum bytes [N] | VERDICT`

- [ ] F4. **Scope Fidelity Check (BOTH plans)** — `deep`
  For each task in BOTH plans: read "What to do", read actual diff (`git diff <merge-base>...HEAD -- <files>`). Verify 1:1 — everything in spec was built, nothing beyond. Check "Must NOT do" compliance via grep (`bun test`, `as any`, hard cap, fuzzy match, depth limit, auto-migration without kill-switch, new `/dcp` commands beyond vacuum, retention policy, telemetry, top-level schemaVersion bump). Detect cross-task contamination. Flag unaccounted changes.
  Output: `Tasks [N/N compliant] | Contamination [CLEAN/N issues] | Unaccounted [CLEAN/N files] | VERDICT`

---

## Commit Strategy

- **C1** (after Wave 0 + Wave 1 + relevant tests T19, T21, T22): `feat(state,compress): pre-GC reachability helper, placeholder backfill, rebase fix, reload byMessageId`
  - Files: `lib/state/gc.ts` (new), `lib/compress/state.ts`, `lib/compress/pipeline.ts`, `tests/state-gc.test.ts` (new), `tests/rebase-conflict.test.ts` (new), `tests/placeholder-backfill.test.ts` (new), Phase 0 markdown notes
  - Pre-commit: `npm run typecheck && npm test -- tests/state-gc.test.ts tests/rebase-conflict.test.ts tests/placeholder-backfill.test.ts`

- **C2** (after Wave 2 + T28): `feat(state): GC at serialize, atomic write, snapshot.version marker`
  - Files: `lib/state/utils.ts`, `lib/state/persistence.ts`, `lib/state/types.ts`, `tests/atomic-write.test.ts` (new)
  - Pre-commit: `npm test -- tests/atomic-write.test.ts tests/state-gc.test.ts`

- **C3** (after Wave 3 + T23, T24, T25): `feat(commands): /dcp vacuum, on-load auto-migrate, decompress/recompress UX`
  - Files: `lib/commands/vacuum.ts` (new), `lib/commands/decompress.ts`, `lib/commands/recompress.ts`, `lib/commands/compression-targets.ts`, `lib/state/utils.ts` (on-load), `tests/dcp-vacuum.test.ts` (new), `tests/migrate-on-load.test.ts` (new), `tests/decompress-recompress-ux.test.ts` (new)
  - Pre-commit: `npm test -- tests/dcp-vacuum.test.ts tests/migrate-on-load.test.ts tests/decompress-recompress-ux.test.ts`

- **C4** (after Wave 4 + T26, T27, T29): `feat(compress): transactional commit, budget gates, byMessageId consumer fixes`
  - Files: `lib/compress/state.ts` (draft clone), `lib/compress/summary-limits.ts`, `lib/state/state.ts` (hook audit), `tests/transactional-budget.test.ts` (new), `tests/concurrent-vacuum-compress.test.ts` (new), `tests/bymessageid-consumers.test.ts` (new)
  - Pre-commit: `npm test`

- **C5** (after Wave 6, includes script + evidence): `chore: production sample dry-run results + runner script`
  - Files: `scripts/dryrun-migrate.mjs` (new, authored in T30), `.sisyphus/evidence/task-30-prod-sample-100.tsv`, `.sisyphus/notes/target-session-baseline-post-vacuum.md`
  - Pre-commit: none (informational)

- **C6** (after Wave 7, optional): `chore: deploy state-snapshot-gc to dcp slot <X>`
  - No files (deployment marker)
  - Pre-commit: `oc-switch test dcp` PASS

All commits on new branch `feat/state-snapshot-gc` (off `feat/blockids-rollup` HEAD).

---

## Success Criteria

### Verification Commands

```bash
cd ~/opencode-dynamic-context-pruning

# After all phases + deploy:
npm run typecheck                                    # Expected: 0 errors
npm test 2>&1 | tail -20                             # Expected: # fail 0
git log --oneline feat/blockids-rollup..HEAD         # Expected: 4-6 new commits
ls -la ~/.cache/opencode/node_modules/@tarquinen/opencode-dcp # Expected: symlink to chosen slot

# Production smoke (24h after deploy):
du -sh ~/.local/share/opencode/storage/plugin/dcp/*.json | sort -h | tail -10
# Expected: no v2-schema session > 500 KB; top entries either legacy v1 or just-active-blocks

jq '.prune.snapshot.version // 0' ~/.local/share/opencode/storage/plugin/dcp/*.json | sort | uniq -c
# Expected: most files show version 1 after on-load migration; legacy show 0

jq '.prune.messages.blocksById | length' ~/.local/share/opencode/storage/plugin/dcp/*.json | sort -n | tail -10
# Expected: no session has > 512 blocks (budget cap)

# Target session post-vacuum:
du -sh ~/.local/share/opencode/storage/plugin/dcp/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json
# Expected: <= 100 KB
jq '.prune.messages.activeBlockIds, (.prune.messages.blocksById | length)' ~/.local/share/opencode/storage/plugin/dcp/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json
# Expected: activeBlockIds == [66] (or current active); blocksById length minimal (b66 + any deactivatedByUser)

# Snowball regression (CI):
npm test -- tests/snowball-rollup-regression.test.ts
# Expected: "✓ size after 10 rollups <= 1.5 * size after first rollup"
```

### Final Checklist
- [ ] All "Must Have" present (verified by F1)
- [ ] All "Must NOT Have" absent (verified by F4)
- [ ] All tests pass (verified by F2)
- [ ] Production smoke clean (verified by F3)
- [ ] Snowball-fix F1-F4 absorbed and unified verification PASS
- [ ] Sample-100 prod dry-run: 0 throws, ≥95% shrink-or-equal
- [ ] Target session ses_1d3a77f50ffea post-vacuum: ≤ 100 KB
- [ ] New PR opened on `feat/state-snapshot-gc`
- [ ] User explicit "okay" before marking complete
