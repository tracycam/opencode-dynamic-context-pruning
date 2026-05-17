# byMessageId Consumer Audit — T0d (Contract β groundwork)

This audit catalogs every non-test consumer of `state.prune.messages.byMessageId`
in the DCP plugin codebase, classifies each access site by kind (read/mutate)
and field, and assigns a rebuild-safety verdict against the T1 rebuild
algorithm defined in Contract β.

## Canonical Consumer List (14 non-test files)

Verified via:

```
grep -rl 'byMessageId' lib --include='*.ts' | grep -v -E '\.test\.|\.spec\.' | sort -u
```

Result: 14 files (raw output in `task-0d-grep-consumers.txt`).

```
lib/commands/context.ts
lib/commands/decompress.ts
lib/commands/recompress.ts
lib/commands/stats.ts
lib/compress/message-utils.ts
lib/compress/protected-content.ts
lib/compress/state.ts
lib/messages/prune.ts
lib/messages/sync.ts
lib/state/coverage.ts
lib/state/persistence.ts
lib/state/types.ts
lib/state/utils.ts
lib/ui/notification.ts
```

Total occurrences across the 14 files: 33 distinct call sites
(some files have multiple distinct sites — counted as separate rows below).

## Schema Recap (`lib/state/types.ts:25-29, 66`)

```ts
export interface PrunedMessageEntry {
    tokenCount: number          // per-message token count at compression time
    allBlockIds: number[]       // historical: every block that ever covered this msg
    activeBlockIds: number[]    // live subset: blocks currently active
}

export interface PruneMessagesState {
    byMessageId: Map<string, PrunedMessageEntry>
    blocksById: Map<number, CompressionBlock>
    activeBlockIds: Set<number>
    ...
}
```

`summarySavingsTokens` is a per-block field on `CompressionBlock` — NOT on
`PrunedMessageEntry`. Step 4 of the rebuild algorithm references the
per-block field when deciding whether the corresponding entry should be
dropped.

## Consumer Table

Each access site is listed with its field signature and verdict.

