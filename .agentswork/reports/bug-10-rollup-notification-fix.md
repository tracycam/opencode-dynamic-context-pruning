# Bug 10 Rollup Notification Accounting Fix

## Root Cause

Block-rollup compression wrote the correct v2 block graph state, but notification accounting reused message-level pruning fields. For rollup blocks, `compressedTokens` and `directMessageIds` remain zero because the consumed messages were already active inside old compression blocks. As a result, detailed notifications rendered `-0 removed` and `Items: 0 messages compressed` even when deactivating large summaries saved tens of thousands of tokens.

## Option B Rationale

The fix adds `summarySavingsTokens?: number` to `CompressionBlock` and populates it only for rollup blocks. This preserves the existing message-level meaning of `compressedTokens` for normal range compression while giving notification and aggregate stats a dedicated net-summary-savings metric for block rollups.

## Commit Chain

1. `5c2f8d6` `feat(state): add summarySavingsTokens to CompressionBlock schema`
2. `68f4575` `test(rollup): failing tests for notification savings accounting`
3. `3723505` `fix(state): compute summarySavingsTokens and accumulate into prune totals for rollup blocks`
4. `06c39b6` `fix(ui,compress): dispatch rollup metric in notification and use rolled-up wording`
5. `9fbc910` `test(rollup): edge cases for mixed batch, negative savings, persistence reload, minimal mode`

## Test Stats

- Final `npm test 2>&1 | tail -10`: 168 tests, 168 pass, 0 fail, 0 skipped.
- Final `npm run typecheck`: clean (`tsc --noEmit`).
- C2 red gate: 164 tests total, 161 pass, 3 fail; failures were the intended rollup wording, state savings, and notification item/removed-token assertions.
- C3 partial-green gate: state savings test passed; only the intended notification and wording assertions remained red.
- C4 green gate: 164 pass, 0 fail before edge-case additions.

## Files Touched

- `lib/state/types.ts`
- `lib/state/utils.ts`
- `lib/compress/state.ts`
- `lib/compress/range.ts`
- `lib/ui/notification.ts`
- `tests/blockids-rollup.test.ts`
- `tests/rollup-notification.test.ts`

## Deviation Log

- The branch already contained more tests than the prompt's baseline estimate; final count is 168 instead of the estimated 165-170 range, which is still within target.
- C2 produced 3 focused red failures rather than the prompt's rough 5-6 estimate because multiple expected behaviors were asserted in the same new tests.
- The persistence edge test round-trips the persisted prune-message state via `serializePruneMessagesState` and `loadPruneMessagesState`, avoiding a separate filesystem persistence fixture while still covering reload of `summarySavingsTokens`.
