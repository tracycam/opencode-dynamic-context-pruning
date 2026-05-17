# Spot-Check Verification — T0d byMessageId Consumer Audit

This file verifies 3 randomly selected REQUIRES-PRESERVATION rows from
`task-0d-bymessageid-consumers.md` against the actual source code in
`lib/`. Each spot-check quotes the exact lines and confirms that the field
access pattern + verdict + named preservation contract correctly match
the source.

## Random Selection

```
python3 -c "
import random; random.seed(42)
rows = ['#3 utils.ts:69', '#5 utils.ts:157-189', '#8 persistence.ts:338-340',
        '#9 notification.ts:258-262', '#15 compress/state.ts:334-352',
        '#17 compress/state.ts:374-385', '#19 decompress.ts:88-91',
        '#22 recompress.ts:193-198', '#28 sync.ts:107-114']
print(random.sample(rows, 3))
"
```

Result: rows **#5**, **#3**, **#17**.

---

## Spot-Check 1 — Row #3: `lib/state/utils.ts:69` (`serializePruneMessagesState`)

**Audit claim:** read, full entry (`tokenCount`, `allBlockIds`, `activeBlockIds`),
`allBlockIds` required = YES, verdict = REQUIRES-PRESERVATION, contract =
PC-persistence-roundtrip.

**Source verification:**

```ts
// lib/state/utils.ts:48-76 (function serializePruneMessagesState)
export function serializePruneMessagesState(
    messagesState: PruneMessagesState,
): PersistedPruneMessagesState {
    const blocksById: Record<string, CompressionBlock> = {}
    for (const [blockId, block] of messagesState.blocksById.entries()) {
        ...
    }

    return {
        byMessageId: Object.fromEntries(messagesState.byMessageId),  // ← line 69
        blocksById,
        activeBlockIds: Array.from(messagesState.activeBlockIds),
        activeByAnchorMessageId: Object.fromEntries(messagesState.activeByAnchorMessageId),
        nextBlockId: messagesState.nextBlockId,
        nextRunId: messagesState.nextRunId,
    }
}
```

`Object.fromEntries(messagesState.byMessageId)` writes the FULL entry to
disk — TypeScript inference for `PrunedMessageEntry` includes all three
fields (`tokenCount`, `allBlockIds`, `activeBlockIds`), and the disk
schema in `lib/state/persistence.ts:17` and `lib/state/utils.ts:30`
matches: `byMessageId: Record<string, PrunedMessageEntry>`.

Since serialization is reachable from `saveSessionState` on every persist,
and `loadPruneMessagesState` (row #5) reads the same fields back, this
endpoint genuinely needs the rebuild to retain all three fields.

**Verdict confirmed:** REQUIRES-PRESERVATION via PC-persistence-roundtrip.
The contract correctly references the round-trip pair (`serialize` ↔ `load`)
and T1/T14 obligations are well-formed.

---

## Spot-Check 2 — Row #5: `lib/state/utils.ts:157-189` (`loadPruneMessagesState`)

**Audit claim:** mutate (write), full entry, `allBlockIds` required = YES,
verdict = REQUIRES-PRESERVATION, contract = PC-persistence-roundtrip.

**Source verification:**

```ts
// lib/state/utils.ts:157-189 (relevant slice of loadPruneMessagesState)
if (persisted.byMessageId && typeof persisted.byMessageId === "object") {
    for (const [messageId, entry] of Object.entries(persisted.byMessageId)) {
        if (!entry || typeof entry !== "object") {
            continue
        }

        const tokenCount = typeof entry.tokenCount === "number" ? entry.tokenCount : 0
        const allBlockIds = Array.isArray(entry.allBlockIds)
            ? [
                  ...new Set(
                      entry.allBlockIds.filter(
                          (id): id is number => Number.isInteger(id) && id > 0,
                      ),
                  ),
              ]
            : []
        const activeBlockIds = Array.isArray(entry.activeBlockIds)
            ? [
                  ...new Set(
                      entry.activeBlockIds.filter(
                          (id): id is number => Number.isInteger(id) && id > 0,
                      ),
                  ),
              ]
            : []

        state.byMessageId.set(messageId, {
            tokenCount,
            allBlockIds,
            activeBlockIds,
        })
    }
}
```

The load path explicitly reconstructs all three fields, parsing/sanitizing
each:
- `tokenCount` defaults to `0` when missing → critically depends on
  serialize having written the true value (PC-tokenCount).
- `allBlockIds` is filtered to positive integers and deduped.
- `activeBlockIds` is filtered identically and stored verbatim — note
  that `loadPruneMessagesState` does NOT intersect with the loaded
  `activeBlockIds` set here; `syncCompressionBlocks` (row #28) does that
  intersection on the next sync.

This confirms the verdict: this site MUTATES (writes) byMessageId from
persisted state, with `allBlockIds` required as the seed for the
post-load sync intersection.

**Verdict confirmed:** REQUIRES-PRESERVATION via PC-persistence-roundtrip.
Field list (`tokenCount`, `allBlockIds`, `activeBlockIds`) matches.
T1's rebuild must be idempotent over this load path — running rebuild
immediately after load must not change the result.

---

## Spot-Check 3 — Row #17: `lib/compress/state.ts:374-385` (rollup compressedTokens accounting)

**Audit claim:** read, `activeBlockIds.length` + `tokenCount`,
`allBlockIds` required = NO, verdict = REQUIRES-PRESERVATION, contract =
PC-tokenCount (drives `compressedTokens` → `state.stats.totalPruneTokens`).

**Source verification:**

```ts
// lib/compress/state.ts:371-393 (post-mutate accounting block)
    let compressedTokens = 0
    const newlyCompressedMessageIds: string[] = []
    for (const messageId of effectiveMessageIds) {
        const entry = messagesState.byMessageId.get(messageId)              // ← line 374
        if (!entry) {
            continue
        }

        const isNowActive = entry.activeBlockIds.length > 0                // ← line 379
        const wasActive = initiallyActiveMessages.has(messageId)

        if (isNowActive && !wasActive) {
            compressedTokens += entry.tokenCount                            // ← line 383
            newlyCompressedMessageIds.push(messageId)
        }
    }
```

This loop tallies `compressedTokens` (used immediately below for
`state.stats.pruneTokenCounter += compressedTokens` at line 416 and
`state.stats.totalPruneTokens += state.stats.pruneTokenCounter` at line
417). The per-message `entry.tokenCount` is the ONLY source of truth for
how many tokens this newly-compressed message contributes.

If T1's rebuild zeros out `tokenCount` for an existing entry whose
messageId still appears in active blocks, this `compressedTokens`
counter underestimates savings → `totalPruneTokens` (the headline
stat shown to users) silently regresses.

The field-access claim matches: this is a pure READ (no writes to
byMessageId in this slice — writes happened earlier at lines 334-369).
The `allBlockIds` field is NOT consulted here — only `activeBlockIds.length`
as a boolean test and `tokenCount` as the accumulator.

**Verdict confirmed:** REQUIRES-PRESERVATION via PC-tokenCount.
The contract correctly anchors this consumer to the per-message
`tokenCount` invariant T1's rebuild must preserve.

---

## Summary

All 3 randomly-selected REQUIRES-PRESERVATION rows verified against
actual source. Field signatures, mutate-vs-read classification,
`allBlockIds`-required column, and named preservation contracts all
align with the code. The audit table is faithful.