| # | File:Line | Kind | Fields Accessed | allBlockIds Required? | Verdict | Preservation Contract |
|---|---|---|---|---|---|---|
| 1 | lib/state/types.ts:25-29, 66 | type-def | (declares PrunedMessageEntry + byMessageId) | n/a | n/a (schema source) | T1: rebuild target shape. T14: assert post-rebuild conformance. |
| 2 | lib/state/utils.ts:22 (`isMessageCompacted`) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none — re-derived by PC-activeBlockIds-derived |
| 3 | lib/state/utils.ts:69 (`serializePruneMessagesState`) | read | full entry (`tokenCount`, `allBlockIds`, `activeBlockIds`) | Yes | REQUIRES-PRESERVATION | PC-persistence-roundtrip |
| 4 | lib/state/utils.ts:133 (`createPruneMessagesState`) | construct (empty) | — | n/a | n/a (initial map) | T1: rebuild starts from empty map per algo step 1. |
| 5 | lib/state/utils.ts:157-189 (`loadPruneMessagesState`) | mutate (write) | full entry (`tokenCount`, `allBlockIds`, `activeBlockIds`) | Yes | REQUIRES-PRESERVATION | PC-persistence-roundtrip |
| 6 | lib/state/coverage.ts:41-42 | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none — Oracle-confirmed; only filters `entry.activeBlockIds.length === 0` |
| 7 | lib/state/persistence.ts:17 | type-def | (declares `PersistedPruneMessagesState.byMessageId`) | n/a | n/a (schema source) | T1/T14: disk format. |
| 8 | lib/state/persistence.ts:338-340 (`loadAllSessionStats`) | read | `Object.keys(...).length` (entry count from disk JSON) | No (uses persisted form) | REQUIRES-PRESERVATION | PC-no-drop-non-zero (drop only on full-zero per algo step 4 — otherwise cross-session message counts decay) |
| 9 | lib/ui/notification.ts:258-262 | read | `activeBlockIds.length`, `tokenCount` (both) | No | REQUIRES-PRESERVATION | PC-tokenCount (progress bar needs per-message token count) |
| 10 | lib/compress/protected-content.ts:49-50 (`appendProtectedUserMessages`) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none |
| 11 | lib/compress/protected-content.ts:89-90 (`appendProtectedPromptInfo`) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none |
| 12 | lib/compress/protected-content.ts:144-145 (`appendProtectedTools`) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none |
| 13 | lib/compress/state.ts:228 (`applyCompressionState` initiallyActive guard) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none |
| 14 | lib/compress/state.ts:324-329 (consumed-block cleanup, `removeActiveBlockId`) | mutate | `activeBlockIds` (filter out consumedBlockId) | No | SAFE-TO-REBUILD | post-rebuild PC-activeBlockIds-derived reasserts invariant |
| 15 | lib/compress/state.ts:334-352 (entry create/update for selection.messageIds) | mutate | all 3 (`tokenCount`, `allBlockIds`, `activeBlockIds`) | Yes | REQUIRES-PRESERVATION | PC-tokenCount-monotone (uses `Math.max(existing.tokenCount, tokenCount)`) + PC-allBlockIds-append |
| 16 | lib/compress/state.ts:354-369 (effectiveMessageIds extension) | mutate | `allBlockIds`, `activeBlockIds` | Yes | SAFE-TO-REBUILD | PC-activeBlockIds-derived + PC-allBlockIds-completeness (rebuild re-derives via effectiveMessageIds union) |
| 17 | lib/compress/state.ts:374-385 (rollup compressedTokens accounting) | read | `activeBlockIds.length`, `tokenCount` | No | REQUIRES-PRESERVATION | PC-tokenCount (drives `compressedTokens` aggregate → totalPruneTokens stat) |
| 18 | lib/compress/message-utils.ts:236-237 (`resolveMessage` already-compressed guard) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none |
| 19 | lib/commands/decompress.ts:88-91 (`snapshotActiveMessages`) | read | `activeBlockIds.length`, `tokenCount` | No | REQUIRES-PRESERVATION | PC-tokenCount (snapshot for "restored ~Ntokens" message) |
| 20 | lib/commands/decompress.ts:244-245 (post-sync restored diff) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none (just isActive flag check against pre-snapshot) |
| 21 | lib/commands/recompress.ts:41-44 (`snapshotActiveMessages`) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none (Set membership only, no tokenCount) |
| 22 | lib/commands/recompress.ts:193-198 (post-sync recompressed diff) | read | `activeBlockIds.length`, `tokenCount` | No | REQUIRES-PRESERVATION | PC-tokenCount (drives `recompressedTokens` reported to user + totalPruneTokens stat) |
| 23 | lib/commands/stats.ts:117-121 (`sessionMessages` counter) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none |
| 24 | lib/commands/context.ts:135-136 (`isMessagePruned` flag per msg) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none |
| 25 | lib/commands/context.ts:198-202 (`prunedMessageCount` aggregator) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none |
| 26 | lib/messages/prune.ts:204 (`filterCompressedRanges` short-circuit) | read | `.size` (Map size) | No | SAFE-TO-REBUILD | none |
| 27 | lib/messages/prune.ts:260-263 (`filterCompressedRanges` skip-pruned loop) | read | `activeBlockIds.length` | No | SAFE-TO-REBUILD | none |
| 28 | lib/messages/sync.ts:107-114 (entry `allBlockIds`/`activeBlockIds` re-derivation) | mutate | `allBlockIds`, `activeBlockIds` (NOT tokenCount) | Yes | REQUIRES-PRESERVATION | PC-sync-rebuild-composition (T1 must compose with — or supersede — this existing partial rebuild) |

Row count: 28 access sites across 14 files (≥14 minimum satisfied).

## Field Access Summary

- Sites that read `entry.activeBlockIds.length` only: 18 (almost every call site).
- Sites that also read `entry.tokenCount`: 5 (notification.ts, decompress.ts:88, recompress.ts:193, compress/state.ts:374, plus the persistence round-trip).
- Sites that mutate byMessageId entries: 5 (`compress/state.ts` ×3 sites, `messages/sync.ts`, `state/utils.ts` load).
- Sites that read `allBlockIds` as an array (not just `activeBlockIds`): only the persistence round-trip path (`utils.ts:69 + 157-189`) and the sync rebuild (`sync.ts:107-114`).
- Site that reads `.size` only: 1 (`prune.ts:204`).

## Preservation Contracts

Every contract below is an invariant T1's rebuild MUST satisfy and T14's
consumer tests MUST assert.

### PC-tokenCount (per-message token-count fidelity) — referenced by T1 + T14

For every messageId K present in BOTH the input state's byMessageId AND in
some kept block's `effectiveMessageIds`, the post-rebuild entry MUST satisfy
`post.tokenCount === input.tokenCount`. The token count was computed at the
original compression time and is NOT recoverable from blocks alone (blocks
store aggregate `compressedTokens`, not per-message counts).

