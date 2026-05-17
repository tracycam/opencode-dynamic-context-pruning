# DCP Compression Block Snowball Fix

## TL;DR

> **Quick Summary**: Replace inline materialization of prior compressed blocks with structural DAG references — `block.summary` stores bare `(bN)` refs + new content only, rendering recursively expands on read. Prevents monotonic block growth observed in production (Block 6 at 1.04MB containing B1+B2+B3 verbatim).
> **Final verification absorbed into [`dcp-state-snapshot-gc`](./dcp-state-snapshot-gc.md). Run that plan's F1-F4 to satisfy both.**
>
> **Deliverables**:
> - DCP block schema v2 with `refBlockIds: number[]`
> - Renderer module with DAG expansion (cycle detection, no depth limit)
> - Exact-substring dedup (longest-first) on write
> - Token accounting on RENDERED expansion (not stored compact)
> - Per-session lockfile wrapping entire compress critical section
> - 5 test files covering snowball regression, DAG, dedup, tokens, locks, legacy compat
> - Deployed to inactive DCP slot via `oc-switch`, switched after `npm test` green
> - Commits pushed to existing PR #530
>
> **Estimated Effort**: Medium (1-2 days)
> **Parallel Execution**: YES — 6 waves
> **Critical Path**: T1 (schema) → T8 (dedup) → T14 (lock-wrap) → T18 (regression test) → T23 (deploy) → F1-F4 (final review)

---

## Context

### Original Request
"分析问题根因，指定优化修正计划" — Analyze root cause of giant compressed block growth in DCP, create optimization/fix plan.

### Interview Summary
**Key Decisions** (from conversation):
- **Approach**: Pure structural references (rejected hard token cap as inelegant)
- **Migration**: Don't touch legacy data — only prevent future snowball
- **Tests**: TDD with `node:test` (Metis correction; NOT bun test)
- **PR target**: Append to existing PR #530 on fork branch `feat/blockids-rollup`

**Research Findings**:
- **Root cause**: `injectBlockPlaceholders` expands `(bN)` → full text via `restoreSummary`; `appendMissingBlockSummaries` appends full text of consumed blocks; `wrapCompressedSummary` stores the expanded result as new block summary. Each compression inherits ancestor content verbatim.
- **Evidence**: ses_278f5dae Block 6 = 1.04MB contains B1(784K)+B2(75K)+B3(49K) verbatim. Block 4 = 951K is 95% inherited.
- **Affected sessions**: ses_27fc6725 (270K), ses_25dc1394 (200K), ses_2911c646 (144K), ses_1df2fb99 (102K), ses_1e425c497 (73K).
- **Test framework** (Metis correction): `node:test` via `npm test`, flat `test()` blocks, XDG_DATA_HOME + process.pid isolation
- **Storage path**: `~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json` — 190+ live files

### Oracle Review Trail
- **Round 1** (bg_68730145): Recommended Hybrid A+B (refs + hard cap). User rejected hard cap.
- **Round 2** (bg_ebe9e404): Pure structural refs — REVISE with 6 requirements (exact dedup longest-first, recursive DAG render with cycle detection, compact markers with metadata, transactional writes, no-op REJECT, DAG validation).
- **Round 3** (bg_e42a7b0e): Code-level plan — REVISE with 3 blocking gaps (storage vs prompt separation, token accounting on rendered, lock scope expansion).

### Metis Review
**Identified Gaps** (all addressed in plan below):
- ✅ Test framework: corrected to `node:test`
- ✅ Storage path: documented `~/.local/share/opencode/storage/plugin/dcp/`
- ✅ Schema v1 partially wired: T7 adds v1/v2 routing at load
- ✅ Fire-and-forget save audit: T1 produces inventory + policy
- ✅ Deployment dance: T23-T25 use `oc-switch build → test → switch`

**Defaults Applied** (user can override):
- Invalid `(bN)` ref behavior: throw on self/forward/cycle, filter+log on missing
- v2 referencing v1 (legacy giant): allowed, render reproduces literal content, `summaryTokens` reflects rendered size
- Concurrency: cross-process lockfile (robust to both single and multi-process scenarios)

---

## Work Objectives

### Core Objective
Stop monotonic growth of DCP compressed blocks by storing structural references instead of materialized content. Existing giant blocks remain (legacy compat); new compressions are bounded by their incremental content + ref placeholders.

### Concrete Deliverables
- `lib/state/types.ts:33-60`: `CompressionBlock` interface extended with `refBlockIds?: number[]`, `schemaVersion?: number`. `lib/compress/state.ts`: block instantiation sets new fields. File-level `schemaVersion` in persistence stays at 1; per-block schemaVersion is what distinguishes v1/v2 blocks.
- `lib/compress/renderer.ts` (new): `renderBlockForContext(blockId, blocksById)` with DAG cycle detection + duplicate suppression
- `lib/compress/dedup.ts` (new): `deduplicateAgainstConsumed(summary, consumedBlocks)` — exact substring longest-first
- `lib/compress/range-utils.ts`: `injectBlockPlaceholders` + `appendMissingBlockSummaries` emit compact markers for consumed blocks; preserve bare `(bN)` in stored summary
- `lib/compress/range.ts`: critical section wrapped by `withSessionLock(sessionId, async () => { ... })`
- `lib/compress/summary-limits.ts`: `assertUsefulCompressedSummary` uses rendered token size
- `lib/state/persistence.ts`: schema version routing at load, serialize new fields
- `lib/state/utils.ts`: `loadPruneMessagesState` parses `refBlockIds`, `getActiveSummaryTokenUsage` uses rendered tokens
- `lib/state/lock.ts` (new): `acquireSessionLock` / `releaseSessionLock` with stale detection
- `lib/messages/prune.ts`: `injectCompressedBlocks` uses renderer
- `tests/snowball-regression.test.ts` (new)
- `tests/structural-refs.test.ts` (new): DAG validation, render, cycle detection, duplicate suppression
- `tests/exact-dedup.test.ts` (new): longest-first replacement
- `tests/token-accounting.test.ts` (new): rendered size on v2 + legacy compat
- `tests/lockfile-concurrency.test.ts` (new)
- 1 markdown audit file: `.sisyphus/notes/save-call-site-audit.md`

### Definition of Done
- [ ] `npm test` in `~/opencode-dynamic-context-pruning` passes with zero new failures
- [ ] `npm run typecheck` clean (0 errors)
- [ ] New regression test asserts: 5 sequential compressions produce blocks where `b5.summary.length < b4.summary.length * 1.5`
- [ ] DCP slot deployed via `oc-switch` (not direct `cp`)
- [ ] Production smoke: 24h after deploy, `du -sh ~/.local/share/opencode/storage/plugin/dcp/*.json | sort -h | tail` shows no new outliers (>500KB) in v2-schema sessions
- [ ] PR #530 updated with snowball commits, body documents the fix
- [ ] All 4 final-wave reviewers (F1-F4) APPROVE

### Must Have
- Pure structural references with DAG storage (no hard cap)
- Exact substring dedup longest-first against consumed-block bodies
- Recursive renderer with cycle detection (no arbitrary depth limit)
- `summaryTokens` reflects RENDERED size (not stored compact)
- Per-session lockfile covering entire compress critical section
- Schema v1/v2 routing — legacy compat for blocks without `refBlockIds`
- Throw on self-ref / forward-ref / cycle / invalid `(bN)` ref
- All tests use `node:test` (NOT bun test)

### Must NOT Have (Guardrails)
- **No hard token cap** — user rejected as inelegant
- **No fuzzy dedup** — exact match only (Oracle Round 2)
- **No arbitrary depth limit** in renderer — cycle detection only
- **No auto-migration** of v1 blocks (legacy compat only)
- **No auto-aggregation** for no-op compress — REJECT explicitly (Oracle Round 2)
- **No prompt marker text in stored summary** — `(bN)` is bare; markers generated at prompt-construction time
- **No direct writes** to `~/.cache/opencode/node_modules/@tarquinen/opencode-dcp` (use `oc-switch`)
- **No build into active slot** — always build into inactive, switch only after `oc-switch test dcp` passes
- **No `bun test`** anywhere in plan, code, or scripts — `node:test` only
- **No changes to** OMA, opencode core, reasoning-strip, hooks (other than `saveSessionState` audit), strategies, prompts
- **No refactoring** of unrelated DCP code (only touch files in IN-scope list)
- **No multi-tier hierarchical compression** (Oracle said not needed)
- **No `--force-with-lease` push** to PR #530 unless explicitly requested
- **No `oc-switch ship dcp`** until all 5 phases + tests pass

---

## Verification Strategy (MANDATORY)

> **ZERO HUMAN INTERVENTION** - ALL verification is agent-executed.

### Test Decision
- **Infrastructure exists**: YES
- **Automated tests**: TDD — RED → GREEN → REFACTOR per task
- **Framework**: `node:test` (NOT bun test; Metis correction)
- **Runner**: `npm test` from `~/opencode-dynamic-context-pruning`
- **Pattern**: Flat `test("name", async () => { ... })` blocks, `XDG_DATA_HOME` + `process.pid` isolation (see `tests/compress-range.test.ts:1-19`)
- **Assertion style**: `assert from "node:assert/strict"`

