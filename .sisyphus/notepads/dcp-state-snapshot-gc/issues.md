# Issues & Gotchas — dcp-state-snapshot-gc

## [2026-05-17] Session ses_1cf221ddeffeqLQaqQrX7Qke6w — Setup

### Known Oracle Pitfalls
1. `(bN)` placeholders in range summaries aren't recorded as `refBlockIds` by `wrapCompressedSummary` — T2 backfill parser must handle this BEFORE GC runs
2. `reloadLatestState` doesn't reload `byMessageId` — stale entries leak post-GC; T5 fixes
3. Hook-triggered saves in `persistence.ts:152` are outside compression lock — T15 audits, T8 atomic write needed
4. Shallow-clone draft state: Maps/Sets must be `new Map(...)` not spread; block/entry objects cloned ONLY when mutating
5. `byMessageId` entry: drop ONLY when `allBlockIds` AND `activeBlockIds` both empty AND `tokenCount === 0` AND `summarySavingsTokens === 0`
6. Production fleet has 3319 sessions — migration must be fail-soft with kill-switch

### Semantic Distinctions
- `consumed != deleted`: b10 consumed by squash but structurally referenced via `refBlockIds` elsewhere → must be kept
- `deactivatedByUser=true` blocks: MUST stay as GC roots (preserve recompress UX), even if `deactivatedByUser_count=0` in observed sessions
- Budget gates apply ONLY post-GC at commit boundary (not to pre-GC serialized size)