T1 obligation: rebuild algorithm step 2 — "preserve existing tokenCount from
input state". Implementation must read the input `byMessageId.get(K)?.tokenCount`
before clearing the map (or overwrite-by-key).

T14 obligation: for each messageId in a fixed kept-block fixture, assert
`rebuild(state).byMessageId.get(K).tokenCount === state.byMessageId.get(K).tokenCount`.

Consumers that depend on this contract:
- `lib/ui/notification.ts:258-262` — progress bar tokens per active pruned message
- `lib/commands/decompress.ts:88-91` — "Restored N messages (~T tokens)"
- `lib/commands/recompress.ts:193-198` — "Re-compressed N messages (~T tokens)"
- `lib/compress/state.ts:374-385` — `compressedTokens` accumulation feeds
  `state.stats.pruneTokenCounter` and `state.stats.totalPruneTokens`
- `lib/compress/state.ts:334-352` — `Math.max(existing.tokenCount, tokenCount)`
  preserves the existing tokenCount when re-touching an entry; rebuild must
  not zero this out

### PC-allBlockIds-completeness — referenced by T1 + T14

For every messageId K in the post-rebuild map,
`post.allBlockIds === sorted(unique({b.blockId : b ∈ keptBlocks, K ∈ b.effectiveMessageIds}))`.

T1 obligation: rebuild algorithm step 2 — iterate every kept block's
`effectiveMessageIds`; union blockIds into `allBlockIds` for each messageId.

T14 obligation: for a fixture with overlapping blocks (consumed→parent),
assert `allBlockIds` equals the union derived purely from `keptBlocks`.

Consumers that depend on this contract:
- `lib/state/utils.ts:69` (`serializePruneMessagesState`) — round-trips
  the full `allBlockIds` array to disk
- `lib/state/utils.ts:157-189` (`loadPruneMessagesState`) — reloads the
  same array on session restore
- `lib/messages/sync.ts:107-114` — current partial rebuild that uses
  `allBlockIds` as the authoritative pool to intersect with live block IDs

### PC-activeBlockIds-derived — referenced by T1 + T14

For every messageId K in the post-rebuild map,
`post.activeBlockIds === post.allBlockIds.filter(id => blocksById.get(id)?.active === true)`.

This is also expressible as
`post.activeBlockIds === post.allBlockIds ∩ messagesState.activeBlockIds`,
which is what `sync.ts:113` already enforces.

T1 obligation: rebuild algorithm step 2 — "if `b.active`, add to
activeBlockIds". Equivalently, T1 may compute allBlockIds first then
derive activeBlockIds by intersection.

T14 obligation: assert the invariant on a fixture mixing active and
deactivated blocks; assert that after toggling `block.active = false`
and re-running rebuild, the corresponding blockId disappears from
every entry's `activeBlockIds` but remains in `allBlockIds`.

Consumers that depend on this contract (all 18 sites reading
`entry.activeBlockIds.length`):
- `lib/state/utils.ts:22`, `lib/state/coverage.ts:41`,
  `lib/compress/protected-content.ts:50, 90, 145`,
  `lib/compress/state.ts:228`, `lib/compress/message-utils.ts:237`,
  `lib/commands/decompress.ts:90, 245`,
  `lib/commands/recompress.ts:42, 194`,
  `lib/commands/stats.ts:118`,
  `lib/commands/context.ts:136, 199`,
  `lib/messages/prune.ts:261`, plus the writer guards in
  `lib/compress/state.ts:229, 374` and `lib/ui/notification.ts:259`.

### PC-no-drop-active — referenced by T1 + T14

If `input.entry.activeBlockIds.length > 0` AND the entry's messageId still
appears in some kept block's `effectiveMessageIds`, the entry MUST exist
in the post-rebuild map.

Restated negatively: rebuild may ONLY drop an entry if all of the following
hold simultaneously (algo step 4):
- `allBlockIds` becomes empty (no kept block references the messageId), AND
- `activeBlockIds` becomes empty (trivially implied by allBlockIds=∅), AND
- `tokenCount === 0`, AND
- the corresponding block's `summarySavingsTokens` (per-block field on
  `CompressionBlock`) is also 0, OR no associated block remains.

T1 obligation: algo step 3 — never delete an entry whose post-rebuild
`activeBlockIds.length > 0`.

T14 obligation: starting from a state with N entries having
`activeBlockIds.length > 0`, run rebuild without removing any blocks, then
assert `rebuildPost.size >= N` (and that every original active-bearing
messageId is still keyed).