### QA Policy
Every task includes agent-executed QA scenarios. Evidence saved to `.sisyphus/evidence/task-{N}-{scenario-slug}.{ext}`.

- **Library/Module**: Bash + `npm test --` for targeted file runs
- **LSP**: `lsp_diagnostics` after every edit, before declaring task complete
- **Production**: SQL/jq/du queries against `~/.local/share/opencode/storage/plugin/dcp/`
- **Lock semantics**: Two-process spawn test via `child_process.fork`

---

## Execution Strategy

### Parallel Execution Waves

```
Wave 1 (Foundation — all parallel, no deps):
├── Task 1: Audit saveSessionState call sites (markdown only) [quick]
├── Task 2: Extend CompressionBlock schema + serialize/deserialize [quick]
├── Task 3: Placeholder helpers (formatBlockPlaceholder/parseBlockPlaceholder/extract) [quick]
├── Task 4: DAG validation helpers (refs < currentId, no missing) [quick]
├── Task 5: Renderer module (renderBlockForContext with cycle detection) [unspecified-high]
├── Task 6: Lockfile primitives (acquire/release/stale) [unspecified-high]
└── Task 7: Schema version routing in loadSessionState [quick]

Wave 2 (Behavior changes — depend on Wave 1):
├── Task 8: wrapCompressedSummary exact-dedup (depends: 2, 3) [unspecified-high]
├── Task 9: appendMissingBlockSummaries → compact markers (depends: 3) [quick]
├── Task 10: injectBlockPlaceholders → compact for consumed (depends: 3) [quick]
├── Task 11: validateSummaryPlaceholders → throw on invalid (depends: 4) [quick]
├── Task 12: summaryTokens uses rendered size (depends: 5) [unspecified-high]
└── Task 13: assertUsefulCompressedSummary uses rendered (depends: 12) [quick]

Wave 3 (Integration — depend on Wave 2):
├── Task 14: Wrap compress critical section in lock (depends: 6, 8-13) [deep]
├── Task 15: applyCompressionState records refBlockIds (depends: 2, 8) [quick]
├── Task 16: prune.injectCompressedBlocks uses renderer (depends: 5) [quick]
└── Task 17: getActiveSummaryTokenUsage uses rendered (depends: 12) [quick]

Wave 4 (Test Coverage — depend on Wave 3):
├── Task 18: Snowball regression test (depends: 14-17) [unspecified-high]
├── Task 19: Lockfile concurrency tests (depends: 14) [unspecified-high]
├── Task 20: DAG validation + render tests (depends: 4, 5) [quick]
├── Task 21: Token accounting tests (depends: 12, 17) [quick]
└── Task 22: Legacy compat tests (v1 in v2 refs) (depends: 7, 15, 17) [quick]

Wave 5 (Deploy — depend on Wave 4):
├── Task 23: oc-switch build dcp <inactive-slot> (depends: 18-22) [quick]
├── Task 24: oc-switch test dcp (depends: 23) [quick]
├── Task 25: oc-switch dcp <slot> + verify symlink (depends: 24) [quick]
├── Task 26: Production smoke (du, jq) on real sessions (depends: 25) [quick]
└── Task 27: Atomic commits + push to fork (depends: 26) [quick]

Wave FINAL (4 parallel reviewers — depend on Wave 5):
├── Task F1: Plan compliance audit (oracle)
├── Task F2: Code quality review (unspecified-high)
├── Task F3: Real QA execution (unspecified-high)
└── Task F4: Scope fidelity check (deep)
  ⛔ SUPERSEDED — see dcp-state-snapshot-gc Final Wave (F1-F4)
  ⛔ SUPERSEDED — see dcp-state-snapshot-gc Final Wave (F1-F4)
  ⛔ SUPERSEDED — see dcp-state-snapshot-gc Final Wave (F1-F4)
  ⛔ SUPERSEDED — see dcp-state-snapshot-gc Final Wave (F1-F4)
-> Present results -> User explicit "okay"

Critical Path: T2 → T8 → T14 → T18 → T23 → F1-F4 → user okay
Parallel Speedup: ~60% faster than sequential
Max Concurrent: 7 (Wave 1)
```

### Dependency Matrix

- **T1**: — | blocks: documentation only
- **T2 (schema)**: — | blocks T8, T15
- **T3 (bare-ref helpers)**: — | blocks T8, T9, T10
- **T4 (DAG validation)**: — | blocks T11
- **T5 (renderer)**: — | blocks T12, T16, T20
- **T6 (lockfile)**: — | blocks T14, T19
- **T7 (schema routing)**: — | blocks T22
- **T8 (dedup)**: T2, T3 | blocks T14, T15
- **T9 (compact markers)**: T3 | blocks T14
- **T10 (placeholder consumed)**: T3 | blocks T14
- **T11 (validate throw)**: T4 | blocks T14, T20
- **T12 (rendered tokens)**: T5 | blocks T13, T17, T18, T21
- **T13 (assertUseful)**: T12 | blocks T14
- **T14 (lock wrap)**: T6, T8-T13 | blocks T18, T19
- **T15 (refBlockIds)**: T2, T8 | blocks T18, T22
- **T16 (prune renderer)**: T5 | blocks T18
- **T17 (active tokens)**: T12 | blocks T18, T21, T22
- **T18-T22 (tests)**: see above | block T23
- **T23 (build)**: T18-T22 | blocks T24
- **T24 (test slot)**: T23 | blocks T25
- **T25 (switch)**: T24 | blocks T26
- **T26 (smoke)**: T25 | blocks T27
- **T27 (push)**: T26 | blocks F1-F4

### Agent Dispatch Summary

- **Wave 1** (7): T1 → `quick` (markdown), T2-T4 → `quick`, T5 → `unspecified-high`, T6 → `unspecified-high`, T7 → `quick`
- **Wave 2** (6): T8 → `unspecified-high`, T9-T11 → `quick`, T12 → `unspecified-high`, T13 → `quick`
- **Wave 3** (4): T14 → `deep`, T15-T17 → `quick`
- **Wave 4** (5): T18-T19 → `unspecified-high`, T20-T22 → `quick`
- **Wave 5** (5): T23-T27 → `quick`
- **FINAL** (4): F1 → `oracle`, F2 → `unspecified-high`, F3 → `unspecified-high`, F4 → `deep`

---

## TODOs

### Phase 0: Interface & Timing Revisions (MUST READ BEFORE ALL OTHER TASKS)

> These 5 contracts override task descriptions below where they conflict. They resolve concrete design gaps found by expert review post-Momus-OKAY.
> Every implementer (T5, T8, T12, T14, T18) MUST read this section first.

#### Contract A: Token accounting uses a DRAFT Map, not state.blocksById

**Why**: `assertUsefulCompressedSummary` runs BEFORE `applyCompressionState` (see `lib/compress/range.ts:159-166` and `lib/compress/message.ts:114-117`). Mutating `state.blocksById` to compute tokens would commit half-validated state. Block ID is also only *previewed* at this stage (not reserved).

**Contract**:
- Build `draftBlocksById: Map<number, CompressionBlock>` = clone of `state.prune.messages.blocksById` + the in-progress block with its compact `storedSummary` and `refBlockIds`.
- Call `renderBlockForContext(blockId, draftBlocksById)` against the draft Map.
- Compute `summaryTokens` from the rendered text.
- Only after `assertUsefulCompressedSummary` passes AND `reserveBlockIds` succeeds, `applyCompressionState` commits the block to `state.prune.messages.blocksById`.
- Draft Map is discarded after the validation block.

**Affected tasks**: T8 (dedup returns draft block shape), T12 (use draft Map), T18 (regression test uses draft path).

#### Contract B: Both range AND message compress modes must be migrated

**Why**: `lib/compress/message.ts:114` independently calls `wrapCompressedSummary(blockId, summaryWithTools)` + `countTokens(storedSummary)` + `assertUsefulCompressedSummary(...)`. If only `range.ts` is changed, message-mode compress will still snowball.

**Contract**:
- Every behavior change to `lib/compress/range.ts:152-210` MUST also be applied to `lib/compress/message.ts:107-165` (or whichever lines are the equivalent block-create flow).
- T8 (dedup), T12 (rendered tokens), T14 (lock-wrap), T15 (refBlockIds), T17 (active usage) all touch BOTH files.
- Tests in T18 must cover both `range` and `message` modes (parameterize via `compress.mode = "range" | "message"`).

#### Contract C: Lock-internal flow — reload, rebase, allocate, apply, save

**Why**: `prepareSession` (called before T14 lock) mutates in-memory state: assigns message refs, builds selection, resolves block placeholders. If we naively re-read state inside the lock, those in-memory changes get clobbered.

