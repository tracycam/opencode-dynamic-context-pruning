# Learnings — dcp-state-snapshot-gc

## [2026-05-17] Session ses_1cf221ddeffeqLQaqQrX7Qke6w — Setup

### Branch
- Created `feat/state-snapshot-gc` off `feat/blockids-rollup` HEAD `ee20a007d2118c789c1ae18a6c83ee7963adba7f`
- New PR will be opened; NOT appended to snowball-fix PR #530

### Key Architectural Decisions (from Oracle + Metis)
- GC follows ONLY `refBlockIds` — `consumedBlockIds` is supersession metadata, NOT a graph edge
- Block-rollup keeps `refBlockIds = []` (intentional squash; GC drops consumed children)
- Range mode: T2 backfills `refBlockIds` via structural-position-only `(bN)` parser
- Real block-rollup bug: `summaryTokens = 0` hardcoded; T3 fixes this
- `byMessageId` has 14 non-test consumers (not 4 as initially assumed)
- `prune.snapshot.version` is the GC era marker (NOT overloading top-level `schemaVersion`)

### Test Framework
- `node:test` ONLY — NOT `bun test`
- Isolation via `XDG_DATA_HOME + process.pid` (see tests/compress-range.test.ts:1-19)
- Kill-switch: `OPENCODE_DCP_GC=0` disables all GC paths
- Budget strict mode: `OPENCODE_DCP_BUDGET_STRICT=1` makes budget breach throw

### Existing Codebase Patterns
- Lock: `lib/state/lock.ts` — reuse everywhere, never introduce parallel lock
- Persist: `lib/state/persistence.ts:152` — non-atomic direct write (T8 fixes this)
- Serialize: `lib/state/utils.ts:38-76` — iterates ALL blocksById (T6 wires GC here)
- Rollup: `lib/compress/state.ts:159-171` — block-rollup branch with `summaryTokens=0` bug
- Rebase: `lib/compress/pipeline.ts:120-142` — only checks `requiredBlockIds` (T4 fixes)
- Reload: `lib/compress/pipeline.ts:108-117` — doesn't reload `byMessageId` (T5 fixes)

## [2026-05-17] T0d Consumer Audit Findings — KEY for T1 implementation

### 6 Preservation Contracts (from T0d audit)
- **PC-tokenCount**: per-message token count must survive rebuild — 5 consumer sites depend on it (compress/state.ts:374-385 accumulates into stats.totalPruneTokens)
- **PC-allBlockIds-completeness**: allBlockIds === union of kept-block effectiveMessageIds
- **PC-activeBlockIds-derived**: activeBlockIds === allBlockIds ∩ messagesState.activeBlockIds (18 read sites)
- **PC-no-drop-active**: never delete entries with activeBlockIds.length > 0 — loadAllSessionStats aggregate depends on this
- **PC-persistence-roundtrip**: serialize → load → rebuild is idempotent
- **PC-sync-rebuild-composition**: T1 must declare how it composes with messages/sync.ts:107-114 partial rebuild

### CRITICAL: summarySavingsTokens is PER-BLOCK, not per-PrunedMessageEntry
Do NOT include it in the byMessageId entry drop predicate. Drop predicate is: allBlockIds empty AND activeBlockIds empty AND tokenCount === 0

### byMessageId call sites: 28 total (across 14 unique files)
16 SAFE-TO-REBUILD, 9 REQUIRES-PRESERVATION, 3 pure declarations

### T0b: indexed_raw_messages = 270 (not ~549 as expected)
The 270 are the messages within b66 coverage range; not a diagnostic bug