Consumers that depend on this contract:
- `lib/state/persistence.ts:338-340` — `loadAllSessionStats` aggregates
  cross-session pruned-message counts using `Object.keys(byMessageId).length`;
  if rebuild silently drops active-bearing entries, the all-time
  `totalMessages` aggregate decays across saves
- `lib/commands/stats.ts:117-121` — session-scoped count of active pruned
  messages
- `lib/commands/context.ts:198-202` — DCP `/dcp context` UI count

### PC-persistence-roundtrip — referenced by T1 + T14

The disk format `PersistedPruneMessagesState.byMessageId:
Record<string, {tokenCount, allBlockIds, activeBlockIds}>` MUST survive a
`serializePruneMessagesState → loadPruneMessagesState` cycle.

Furthermore, feeding the loaded state through T1's rebuild against the same
`blocksById` MUST produce an IDENTICAL byMessageId map (modulo Map
iteration order). I.e., rebuild is idempotent on persisted state.

T1 obligation: rebuild must be deterministic + idempotent — running it
twice yields the same result. This also means T1 must not depend on
transient in-memory state outside `blocksById + activeBlockIds + input
byMessageId`.

T14 obligation: round-trip test — `serialize(s)` → `load` → `rebuild` →
assert `byMessageId` deep-equals the original (or equivalently, satisfies
PC-allBlockIds-completeness + PC-tokenCount + PC-activeBlockIds-derived).

Consumers that depend on this contract:
- `lib/state/utils.ts:69` — `serializePruneMessagesState` (write)
- `lib/state/utils.ts:157-189` — `loadPruneMessagesState` (read)
- `lib/state/persistence.ts:17, 338-340` — disk schema + aggregate stats

### PC-sync-rebuild-composition — referenced by T1 + T14

`lib/messages/sync.ts:107-114` already performs a partial rebuild on every
authoritative sync:

```ts
for (const entry of messagesState.byMessageId.values()) {
    const allBlockIds = Array.isArray(entry.allBlockIds)
        ? [...new Set(entry.allBlockIds.filter((id) => Number.isInteger(id) && id > 0))]
        : []
    entry.allBlockIds = allBlockIds
    entry.activeBlockIds = allBlockIds.filter((id) => messagesState.activeBlockIds.has(id))
}
```

This loop preserves `tokenCount` (never touched), sanitizes `allBlockIds`,
and re-derives `activeBlockIds` by intersection with the live active set.
T1's new GC rebuild MUST either:
- (a) supersede this loop entirely (delete it from sync.ts and route through
  the new gc.ts), OR
- (b) compose with it cleanly — the new GC runs AFTER sync.ts's intersection
  and produces the same result, with no order dependency.

T1 obligation: declare in gc.ts which choice was made and update
`syncCompressionBlocks` accordingly.

T14 obligation: invariant test — run `syncCompressionBlocks(state, …,
{authoritative: true})` followed by gc.ts rebuild; assert idempotence
(running each again yields the same state).

Consumer that defines this contract:
- `lib/messages/sync.ts:107-114` — existing partial rebuild

## Verdict Roll-Up

- **SAFE-TO-REBUILD**: 16 sites (#2, 6, 10, 11, 12, 13, 14, 16, 18, 20, 21, 23, 24, 25, 26, 27)
  - 15 read-only sites checking `activeBlockIds.length > 0` for filtering
  - 1 mutate site (`compress/state.ts:324`, row #14) whose mutation is re-derivable by PC-activeBlockIds-derived
  - 1 mutate site (`compress/state.ts:354-369`, row #16) whose mutation is re-derivable by PC-allBlockIds-completeness + PC-activeBlockIds-derived
- **REQUIRES-PRESERVATION**: 9 sites (#3, 5, 8, 9, 15, 17, 19, 22, 28)
  - 5 read sites depending on `tokenCount` (PC-tokenCount): rows #9, 17, 19, 22, plus the write-and-preserve site row #15
  - Persistence round-trip pair (PC-persistence-roundtrip): rows #3, 5
  - Cross-session aggregate (PC-no-drop-active): row #8
  - Existing partial-rebuild composition (PC-sync-rebuild-composition): row #28
  - Primary mutator preserving existing tokenCount monotonically (PC-tokenCount-monotone + PC-allBlockIds-append): row #15
- **n/a (declaration / construct-empty)**: 3 sites (#1 `state/types.ts:25-29, 66`; #4 `state/utils.ts:133`; #7 `state/persistence.ts:17`)

Total: 28 sites classified (16 + 9 + 3 = 28).

## Spot-Check Status

3 random REQUIRES-PRESERVATION rows were independently verified against
actual source code — see `task-0d-spot-check.md`.