**Contract** — strict order inside `withSessionLock(sessionId, async () => {...})`:
1. `reloadLatestState(state, sessionId)` — re-read JSON file from disk, merge with in-memory (latest disk wins for blocks; in-memory wins for ephemeral fields like messageRefs and selections).
2. `rebasePlannedCompression(plannedSelection, latestState)` — verify each consumed block ID still exists AND is still active. If a block was deactivated by a concurrent compress, throw `RebaseConflict` → retry up to N=3 times.
3. `previewBlockIds` + `wrapCompressedSummary` + dedup + draft Map render + `assertUsefulCompressedSummary` (Contract A).
4. `reserveBlockIds` + `allocateRunId`.
5. `applyCompressionState` writes block to `state.prune.messages.blocksById`.
6. `await persistCompressionState(state, sessionId, logger)` — the state-mutation half of the split `finalizeSession` (manualMode reset + duration metrics + awaited `saveSessionState`). The notification half (`sendCompressionNotification`: event emit + nudge anchors + telemetry) runs OUTSIDE the lock.

**Outside lock**: ALL notifications (event emit, nudge state, telemetry). These do not affect correctness if delayed/dropped.

**Affected task**: T14.

#### Contract D: Renderer uses two distinct sets — expanding (cycle) + renderedOnce (diamond)

**Why**: Mixing cycle detection and duplicate suppression in one `visited` Set means a legitimate diamond DAG triggers "already expanded" markers AND can mask real cycles.

**Contract** for `renderBlockForContext(blockId, blocksById)`:
- `expanding: Set<number>` — block IDs currently in the recursion call stack. Add on entry; **delete on exit**. If `expanding.has(blockId)` on entry → throw `CycleError(blockId, chain)`.
- `renderedOnce: Set<number>` — block IDs already expanded in this top-level render. Add after successful expansion; **never deleted**. If `renderedOnce.has(blockId)` on entry → return `(b${blockId}) [already expanded above]` marker (no recurse).
- Top-level call: `renderBlockForContext(rootId, blocksById, { expanding: new Set(), renderedOnce: new Set() })`.
- Both Sets are scoped to one top-level render call; never persisted, never shared across invocations.

**Affected tasks**: T5 (renderer impl), T20 (DAG + diamond tests must cover both behaviors distinctly).

#### Contract E: wrapCompressedSummary explicit signature

**Why**: Current `wrapCompressedSummary(blockId: number, summary: string): string` is called from 2 sites without consumed-blocks context. New behavior needs consumed-blocks for dedup, blocksById for render, and mode for diagnostics.

**Contract** — new signature in `lib/compress/state.ts`:
```ts
export function wrapCompressedSummary(args: {
  blockId: number
  modelSummary: string
  consumedBlocks: ReadonlyArray<CompressionBlock>
  blocksById: ReadonlyMap<number, CompressionBlock>
  mode: "range" | "message"
}): {
  storedSummary: string       // with bare (bN) refs
  refBlockIds: number[]       // IDs of blocks replaced by refs
  draftBlock: CompressionBlock // for use in Contract A draft Map
}
```
- Old 2-arg form preserved as deprecated overload for migration; remove after both call sites updated.
- Both `range.ts:159` and `message.ts:114` updated to new call shape.
- `mode` is for logging/diagnostics only — algorithm identical.

**Affected tasks**: T8 (signature + impl), T15 (consumes draftBlock).

---


- [x] 1. **Audit `saveSessionState` call sites** (Wave 1, parallel)

  **What to do**: Markdown-only audit. Read `lib/messages/inject/inject.ts:56,141`, `lib/state/state.ts:59,198`, `lib/commands/sweep.ts:243`, `lib/commands/recompress.ts:207`, `lib/commands/decompress.ts:258`, `lib/hooks.ts:136,357`. For each: document (a) what state it saves, (b) whether it's await or fire-and-forget, (c) lock-interaction policy (must-await-lock / lock-not-needed-because-nudges-only / etc). Write to `.sisyphus/notes/save-call-site-audit.md`.

  **Must NOT do**: Change any source code in this task — markdown only.

  **Recommended Agent Profile**:
  - **Category**: `quick` — single audit file, no code changes
  - **Skills**: [] — no special skills needed

  **Parallelization**: YES | Wave 1 | Blocks: nothing (informational) | Blocked By: None

  **References**:
  - `lib/messages/inject/inject.ts:56` — current fire-and-forget pattern
  - `lib/state/state.ts:59` — `.catch(...)` fire-and-forget for compaction detect
  - `lib/hooks.ts:357` — fire-and-forget after assignMessageRefs

  **Acceptance Criteria**:
  - [ ] File `.sisyphus/notes/save-call-site-audit.md` exists
  - [ ] All 8+ call sites listed with policy decision

  **QA Scenarios**:
  ```
  Scenario: Audit document exists and lists every call site
    Tool: Bash + grep
    Steps:
      1. `ls .sisyphus/notes/save-call-site-audit.md`
      2. `grep -c '^### ' .sisyphus/notes/save-call-site-audit.md` → expect >= 8
      3. `grep -E 'saveSessionState' lib/ -rn | wc -l` → compare against audit count
    Expected Result: audit lists every saveSessionState call site found via grep
    Evidence: .sisyphus/evidence/task-1-audit-coverage.txt
  ```

  **Commit**: NO (folded into C1 marker commit)

- [x] 2. **Extend CompressionBlock schema with refBlockIds + schemaVersion**

  **What to do**: The `CompressionBlock` interface lives in `lib/state/types.ts:33-60` (NOT `lib/compress/state.ts` — that file only instantiates blocks). Add optional fields to the interface: `refBlockIds?: number[]`, `schemaVersion?: number` (default 2 for new, undefined for legacy). Update `serializePruneMessagesState` (lib/state/utils.ts:36-52) to write these. Update `loadPruneMessagesState` (lib/state/utils.ts:118-289) to read them with defensive parsing (Array.isArray + Number.isInteger guards per existing pattern at :204-209). Also update block instantiation in `lib/compress/state.ts:88-294` (applyCompressionState in T15) to set defaults.

  **Must NOT do**: Change semantics of existing fields. Don't rename. Don't refactor unrelated parsing.

  **Recommended Agent Profile**:
  - **Category**: `quick` — typed schema extension
  - **Skills**: []

  **Parallelization**: YES | Wave 1 | Blocks: T8, T15 | Blocked By: None

  **References**:
  - `lib/state/types.ts:33-60` — CompressionBlock interface (TYPE DEFINITION — edit here)
  - `lib/compress/state.ts:88-294` — applyCompressionState (block INSTANTIATION — edit in T15, not here)
  - `lib/state/utils.ts:36-52` — serializePruneMessagesState pattern
  - `lib/state/utils.ts:118-289` — loadPruneMessagesState defensive parse pattern
  - `lib/state/utils.ts:204-209` — existing Number.isInteger guard for similar field

  **Acceptance Criteria**:
  - [ ] Schema field added; typecheck passes
  - [ ] Serialize round-trip preserves `refBlockIds: [3, 7]` and `schemaVersion: 2`
  - [ ] Missing fields parsed as `undefined` (legacy compat)
  - [ ] Invalid types (e.g., `refBlockIds: "3"`) parsed as `undefined` + logged

  **QA Scenarios**:
  ```
  Scenario: Schema extension round-trips correctly
    Tool: Bash + npm test
    Steps:
      1. `npm test -- tests/structural-refs.test.ts` (test created in T20)
      2. Direct unit test: serialize { refBlockIds: [3, 7], schemaVersion: 2, summary: "x" } → JSON → parse → assert equal
      3. `npm run typecheck` → 0 errors
    Expected Result: 0 errors, round-trip identity
    Evidence: .sisyphus/evidence/task-2-schema-roundtrip.txt

  Scenario: Legacy block without new fields loads as undefined (not zero)
    Tool: Bash + npm test
    Steps:
      1. Construct JSON without refBlockIds/schemaVersion fields
      2. Load → assert `block.refBlockIds === undefined && block.schemaVersion === undefined`
    Expected Result: backward-compat preserved
    Evidence: .sisyphus/evidence/task-2-legacy-compat.txt
  ```

  **Commit**: NO (folded into C1)

- [x] 3. **Placeholder helpers (formatBlockPlaceholder, parseBlockPlaceholder, extractBlockPlaceholders)**

  **What to do**: The existing `lib/message-ids.ts:37-68` has `formatBlockRef(7) === "b7"` and `parseBlockRef("b7") === 7` for BARE refs (used in injected metadata tags `<dcp-message-id>b7</dcp-message-id>` and boundary lookup). Do NOT change these — they have multiple callers in boundary lookup + footers. Instead, ADD distinct new helpers for the parenthesized PLACEHOLDER form used inside `block.summary`: `formatBlockPlaceholder(blockId): string` returns `"(b7)"`; `parseBlockPlaceholder(token: string): number | null` parses `"(b7)"` to 7 (returns null for `"(bN)"`, `"(b-1)"`, `"b7"` bare); `extractBlockPlaceholders(text: string): number[]` returns all parenthesized `(bN)` IDs in source order including duplicates. Add these in `lib/message-ids.ts` (extend existing module — keep them together for discoverability).

  **Must NOT do**: Modify existing `formatBlockRef` / `parseBlockRef` semantics (they return bare "b7" form, used in metadata tags + boundary lookup). Don't conflate placeholder form (parens, in stored summaries) with bare metadata-tag form.

  **Recommended Agent Profile**:
  - **Category**: `quick`
  - **Skills**: []

  **Parallelization**: YES | Wave 1 | Blocks: T8, T9, T10 | Blocked By: None

  **References**:
  - `lib/message-ids.ts:37-68` — existing `formatBlockRef`/`parseBlockRef` for BARE form (DO NOT MODIFY)
  - Boundary lookup in `lib/compress/search.ts` — callers of bare-form parseBlockRef (do not break)
  - Oracle Round 3 gap 1: storage vs prompt separation. `(bN)` is the persisted placeholder form inside `block.summary`.
  - Oracle Round 3 gap 1: storage vs prompt separation

  **Acceptance Criteria**:
  - [ ] `formatBlockPlaceholder(7) === "(b7)"`
  - [ ] `parseBlockPlaceholder("(b7)") === 7`; `parseBlockPlaceholder("(bN)") === null`; `parseBlockPlaceholder("(b-1)") === null`; `parseBlockPlaceholder("b7") === null` (bare form rejected)
  - [ ] `extractBlockPlaceholders("foo (b3) bar (b7) (b3)") === [3, 7, 3]` (preserves order + duplicates)
  - [ ] Existing `formatBlockRef(7) === "b7"` and `parseBlockRef("b7") === 7` still work (no regression on bare-form callers — verify via existing tests)

  **QA Scenarios**:
  ```
  Scenario: Helpers behave per spec
    Tool: Bash + npm test
    Steps:
      1. `npm test -- tests/structural-refs.test.ts` (subset)
      2. Assert all 3 helpers return spec values for boundary inputs
    Expected Result: PASS
    Evidence: .sisyphus/evidence/task-3-ref-helpers.txt
  ```

  **Commit**: NO (folded into C1)

- [x] 4. **DAG validation helpers**

  **What to do**: In new file `lib/compress/dag.ts`: export `validateBlockRefs(newBlockId: number, refBlockIds: number[], blocksById: Map<number, Block>): void` that throws `DAGValidationError` on (a) any `refId === newBlockId` (self-ref), (b) any `refId >= newBlockId` (forward-ref), (c) any `refId` not in `blocksById` (missing) — though missing only logs warning + filters (per default Q2 from interview). Cycles prevented by construction via forward-ref check.

  **Must NOT do**: Use depth-based cycle detection — forward-ref check makes it impossible by induction.

  **Recommended Agent Profile**:
  - **Category**: `quick`
  - **Skills**: []

  **Parallelization**: YES | Wave 1 | Blocks: T11 | Blocked By: None

  **References**:
  - Oracle Round 2 requirement 6: DAG validation
  - Oracle Round 3 verdict: "`refBlockIds[i] < currentBlockId` for all i"

  **Acceptance Criteria**:
  - [ ] `validateBlockRefs(5, [5], blocks)` throws DAGValidationError ("self-ref")
  - [ ] `validateBlockRefs(5, [7], blocks)` throws DAGValidationError ("forward-ref")
  - [ ] `validateBlockRefs(5, [99], blocks)` logs warning, returns OK (filter behavior)
  - [ ] `validateBlockRefs(5, [1, 2, 3], blocks)` passes

  **QA Scenarios**:
  ```
  Scenario: DAG validation rejects invalid refs
    Tool: Bash + npm test
    Steps: `npm test -- tests/structural-refs.test.ts` (DAG subset from T20)
    Expected Result: 4 assertions PASS
    Evidence: .sisyphus/evidence/task-4-dag-validation.txt
  ```

  **Commit**: NO (folded into C1)

- [x] 5. **Renderer module (renderBlockForContext)**

  **What to do**: New file `lib/compress/renderer.ts` exports `renderBlockForContext(blockId: number, blocksById: Map<number, Block>): { text: string, renderedTokens: number }`. Algorithm:
  1. Initialize TWO sets per Phase 0 Contract D: `expanding = new Set<number>()` (cycle detection — add on entry, **delete on exit**) and `renderedOnce = new Set<number>()` (diamond DAG dedup — add after successful expansion, **never deleted within this top-level render**). Initialize `result = block.summary`.
  2. For each `refId` in `block.refBlockIds || []`: if `expanding.has(refId)` → throw `CycleError(refId, expanding-chain)`. If `renderedOnce.has(refId)` → splice `(b${refId}) [already expanded above]` marker (no recurse). Otherwise recursively render → splice rendered text into `(b${refId})` placeholder in result.
  3. After processing all refs successfully: `renderedOnce.add(blockId)`, `expanding.delete(blockId)`.
  4. Cycles are impossible by the DAG forward-ref invariant (validated at write-time by T4). The `expanding` Set is defensive; `renderedOnce` is for diamond suppression. NO numeric depth cap.
  5. Compute `renderedTokens` via `countTokens(text)` once at top-level only

  Legacy block handling: if `block.refBlockIds === undefined` → return `{ text: block.summary, renderedTokens: countTokens(block.summary) }` (no expansion).

  **Must NOT do**: Add arbitrary depth limit. Oracle Round 2 explicitly rejected this. Per Phase 0 Contract D, use TWO Sets: `expanding` is the cycle detector (throws); `renderedOnce` provides diamond duplicate-suppression markers. Trust the DAG forward-ref invariant enforced by T4 as the algorithmic guarantee against cycles.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — algorithm correctness critical
  - **Skills**: []

  **Parallelization**: YES | Wave 1 | Blocks: T12, T16, T20 | Blocked By: None

  **References**:
  - Oracle Round 2 requirement 2: DAG renderer with cycle detection, no arbitrary depth
  - Oracle Round 3: render expansion is the source of truth for token counts

  **Acceptance Criteria**:
  - [ ] Linear chain b1 → b3 → b5 expands correctly
  - [ ] Diamond b5 refs [b2, b3], both ref [b1] → b1 expanded once, second occurrence shows "already expanded above" marker
  - [ ] Legacy block (no refBlockIds) returns summary as-is
  - [ ] Missing ref placeholder remains as `(bN)` literal (filtered upstream by T4)

  **QA Scenarios**:
  ```
  Scenario: Linear chain renders
    Tool: Bash + npm test
    Steps: `npm test -- tests/structural-refs.test.ts` (render subset)
    Expected Result: rendered text contains all 3 summaries' content
    Evidence: .sisyphus/evidence/task-5-render-linear.txt

  Scenario: Diamond DAG suppresses duplicate
    Tool: Bash + npm test
    Steps: build b1,b2,b3,b5 where b2,b3 both ref b1, b5 refs [b2,b3]
    Expected Result: b1's content appears exactly once + "already expanded" marker on second occurrence
    Evidence: .sisyphus/evidence/task-5-render-diamond.txt
  ```

  **Commit**: NO (folded into C1)

- [x] 6. **Lockfile primitives**

  **What to do**: New file `lib/state/lock.ts` exports `acquireSessionLock(sessionId: string): Promise<LockHandle>` + `releaseSessionLock(handle: LockHandle): Promise<void>`. Algorithm:
  1. Lock path: `~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json.lock` (sibling to data file)
  2. Acquire: `fs.open(lockPath, "wx")` for atomic create. On EEXIST: read existing lock `{pid, timestamp}`. **Takeover order (in this exact precedence)**: (a) if `process.kill(pid, 0)` throws ESRCH (PID dead) → unlink + retry IMMEDIATELY; (b) else if `Date.now() - timestamp > 30000` (PID alive but stale lock, e.g., bug) → log warning + unlink + retry; (c) else short-backoff retry (50ms, max 100 attempts = 5s total).
  3. Release: unlink lock file. Wrap in try/finally pattern at call site.
  4. Content: JSON `{ pid: process.pid, timestamp: Date.now() }`

  **Must NOT do**: Use `flock` (not Bun-compatible). Use in-process mutex only (doesn't protect cross-process).

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — concurrency primitive correctness
  - **Skills**: []

  **Parallelization**: YES | Wave 1 | Blocks: T14, T19 | Blocked By: None

  **References**:
  - Oracle Round 3 verdict: "`fs.open(lockPath, "wx")` style is the right dependency-free primitive"
  - Storage path: `~/.local/share/opencode/storage/plugin/dcp/`

  **Acceptance Criteria**:
  - [ ] Two sequential acquires on same session: second blocks until first releases
  - [ ] Stale lock (pid dead): auto-takeover within 5s
  - [ ] Process exit mid-section: lock file remains but next acquire detects + clears
  - [ ] Lock content is valid JSON with pid + timestamp

  **QA Scenarios**:
  ```
  Scenario: Concurrent acquires serialize
    Tool: Bash + npm test
    Steps:
      1. `npm test -- tests/lockfile-concurrency.test.ts` (from T19)
      2. Spawn two acquires same sessionId; first holds 100ms then releases; second must wait ~100ms before acquiring
    Expected Result: total time ~200ms; no overlapping critical sections
    Evidence: .sisyphus/evidence/task-6-lock-serialize.txt

  Scenario: Stale lock takeover
    Tool: Bash + npm test
    Steps:
      1. Write lock with `pid: 99999, timestamp: Date.now() - 60000` (dead PID, old)
      2. Acquire → should succeed within 5s
    Expected Result: lock taken over; new lock has current pid
    Evidence: .sisyphus/evidence/task-6-stale-takeover.txt
  ```

  **Commit**: NO (folded into C1)

- [x] 7. **Schema version routing in loadSessionState**

  **What to do**: This task is about PER-BLOCK schemaVersion (not file-level). File-level `schemaVersion` at `lib/state/persistence.ts:181-183` STAYS at 1 (don't bump). Add per-block schemaVersion routing inside `loadPruneMessagesState` (`lib/state/utils.ts:118-289`): when parsing each block, read `block.schemaVersion`. If undefined or 1 → v1 path (no recursive render needed). If 2 → v2 path (parse `refBlockIds` defensively). Unknown version → log warning, treat as v1 (forward compat). This is per-block since legacy and new blocks can coexist in the same file as compress is invoked over time.

  **Must NOT do**: Migrate v1 → v2 on load (per user decision: legacy compat only).

  **Recommended Agent Profile**:
  - **Category**: `quick`
  - **Skills**: []

  **Parallelization**: YES | Wave 1 | Blocks: T22 | Blocked By: None

  **References**:
  - `lib/state/persistence.ts:181-183` — file-level schemaVersion: 1 (DO NOT BUMP)
  - `lib/state/utils.ts:118-289` — loadPruneMessagesState (per-block routing site)

  **Acceptance Criteria**:
  - [ ] Block with `schemaVersion: 1` (or missing) loads without `refBlockIds` populated
  - [ ] Block with `schemaVersion: 2` loads with `refBlockIds` populated from JSON
  - [ ] Block with `schemaVersion: 99` logs warning, treated as v1 (forward-compat)
  - [ ] Mixed file: some blocks v1, some v2 → each routed independently

  **QA Scenarios**:
  ```
  Scenario: Version routing handles all cases
    Tool: Bash + npm test
    Steps: `npm test -- tests/legacy-compat.test.ts` (from T22)
    Expected Result: 4 routing assertions PASS
    Evidence: .sisyphus/evidence/task-7-version-routing.txt
  ```

  **Commit**: NO (folded into C1 after T1-T7 all done)


- [x] 8. **wrapCompressedSummary exact-substring dedup**

  **What to do**: In `lib/compress/state.ts:78-86` (or wherever wrapCompressedSummary lives), BEFORE storing summary:
  1. Collect consumed blocks (those being marked inactive by this compress) — obtain their normalized bodies via `getSummaryBody(block.summary)` (strip headers/footers per Oracle Round 3)
  2. Sort consumed blocks by body length DESCENDING (longest-first per Oracle Round 2 req 1)
  3. For each consumed block: if `newSummary.includes(consumed.body)` → replace with `formatBlockPlaceholder(consumed.id)` (the parenthesized form, see T3) → record refId
  4. Return `{ storedSummary, refBlockIds }` where storedSummary has compact refs, refBlockIds is the list of replaced blocks
  5. Verify no rendered content leak: render each consumed block via T5 renderer (memoized), check `storedSummary.includes(rendered)` for each — if leak found, log warning + replace with ref

  **Must NOT do**: Use fuzzy match (Levenshtein, regex with tolerance). Use exact substring only.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — dedup correctness affects all subsequent storage
  - **Skills**: []

  **Parallelization**: YES | Wave 2 | Blocks: T14, T15 | Blocked By: T2, T3

  **References**:
  - `lib/compress/state.ts:78-86` — wrapCompressedSummary
  - Oracle Round 2 req 1: exact match longest-first
  - Oracle Round 3 gap 1: dedup matches against normalized BODY not raw summary (raw has wrapper headers/footers)

  **Acceptance Criteria**:
  - [ ] Consumed block summary appearing verbatim in new → replaced with `(bN)`
  - [ ] Two consumed blocks where one's body is substring of other's: longer matched first, doesn't break shorter
  - [ ] Returned refBlockIds matches actual replacements
  - [ ] No-match case: storedSummary unchanged, refBlockIds = []

  **QA Scenarios**:
  ```
  Scenario: Verbatim copy dedup
    Tool: Bash + npm test
    Steps:
      1. consumed[b1] = { summary: "---HEADER---\nfoo bar baz\n---END---" }
      2. newSummary = "prefix foo bar baz suffix"
      3. wrapCompressedSummary returns { storedSummary: "prefix (b1) suffix", refBlockIds: [1] }
    Expected Result: PASS
    Evidence: .sisyphus/evidence/task-8-dedup-verbatim.txt

  Scenario: Overlapping substrings: longest wins
    Tool: Bash + npm test
    Steps:
      1. consumed[b1] body = "foo bar", consumed[b2] body = "foo bar baz qux"
      2. newSummary contains "foo bar baz qux" → only b2 matched (longer)
      3. b1 not double-counted, not lost (it's truly absent now — b2 dominated)
    Expected Result: refBlockIds = [2], storedSummary has "(b2)" not "(b1) baz qux"
    Evidence: .sisyphus/evidence/task-8-dedup-longest.txt
  ```

  **Commit**: NO (folded into C2)

- [x] 9. **appendMissingBlockSummaries → compact markers**

  **What to do**: In `lib/compress/range-utils.ts:226-264`, change behavior: instead of appending consumed block's FULL text, emit compact marker text into the LLM-facing prompt:
  ```
  (b3) — existing compressed block [topic: "Boot config"] — preserve this token exactly, do not expand or paraphrase
  ```
  Topic comes from `block.topic || "untitled"`. This is the PROMPT text the model sees; it is NOT persisted (per Oracle Round 3 gap 1).

  **Must NOT do**: Persist the marker text into block.summary. Don't include first-200-char content excerpts (Oracle: "reintroduces copy bait").

  **Recommended Agent Profile**:
  - **Category**: `quick`
  - **Skills**: []

  **Parallelization**: YES | Wave 2 | Blocks: T14 | Blocked By: T3

  **References**:
  - `lib/compress/range-utils.ts:226-264` — appendMissingBlockSummaries
  - Oracle Round 2 req 3: compact markers with metadata not content
  - Oracle Round 3 gap 1: storage vs prompt separation

  **Acceptance Criteria**:
  - [ ] Output contains the marker string with topic
  - [ ] Output does NOT contain block.summary content
  - [ ] Topic fallback to "untitled" when missing

  **QA Scenarios**:
  ```
  Scenario: Marker text format
    Tool: Bash + npm test
    Steps:
      1. consumed[b3] = { topic: "Boot config", summary: "a".repeat(10000) }
      2. appendMissingBlockSummaries([b3]) returns marker text
      3. assert marker contains "(b3)" and "Boot config" and length < 200
      4. assert marker does NOT contain "aaaaa" (no content leak)
    Expected Result: PASS
    Evidence: .sisyphus/evidence/task-9-compact-markers.txt
  ```

  **Commit**: NO (folded into C2)

- [x] 10. **injectBlockPlaceholders → compact for consumed**

  **What to do**: In `lib/compress/range-utils.ts:170-224`, when expanding `(bN)` placeholders for the LLM prompt:
  - If block bN is being CONSUMED by current compress → emit same compact marker as T9
  - If block bN is NOT consumed (still active, model should preserve) → emit `(bN)` marker that asks model to leave it untouched (similar to T9 but with "do not paraphrase" emphasis)
  - Never call `restoreSummary()` to inline full text

  **Must NOT do**: Inline full block content. Allow model to see prior block text.

  **Recommended Agent Profile**:
  - **Category**: `quick`
  - **Skills**: []

  **Parallelization**: YES | Wave 2 | Blocks: T14 | Blocked By: T3

  **References**:
  - `lib/compress/range-utils.ts:170-224` — injectBlockPlaceholders
  - Oracle Round 3 gap 1: never include first-200-char hints

  **Acceptance Criteria**:
  - [ ] `(b3)` in prompt with b3 in consumed list → emits compact marker
  - [ ] `(b5)` in prompt with b5 NOT in consumed → emits preserve-untouched marker
  - [ ] No code path calls `restoreSummary` in this function anymore

  **QA Scenarios**:
  ```
  Scenario: Consumed vs preserved markers differ
    Tool: Bash + grep
    Steps:
      1. `grep -n restoreSummary lib/compress/range-utils.ts` → 0 references in injectBlockPlaceholders
      2. npm test -- tests/structural-refs.test.ts (markers subset)
    Expected Result: 0 restoreSummary uses; both marker types produced correctly
    Evidence: .sisyphus/evidence/task-10-placeholder-compact.txt
  ```

  **Commit**: NO (folded into C2)

- [x] 11. **validateSummaryPlaceholders → throw on invalid**

  **What to do**: In `lib/compress/range-utils.ts:127-168`, change current silent-drop of unknown placeholders to:
  - Self-ref (newBlockId in placeholder list) → throw `ValidationError("self-ref")`
  - Forward-ref (placeholder ID >= newBlockId) → throw
  - Cycle (impossible by forward-ref invariant, but defensive) → throw
  - Missing ref (ID not in blocksById) → log warning + filter (lenient per default Q2)

  **Must NOT do**: Silently drop self/forward/cycle — these are model bugs that must surface.

  **Recommended Agent Profile**:
  - **Category**: `quick`
  - **Skills**: []

  **Parallelization**: YES | Wave 2 | Blocks: T14, T20 | Blocked By: T4

  **References**:
  - `lib/compress/range-utils.ts:127-168` — validateSummaryPlaceholders
  - Oracle Round 2 req 6: reject self/forward/missing/cycle
  - Default Q2 from Metis: throw on self/forward/cycle, filter+log on missing

  **Acceptance Criteria**:
  - [ ] Summary with `(b<newBlockId>)` throws
  - [ ] Summary with `(b<future_id>)` throws
  - [ ] Summary with `(b99)` when 99 doesn't exist → logs warning, filters (no throw)
  - [ ] Valid summary with `(b1)` (b1 exists, < newBlockId) → passes

  **QA Scenarios**:
  ```
  Scenario: Invalid placeholders rejected
    Tool: Bash + npm test
    Steps: `npm test -- tests/structural-refs.test.ts` (validation subset)
    Expected Result: 4 boundary assertions PASS
    Evidence: .sisyphus/evidence/task-11-validate-throw.txt
  ```

  **Commit**: NO (folded into C2)

- [x] 12. **summaryTokens uses RENDERED size (create + load paths)**

  **What to do**: Oracle Round 3 gap 2. Two paths to fix:

  (a) Create path (`lib/compress/range.ts:160`): currently `countTokens(storedSummary)` — if storedSummary is compact (with `(bN)` refs), this undercounts. Change to:
  ```ts
  // Build draft Map per Phase 0 Contract A — do NOT touch state.prune.messages.blocksById yet:
  const draftBlocksById = new Map(state.prune.messages.blocksById)
  draftBlocksById.set(blockId, draftBlock) // draftBlock from T8 wrapCompressedSummary return
  const { renderedTokens } = renderBlockForContext(blockId, draftBlocksById)
  draftBlock.summaryTokens = renderedTokens
  ```
  Per Phase 0 Contract A: do NOT mutate `state.prune.messages.blocksById` to compute tokens. Instead build `draftBlocksById = new Map(state.prune.messages.blocksById)` and `draftBlocksById.set(blockId, draftBlock)` where `draftBlock` comes from T8's `wrapCompressedSummary` return. Call `renderBlockForContext(blockId, draftBlocksById)` against the draft Map. Discard the draft after `assertUsefulCompressedSummary` passes. Only `applyCompressionState` (T15) commits the block to actual state.

  (b) Load path (`lib/state/utils.ts:204-209`): when loading from disk, RECOMPUTE `summaryTokens` via renderer (since persisted value may be wrong if migration/version mismatch). For v1 blocks (no refBlockIds), use stored value as-is OR recompute via `countTokens(summary)` — they're equivalent.

  **Must NOT do**: Persist `renderedTokens` separately from `summaryTokens` (avoid drift). Use `summaryTokens` as the single rendered-size field for v2.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — token accounting affects downstream gates
  - **Skills**: []

  **Parallelization**: YES | Wave 2 | Blocks: T13, T17, T18, T21 | Blocked By: T5

  **References**:
  - Oracle Round 3 gap 2: token counting on rendered
  - `lib/compress/range.ts:160` — create path
  - `lib/state/utils.ts:204-209` — load path

  **Acceptance Criteria**:
  - [ ] v2 block with `refBlockIds: [1]`, stored summary 50 chars, b1 summary 10000 chars → summaryTokens > tokens(10000 chars)
  - [ ] v1 block (legacy): summaryTokens unchanged
  - [ ] Load path recompute is idempotent (load → save → load returns same value)

  **QA Scenarios**:
  ```
  Scenario: Rendered tokens reflect expansion
    Tool: Bash + npm test
    Steps: `npm test -- tests/token-accounting.test.ts`
    Expected Result: rendered tokens > stored compact size
    Evidence: .sisyphus/evidence/task-12-rendered-tokens.txt
  ```

  **Commit**: NO (folded into C3)

- [ ] 13. **assertUsefulCompressedSummary uses rendered**

  **What to do**: In `lib/compress/summary-limits.ts:40`, the function compares `summaryTokens` vs `selectedTokens`. Per T12, `summaryTokens` is now rendered size. Verify `selectedTokens` (`summary-limits.ts:33` — `total += block.summaryTokens`) sums RENDERED tokens too (it does, since it reads the same field). Add explicit comment documenting the invariant: both sides of comparison use rendered semantics.

  **Must NOT do**: Add hard absolute cap (user rejected). Change ratio threshold.

  **Recommended Agent Profile**:
  - **Category**: `quick`
  - **Skills**: []

  **Parallelization**: YES | Wave 2 | Blocks: T14 | Blocked By: T12

  **References**:
  - `lib/compress/summary-limits.ts:33` — estimateSelectedTokens
  - `lib/compress/summary-limits.ts:40` — assertUsefulCompressedSummary
  - Oracle Round 3 gap 2 follow-on

  **Acceptance Criteria**:
  - [ ] Comment added explaining rendered semantics
  - [ ] Existing tests still pass (no behavior change for legacy)
  - [ ] New v2 test: summary referring to bigger b1 → rendered tokens > selected → throws (correct)

  **QA Scenarios**:
  ```
  Scenario: Rendered comparison detects bloat
    Tool: Bash + npm test
    Steps: `npm test -- tests/token-accounting.test.ts` (assertUseful subset)
    Expected Result: bloat case throws; valid case passes
    Evidence: .sisyphus/evidence/task-13-assert-useful.txt
  ```

  **Commit**: NO (folded into C3)


- [x] 14. **Wrap compress critical section in session lock** (Wave 3)

  **What to do**: Per Phase 0 Contract C, wrap the critical section in BOTH `lib/compress/range.ts:152-210` AND `lib/compress/message.ts:107-165` in `await withSessionLock(sessionId, async () => { ... })`. STRICT order inside lock:
  1. `reloadLatestState(state, sessionId)` — re-read disk file, merge: latest disk wins for `prune.messages.blocksById`, in-memory wins for ephemeral fields (messageRefs, selections built by prepareSession outside lock).
  2. `rebasePlannedCompression(plannedSelection, latestState)` — verify each consumed block ID still exists AND is still active. On `RebaseConflict` → retry up to N=3 times (release lock, prepareSession again, re-acquire).
  3. `previewBlockIds` + `wrapCompressedSummary` (new signature per Contract E) + dedup + draft Map render (Contract A) + `assertUsefulCompressedSummary`.
  4. `reserveBlockIds` + `allocateRunId`.
  5. `applyCompressionState` (commits draft block to `state.prune.messages.blocksById`).
  6. Persist state inside lock: `await persistCompressionState(state, sessionId, logger)` which encapsulates manualMode reset + duration metric updates + `await saveSessionState(state, logger)`. This is a NEW helper that MUST be extracted by splitting `finalizeSession` (currently at `lib/compress/pipeline.ts:79`) into two: `persistCompressionState` (state-mutation + save, **lock-internal**) and `sendCompressionNotification` (event emit + nudges, **lock-external**).

  **Refactor required (part of T14)**: Open `lib/compress/pipeline.ts:79` `finalizeSession` and split. Add `persistCompressionState` (synchronous state mutations + awaited save) and `sendCompressionNotification` (notifications/events). Update all callers — T14 calls `persistCompressionState` inside lock then `sendCompressionNotification` after lock.

  **Outside lock** (after `withSessionLock` resolves): `sendCompressionNotification` (event emission, nudge anchor updates, telemetry). These do not affect correctness if delayed/dropped.

  **Must NOT do**: Hold lock during model API call (way too long). Lock only the state-mutation critical section.

  **Recommended Agent Profile**: `deep` — critical section design

  **Parallelization**: YES | Wave 3 | Blocks: T18, T19 | Blocked By: T6, T8-T13

  **References**: `lib/compress/range.ts:152-210`; Oracle Round 3 gap 3 (lock scope expansion)

  **Acceptance Criteria**: Lock acquired before re-read; released after save; try/finally ensures release on error

  **QA Scenarios**:
  ```
  Scenario: Two concurrent compress calls don't corrupt state
    Tool: Bash + npm test
    Steps: `npm test -- tests/lockfile-concurrency.test.ts`
    Expected Result: both succeed; final state has both blocks; nextBlockId reflects both reservations
    Evidence: .sisyphus/evidence/task-14-concurrent-compress.txt
  ```

  **Commit**: NO (folded into C3)

- [x] 15. **applyCompressionState records refBlockIds** (Wave 3)

  **What to do**: In `lib/compress/state.ts:88-294`, when storing new block, set `block.refBlockIds = T8.refBlockIds` (from dedup return value) and `block.schemaVersion = 2`. Validate via T4 before storing. On validation fail → throw (don't silently drop).

  **Must NOT do**: Set schemaVersion: 2 on legacy v1 blocks being merely re-read.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 3 | Blocks: T18, T22 | Blocked By: T2, T8

  **References**: `lib/compress/state.ts:88-294`

  **Acceptance Criteria**: New block has refBlockIds populated from dedup result; v1 legacy blocks remain v1

  **QA Scenarios**:
  ```
  Scenario: New block stores refs from dedup
    Tool: Bash + npm test
    Steps: `npm test -- tests/structural-refs.test.ts` (state subset)
    Expected Result: state.blocksById[newId].refBlockIds === [1, 3]
    Evidence: .sisyphus/evidence/task-15-state-refs.txt
  ```

  **Commit**: NO (folded into C3)

- [x] 16. **prune.injectCompressedBlocks uses renderer** (Wave 3)

  **What to do**: In `lib/messages/prune.ts:218-254`, replace direct `block.summary` injection with `renderBlockForContext(blockId, blocksById).text`. Legacy v1 blocks render as-is (no refs).

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 3 | Blocks: T18 | Blocked By: T5

  **References**: `lib/messages/prune.ts:218-254`

  **Acceptance Criteria**: v2 block with refs renders expanded text in synthetic user message; v1 block renders as-is

  **QA Scenarios**:
  ```
  Scenario: v2 expansion in injected message
    Tool: Bash + npm test
    Steps: `npm test -- tests/structural-refs.test.ts` (prune subset)
    Expected Result: injected message contains expanded content from chain
    Evidence: .sisyphus/evidence/task-16-prune-render.txt
  ```

  **Commit**: NO (folded into C3)

- [x] 17. **getActiveSummaryTokenUsage uses rendered tokens** (Wave 3)

  **What to do**: In `lib/state/utils.ts:319`, the function sums `block.summaryTokens`. Per T12, `summaryTokens` is rendered for v2 blocks. Verify sum is correct via test. No code change needed if T12 wrote rendered into the field; only add explicit comment about invariant.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 3 | Blocks: T18, T21, T22 | Blocked By: T12

  **References**: `lib/state/utils.ts:319`

  **Acceptance Criteria**: Sum reflects rendered totals for v2; identical for v1

  **QA Scenarios**:
  ```
  Scenario: Active usage reflects rendered tokens
    Tool: Bash + npm test
    Steps: `npm test -- tests/token-accounting.test.ts` (active usage subset)
    Expected Result: sum > stored compact lengths for v2 chain
    Evidence: .sisyphus/evidence/task-17-active-usage.txt
  ```

  **Commit**: NO (folded into C3)

- [x] 18. **Snowball regression test** (Wave 4)

  **What to do**: New file `tests/snowball-regression.test.ts` using `node:test`. Programmatically:
  1. Setup XDG_DATA_HOME isolation per existing pattern (`tests/compress-range.test.ts:1-19`)
  2. Create SessionState with ~50K-token raw message corpus
  3. Sequentially invoke compress 5 times, each consuming prior block + new messages
  4. Assert: `block5.summary.length < block4.summary.length * 1.5` (no snowball)
  5. Assert: `block5.refBlockIds.includes(block4.id)` (structural ref established)
  6. Assert: `getActiveSummaryTokenUsage()` reflects rendered expansion

  **Recommended Agent Profile**: `unspecified-high` — integration test requires careful setup

  **Parallelization**: YES | Wave 4 | Blocks: T23 | Blocked By: T14-T17

  **References**: `tests/compress-range.test.ts:1-19` for setup pattern

  **Acceptance Criteria**: 3 assertions PASS; storage 0 tests fail

  **QA Scenarios**:
  ```
  Scenario: 5x compress doesn't snowball
    Tool: Bash + npm test
    Steps: `npm test -- tests/snowball-regression.test.ts`
    Expected Result: # pass 3; # fail 0
    Evidence: .sisyphus/evidence/task-18-snowball-regression.txt

  Scenario: Diff size after 5 compresses
    Tool: Bash + jq
    Steps: parse state file from test → jq '.blocksById | to_entries[] | .value.summary | length'
    Expected Result: max length across 5 blocks < 100K chars
    Evidence: .sisyphus/evidence/task-18-block-sizes.txt
  ```

  **Commit**: NO (folded into C4)

- [x] 19. **Lockfile concurrency tests** (Wave 4)

  **What to do**: New file `tests/lockfile-concurrency.test.ts`. Tests:
  1. Two `child_process.fork`-ed workers each call compress on same session → both succeed serially, no data loss
  2. Worker dies mid-section → stale lock cleaned within 5s, next acquire succeeds
  3. Lockfile path exists/cleanup

  **Recommended Agent Profile**: `unspecified-high` — multi-process test setup

  **Parallelization**: YES | Wave 4 | Blocks: T23 | Blocked By: T14

  **References**: T6, T14

  **Acceptance Criteria**: All 3 tests PASS

  **QA Scenarios**:
  ```
  Scenario: Concurrent fork test
    Tool: Bash + npm test
    Steps: `npm test -- tests/lockfile-concurrency.test.ts`
    Expected Result: PASS
    Evidence: .sisyphus/evidence/task-19-lock-concurrency.txt
  ```

  **Commit**: NO (folded into C4)

- [x] 20. **DAG validation + render tests** (Wave 4)

  **What to do**: Add to new `tests/structural-refs.test.ts`. Tests cover T3 (helpers), T4 (DAG validation), T5 (renderer): linear chain, diamond, missing ref, self-ref throw, forward-ref throw, legacy v1.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 4 | Blocks: T23 | Blocked By: T4, T5

  **References**: T3, T4, T5 specs above

  **Acceptance Criteria**: ≥6 assertions PASS

  **QA Scenarios**:
  ```
  Scenario: DAG/render coverage
    Tool: Bash + npm test
    Steps: `npm test -- tests/structural-refs.test.ts`
    Expected Result: ≥6 pass
    Evidence: .sisyphus/evidence/task-20-dag-render.txt
  ```

  **Commit**: NO (folded into C4)

- [x] 21. **Token accounting tests** (Wave 4)

  **What to do**: New `tests/token-accounting.test.ts`. Tests cover T12, T13, T17: rendered tokens for v2, legacy v1 unchanged, assertUsefulCompressedSummary catches bloat, getActiveSummaryTokenUsage sums correctly.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 4 | Blocks: T23 | Blocked By: T12, T17

  **Acceptance Criteria**: ≥4 assertions PASS

  **QA Scenarios**:
  ```
  Scenario: Token coverage
    Tool: Bash + npm test
    Steps: `npm test -- tests/token-accounting.test.ts`
    Expected Result: ≥4 pass
    Evidence: .sisyphus/evidence/task-21-token-accounting.txt
  ```

  **Commit**: NO (folded into C4)

- [x] 22. **Legacy compat tests (v1 in v2 refs)** (Wave 4)

  **What to do**: New `tests/legacy-compat.test.ts`. Tests: state file with no schemaVersion loads as v1; state with schemaVersion: 99 logs warning and treats as v1; v2 block referencing v1 (legacy) renders v1 content literally (no expansion needed since v1 has no refs); summaryTokens for v2-referring-v1 reflects literal v1 size.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 4 | Blocks: T23 | Blocked By: T7, T15, T17

  **Acceptance Criteria**: ≥4 assertions PASS

  **QA Scenarios**:
  ```
  Scenario: Legacy compat
    Tool: Bash + npm test
    Steps: `npm test -- tests/legacy-compat.test.ts`
    Expected Result: ≥4 pass
    Evidence: .sisyphus/evidence/task-22-legacy.txt
  ```

  **Commit**: NO (folded into C4)

- [x] 23. **oc-switch build dcp <inactive-slot>** (Wave 5)

  **What to do**: Run `oc-switch build dcp <inactive>` where inactive is whichever of a/b is NOT currently active. Verify with `oc-switch status dcp` or inspecting `~/.cache/opencode/node_modules/@tarquinen/opencode-dcp` symlink target. Capture build output to evidence.

  **Must NOT do**: Build into active slot (would brick running processes). Direct `cp` to symlinked cache path.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 5 | Blocks: T24 | Blocked By: T18-T22

  **References**: `~/.opencode/bin/oc-switch`; existing slot layout

  **Acceptance Criteria**: Inactive slot dist hash differs from active; build exits 0; new dist contains `renderBlockForContext` symbol

  **QA Scenarios**:
  ```
  Scenario: Build into inactive slot
    Tool: Bash
    Steps:
      1. `~/.opencode/bin/oc-switch build dcp <inactive>` → capture output
      2. `sha256sum ~/.opencode/slots/dcp-<inactive>/dist/index.js`
      3. `grep -c renderBlockForContext ~/.opencode/slots/dcp-<inactive>/dist/index.js` → >0
    Expected Result: hash differs from active; symbol present
    Evidence: .sisyphus/evidence/task-23-build.txt
  ```

  **Commit**: NO (deployment marker only)

- [x] 24. **oc-switch test dcp** (Wave 5)

  **What to do**: Run `oc-switch test dcp` (or equivalent: `npm test` inside slot). Capture full output.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 5 | Blocks: T25 | Blocked By: T23

  **Acceptance Criteria**: Exit 0; 0 test failures

  **QA Scenarios**:
  ```
  Scenario: Slot test
    Tool: Bash
    Steps: `~/.opencode/bin/oc-switch test dcp 2>&1 | tee /tmp/oc-switch-test-dcp.log`
    Expected Result: "# fail 0" or no fail line
    Evidence: .sisyphus/evidence/task-24-slot-test.txt
  ```

  **Commit**: NO

- [x] 25. **oc-switch dcp <new-slot> + verify symlink** (Wave 5)

  **What to do**: Run `oc-switch dcp <inactive-was-just-built>` to flip symlink. Verify `~/.cache/opencode/node_modules/@tarquinen/opencode-dcp -> ~/.opencode/slots/dcp-<new>` via `readlink`.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 5 | Blocks: T26 | Blocked By: T24

  **Acceptance Criteria**: Symlink points to new slot; old slot retained for rollback

  **QA Scenarios**:
  ```
  Scenario: Symlink flip
    Tool: Bash
    Steps:
      1. `~/.opencode/bin/oc-switch dcp <new>`
      2. `readlink ~/.cache/opencode/node_modules/@tarquinen/opencode-dcp`
    Expected Result: link ends with `/slots/dcp-<new>`
    Evidence: .sisyphus/evidence/task-25-symlink.txt
  ```

  **Commit**: NO

- [x] 26. **Production smoke (du, jq) on real sessions** (Wave 5)

  **What to do**: Wait 5-10 minutes for next compress in any running session (or trigger one). Then:
  ```bash
  du -sh ~/.local/share/opencode/storage/plugin/dcp/*.json | sort -h | tail -10
  jq '[.prune.messages.blocksById | to_entries[] | .value.schemaVersion // 1] | group_by(.) | map({version: .[0], count: length})' ~/.local/share/opencode/storage/plugin/dcp/*.json | head -50
  jq '.prune.messages.blocksById | to_entries[] | select(.value.schemaVersion == 2) | [.key, (.value.summary|length)] | @tsv' ~/.local/share/opencode/storage/plugin/dcp/*.json | sort -k2 -n | tail -20
  ```
  Compare against pre-deploy baseline.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 5 | Blocks: T27 | Blocked By: T25

  **Acceptance Criteria**: At least one v2 block created; v2 block max length ≤ 100KB; no growth on legacy v1 sessions

  **QA Scenarios**:
  ```
  Scenario: Production smoke
    Tool: Bash
    Steps: run the 3 commands above; save output
    Expected Result: v2 blocks bounded; v1 unchanged
    Evidence: .sisyphus/evidence/task-26-prod-smoke.txt
  ```

  **Commit**: NO (informational)

- [x] 27. **Atomic commits + push to fork** (Wave 5)

**What to do**: Stage and commit in C1-C4 groupings (see Commit Strategy section). Push to `fork/feat/blockids-rollup`. PR #530 auto-updates. Update PR body with snowball fix description.

  **Must NOT do**: Force-push without `--force-with-lease`. Push to origin (upstream). Skip pre-commit hooks.

  **Recommended Agent Profile**: `quick`

  **Parallelization**: YES | Wave 5 | Blocks: F1-F4 | Blocked By: T26

  **References**: Commit Strategy section

  **Acceptance Criteria**: 4 commits pushed; PR #530 shows updated diff

  **QA Scenarios**:
  ```
  Scenario: Commits pushed
    Tool: Bash + gh
    Steps:
      1. `git log --oneline master..HEAD`
2. `git push fork feat/blockids-rollup`
      3. `gh pr view 530 --json commits --jq '.commits | length'`
    Expected Result: 4+ new commits visible in PR
    Evidence: .sisyphus/evidence/task-27-push.txt
  ```

  **Commit**: YES (this task IS the commit batch)


---

## Final Verification Wave (MANDATORY)

> 4 review agents in parallel. ALL must APPROVE. Present consolidated results, get user "okay" before completing.
> **Do NOT auto-proceed after verification. Wait for user's explicit approval.**

- [ ] F1. **Plan Compliance Audit** — `oracle`
  Read this plan end-to-end. For each "Must Have": verify implementation exists (read file). For each "Must NOT Have": grep codebase, reject with file:line if found. Verify evidence files exist in `.sisyphus/evidence/`. Compare deliverables list against working tree.
  Output: `Must Have [N/N] | Must NOT Have [N/N] | Deliverables [N/N] | VERDICT: APPROVE/REJECT`

- [ ] F2. **Code Quality Review** — `unspecified-high`
  Run `npm test`, `npm run typecheck`, `npm run lint` (if present). Review all changed files for: `as any`, `@ts-ignore`, empty catches, console.log, commented-out code, unused imports. Check for AI slop: excessive comments, over-abstraction, generic names. Verify `node:test` used everywhere (no `bun test`).
  Output: `Typecheck [PASS/FAIL] | Tests [N pass/N fail] | Files [N clean/N issues] | VERDICT`

- [ ] F3. **Real Manual QA** — `unspecified-high`
  Execute EVERY QA scenario from EVERY task. Cross-task integration: simulate 5 sequential compressions on a fresh session via direct API call, assert block sizes bounded. Live production probe on a real session post-deploy: `du -sh ~/.local/share/opencode/storage/plugin/dcp/<test-sid>.json` before and after a real compress. Save evidence to `.sisyphus/evidence/final-qa/`.
  Output: `Scenarios [N/N] | Integration [N/N] | Production smoke [PASS/FAIL] | VERDICT`

- [ ] F4. **Scope Fidelity Check** — `deep`
  For each task: read "What to do", read actual diff (`git diff master...HEAD -- <files>`). Verify 1:1 — everything in spec was built, nothing beyond. Check "Must NOT do" compliance via grep (no `bun test`, no `as any`, no hard cap, no fuzzy match, no depth limit, no auto-migration). Detect cross-task contamination. Flag unaccounted changes.
  Output: `Tasks [N/N compliant] | Contamination [CLEAN/N issues] | Unaccounted [CLEAN/N files] | VERDICT`

---

## Commit Strategy

- **C1** (after T1-T7): `feat(state): extend block schema with refBlockIds and schemaVersion v2` — files: state.ts, persistence.ts, utils.ts, new lock.ts, new renderer.ts. Pre-commit: `npm run typecheck`
- **C2** (after T8-T13): `feat(compress): exact-substring dedup and compact-marker prompts` — files: lib/compress/range-utils.ts, lib/compress/range.ts, lib/compress/message.ts, lib/compress/dedup.ts (new), lib/compress/state.ts, lib/compress/summary-limits.ts. Pre-commit: `npm test -- tests/exact-dedup.test.ts`
- **C3** (after T14-T17): `feat(compress): transactional locking and rendered token accounting` — files: lib/compress/range.ts, lib/compress/message.ts, lib/messages/prune.ts, lib/compress/state.ts, lib/state/utils.ts, lib/state/lock.ts (new). Pre-commit: `npm test -- tests/structural-refs.test.ts tests/token-accounting.test.ts`
- **C4** (after T18-T22): `test(compress): snowball regression, concurrency, DAG, tokens, legacy compat` — files: 5 new test files. Pre-commit: `npm test`
- **C5** (after T23-T27, only after successful deploy + smoke): `chore: deploy snowball fix to dcp slot <X>` — no files (deployment marker). Optional commit.

All commits on branch `feat/blockids-rollup` (existing PR #530 branch).

---

## Success Criteria

### Verification Commands
```bash
# After all phases + deploy:
cd ~/opencode-dynamic-context-pruning
npm run typecheck                                    # Expected: 0 errors
npm test 2>&1 | tail -20                             # Expected: # fail 0 (or no fail line)
git log --oneline master..HEAD                       # Expected: 4-5 new commits since master
ls -la ~/.cache/opencode/node_modules/@tarquinen/opencode-dcp # Expected: symlink to chosen slot

# Production smoke (24h after deploy):
du -sh ~/.local/share/opencode/storage/plugin/dcp/*.json | sort -h | tail -10
# Expected: top 10 sessions are all legacy (v1); no v2 session exceeds 500KB

jq '[.prune.messages.blocksById | to_entries[] | .value.schemaVersion // 1] | group_by(.) | map({version: .[0], count: length})' ~/.local/share/opencode/storage/plugin/dcp/*.json | head -50
# Expected: per-block schemaVersion mix; v2 count grows over time as new compresses run

# Snowball regression (CI):
npm test -- tests/snowball-regression.test.ts
# Expected: "✓ b5.summary.length < b4.summary.length * 1.5"
```

### Final Checklist
- [ ] All "Must Have" present (verified by F1)
- [ ] All "Must NOT Have" absent (verified by F4)
- [ ] All tests pass (verified by F2)
- [ ] Production smoke shows no new growth (verified by F3)
- [ ] PR #530 updated with snowball commits
- [ ] User explicit "okay" before marking complete
