/**
 * T29: byMessageId consumer property invariants (T14 coverage).
 *
 * One property assertion per canonical consumer of
 * `state.prune.messages.byMessageId`, all annotated in the source with the
 * comment marker `byMessageId: rebuilt by lib/state/gc.ts`. Each test builds a
 * fabricated state, runs `compactPruneMessagesState` (or
 * serialize/load round-trip), and asserts the consumer's expected invariant
 * still holds after the rebuild.
 *
 * Preservation contracts under test (from T0d audit):
 *   PC-tokenCount           — tokenCount must survive compact verbatim
 *   PC-allBlockIds-completeness — allBlockIds is filtered to live block set
 *   PC-activeBlockIds-derived  — activeBlockIds = allBlockIds ∩ live active
 *   PC-no-drop-active       — never delete entries with activeBlockIds.length > 0
 *   PC-persistence-roundtrip — serialize→load→rebuild is idempotent
 *   PC-sync-rebuild-composition — gc.ts composes with messages/sync.ts:107-114
 *
 * `summarySavingsTokens` is per-CompressionBlock, NOT per-PrunedMessageEntry,
 * so it is intentionally NOT part of the byMessageId invariants.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { compactPruneMessagesState } from "../lib/state/gc"
import { loadPruneMessagesState, serializePruneMessagesState } from "../lib/state/utils"
import type {
    CompressionBlock,
    PrunedMessageEntry,
    PruneMessagesState,
} from "../lib/state/types"

function makeBlock(overrides: Partial<CompressionBlock> & { blockId: number }): CompressionBlock {
    const id = overrides.blockId
    return {
        blockId: id,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 100,
        summaryTokens: 10,
        durationMs: 0,
        mode: "range",
        topic: `block-${id}`,
        batchTopic: `block-${id}`,
        startId: `m${String(id).padStart(4, "0")}`,
        endId: `m${String(id).padStart(4, "0")}`,
        anchorMessageId: `msg-${id}`,
        compressMessageId: `compress-${id}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [`msg-${id}`],
        directToolIds: [],
        effectiveMessageIds: [`msg-${id}`],
        effectiveToolIds: [],
        createdAt: id,
        summary: `summary-${id}`,
        ...overrides,
    }
}

function makeState(blocks: CompressionBlock[] = []): PruneMessagesState {
    const blocksById = new Map<number, CompressionBlock>()
    const activeBlockIds = new Set<number>()
    const activeByAnchorMessageId = new Map<string, number>()
    for (const block of blocks) {
        blocksById.set(block.blockId, block)
        if (block.active) {
            activeBlockIds.add(block.blockId)
            if (block.anchorMessageId) {
                activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
            }
        }
    }
    const maxId = blocks.length > 0 ? Math.max(...blocks.map((b) => b.blockId)) : 0
    return {
        byMessageId: new Map<string, PrunedMessageEntry>(),
        blocksById,
        activeBlockIds,
        activeByAnchorMessageId,
        nextBlockId: maxId + 1,
        nextRunId: 1,
    }
}

function setEntry(
    state: PruneMessagesState,
    messageId: string,
    tokenCount: number,
    allBlockIds: number[],
    activeBlockIds: number[],
): void {
    state.byMessageId.set(messageId, { tokenCount, allBlockIds, activeBlockIds })
}

// =============================================================================
// Consumer 1: lib/state/coverage.ts:41
// Read pattern: `const entry = byMessageId.get(message.info.id); isUntracked = !entry || entry.activeBlockIds.length === 0`
// Invariant: after compact, entry.activeBlockIds.length === count of live
// active blocks anchored at messageId. A message covered by a live active block
// must be classified as TRACKED (not untracked) by the coverage scanner.
// =============================================================================
test("consumer 1 (coverage.ts): activeBlockIds.length equals live-active block coverage post-compact", () => {
    const blockAlive = makeBlock({
        blockId: 1,
        active: true,
        effectiveMessageIds: ["msg-1", "msg-shared"],
    })
    const blockDead = makeBlock({
        blockId: 9,
        active: false,
        effectiveMessageIds: ["msg-dead"],
    })
    const state = makeState([blockAlive, blockDead])
    setEntry(state, "msg-1", 100, [1], [1])
    setEntry(state, "msg-shared", 50, [1], [1])
    setEntry(state, "msg-dead", 30, [9], []) // dead block, already deactivated

    const compacted = compactPruneMessagesState(state)

    // PC-activeBlockIds-derived: msg-1 and msg-shared have exactly the live
    // active block (b1) and are classified as tracked.
    const entry1 = compacted.byMessageId.get("msg-1")
    const entryShared = compacted.byMessageId.get("msg-shared")
    assert.ok(entry1, "msg-1 entry must survive compact")
    assert.ok(entryShared, "msg-shared entry must survive compact")
    assert.deepEqual(entry1.activeBlockIds, [1])
    assert.deepEqual(entryShared.activeBlockIds, [1])

    // Read pattern from coverage.ts mirrored verbatim.
    const isUntracked1 = !entry1 || entry1.activeBlockIds.length === 0
    const isUntrackedShared = !entryShared || entryShared.activeBlockIds.length === 0
    assert.equal(isUntracked1, false, "msg-1 anchored by live active block → tracked")
    assert.equal(isUntrackedShared, false, "msg-shared anchored by live active block → tracked")

    // Dead block was GC'd; msg-dead has no live blocks but tokenCount > 0 keeps
    // the entry around with empty arrays → coverage sees it as UNTRACKED.
    const entryDead = compacted.byMessageId.get("msg-dead")
    assert.ok(entryDead, "msg-dead entry kept (tokenCount > 0)")
    assert.deepEqual(entryDead.allBlockIds, [], "dead block filtered out of allBlockIds")
    const isUntrackedDead = !entryDead || entryDead.activeBlockIds.length === 0
    assert.equal(isUntrackedDead, true, "msg-dead has no live active block → untracked")
})

// =============================================================================
// Consumer 2: lib/messages/sync.ts:107
// Read/write pattern: rebuilds entry.allBlockIds (filter Number.isInteger >0,
// unique) and entry.activeBlockIds (intersection with messagesState.activeBlockIds);
// tokenCount untouched.
// Invariant: after compact, NO orphan entries exist — every blockId referenced
// from byMessageId points at a block that exists in blocksById, and every
// activeBlockId is in messagesState.activeBlockIds.
// =============================================================================
test("consumer 2 (sync.ts): compact composes with sync — no orphan block references in byMessageId", () => {
    const b1 = makeBlock({ blockId: 1, active: true, effectiveMessageIds: ["msg-a"] })
    const b2 = makeBlock({ blockId: 2, active: false, effectiveMessageIds: ["msg-b"], refBlockIds: [] })
    const b3 = makeBlock({ blockId: 3, active: false, effectiveMessageIds: ["msg-c"], refBlockIds: [] })
    const state = makeState([b1, b2, b3])
    // entry references all three blocks plus a synthetic stale id (777) which
    // simulates a partial-rebuild artifact sync would normally sanitize.
    setEntry(state, "msg-a", 40, [1, 2, 777], [1])
    setEntry(state, "msg-b", 25, [2, 3, 999], [])
    setEntry(state, "msg-c", 0, [3], []) // will drop: tokenCount=0, dead block

    const compacted = compactPruneMessagesState(state)

    for (const [messageId, entry] of compacted.byMessageId) {
        // PC-allBlockIds-completeness: every referenced block must exist
        // in the rebuilt blocksById (no orphan ids survive).
        for (const blockId of entry.allBlockIds) {
            assert.ok(
                compacted.blocksById.has(blockId),
                `entry ${messageId}.allBlockIds[${blockId}] must exist in blocksById`,
            )
        }
        // PC-activeBlockIds-derived: every active id must be in the rebuilt
        // top-level active set.
        for (const blockId of entry.activeBlockIds) {
            assert.ok(
                compacted.activeBlockIds.has(blockId),
                `entry ${messageId}.activeBlockIds[${blockId}] must be in state.activeBlockIds`,
            )
        }
    }

    // Specifically: msg-a's stale id 777 was dropped; b1 is preserved.
    assert.deepEqual(compacted.byMessageId.get("msg-a")?.allBlockIds, [1])
    assert.deepEqual(compacted.byMessageId.get("msg-a")?.activeBlockIds, [1])
})

// =============================================================================
// Consumer 3: lib/commands/decompress.ts:88
// Read pattern: deactivateCompressionBlock filters out the blockId from
// entry.activeBlockIds (block stays in entry.allBlockIds). The block survives
// compact because gc.ts treats deactivatedByUser blocks as roots.
// Invariant: deactivatedByUser block must NOT be dropped from byMessageId
// or blocksById after compact.
// =============================================================================
test("consumer 3 (decompress.ts): deactivatedByUser block survives compact in allBlockIds", () => {
    const liveBlock = makeBlock({ blockId: 1, active: true, effectiveMessageIds: ["msg-1"] })
    const userDeactivated = makeBlock({
        blockId: 2,
        active: false,
        deactivatedByUser: true,
        effectiveMessageIds: ["msg-2"],
    })
    const state = makeState([liveBlock, userDeactivated])
    setEntry(state, "msg-1", 100, [1], [1])
    // After decompress: block 2 removed from activeBlockIds but stays in allBlockIds.
    setEntry(state, "msg-2", 80, [2], [])

    const compacted = compactPruneMessagesState(state)

    // PC-no-drop-active does not apply here (activeBlockIds is empty), but
    // gc.ts keeps deactivatedByUser blocks as roots — so b2 stays AND the
    // entry stays (tokenCount > 0 prevents drop).
    assert.ok(compacted.blocksById.has(2), "deactivatedByUser block must survive compact")
    assert.equal(compacted.blocksById.get(2)?.deactivatedByUser, true)
    assert.equal(compacted.blocksById.get(2)?.active, false)

    const entry = compacted.byMessageId.get("msg-2")
    assert.ok(entry, "msg-2 entry must survive (deactivated block still reachable)")
    assert.deepEqual(entry.allBlockIds, [2], "deactivatedByUser block remains in allBlockIds")
    assert.deepEqual(entry.activeBlockIds, [], "decompress already removed it from activeBlockIds")
    assert.equal(entry.tokenCount, 80, "PC-tokenCount preserves the original token count")
})

// =============================================================================
// Consumer 4: lib/commands/recompress.ts:44
// Write pattern: recompress flips block.deactivatedByUser=false, sets
// active=true, adds blockId back to activeBlockIds; syncCompressionBlocks
// then rederives entry.activeBlockIds.
// Invariant: after recompress + compact, block.deactivatedByUser=false AND
// block.blockId ∈ state.activeBlockIds AND entry.activeBlockIds includes it.
// =============================================================================
test("consumer 4 (recompress.ts): reactivated block lands in activeBlockIds for covered entries", () => {
    // Start with a previously-deactivated-by-user block, then mimic recompress.
    const reactivated = makeBlock({
        blockId: 1,
        active: true,             // recompress just flipped this
        deactivatedByUser: false, // recompress reset this flag
        effectiveMessageIds: ["msg-1", "msg-2"],
    })
    const state = makeState([reactivated])
    // Sync would have rebuilt these from allBlockIds ∩ activeBlockIds.
    setEntry(state, "msg-1", 100, [1], [1])
    setEntry(state, "msg-2", 50, [1], [1])

    const compacted = compactPruneMessagesState(state)

    const block = compacted.blocksById.get(1)
    assert.ok(block, "recompressed block must remain in blocksById")
    assert.equal(block.deactivatedByUser, false, "recompress cleared the user-deactivation flag")
    assert.equal(block.active, true, "recompress reactivated the block")
    assert.ok(
        compacted.activeBlockIds.has(1),
        "recompressed block must be in state.activeBlockIds",
    )

    for (const messageId of ["msg-1", "msg-2"]) {
        const entry = compacted.byMessageId.get(messageId)
        assert.ok(entry, `entry ${messageId} must survive`)
        assert.ok(
            entry.activeBlockIds.includes(1),
            `entry ${messageId}.activeBlockIds must include the reactivated block`,
        )
    }
})

// =============================================================================
// Consumer 5: lib/compress/state.ts:262
// Write pattern: applyCompressionState ensures, for each messageId in selection,
// an entry exists with tokenCount=max(existing,new), allBlockIds includes
// blockId, activeBlockIds includes blockId.
// Invariant: after applyCompressionState's effect + compact, byMessageId
// entries for covered messages have the new blockId in activeBlockIds.
// =============================================================================
test("consumer 5 (compress/state.ts): newly created block lands in covered entries' activeBlockIds", () => {
    // Simulate the post-applyCompressionState state directly: a new active
    // block whose effectiveMessageIds were registered in byMessageId.
    const newBlock = makeBlock({
        blockId: 7,
        active: true,
        deactivatedByUser: false,
        effectiveMessageIds: ["msg-x", "msg-y", "msg-z"],
        summary: "wrapped summary text for block 7",
    })
    const state = makeState([newBlock])
    // applyCompressionState wrote these three entries.
    setEntry(state, "msg-x", 150, [7], [7])
    setEntry(state, "msg-y", 75, [7], [7])
    setEntry(state, "msg-z", 33, [7], [7])

    const compacted = compactPruneMessagesState(state)

    // PC-no-drop-active: all entries with activeBlockIds.length > 0 survive.
    for (const messageId of ["msg-x", "msg-y", "msg-z"]) {
        const entry = compacted.byMessageId.get(messageId)
        assert.ok(entry, `entry ${messageId} must survive (active block 7)`)
        assert.ok(
            entry.activeBlockIds.includes(7),
            `entry ${messageId}.activeBlockIds must include the new block 7`,
        )
        assert.ok(
            entry.allBlockIds.includes(7),
            `entry ${messageId}.allBlockIds must include the new block 7`,
        )
    }
    // PC-tokenCount: per-entry counts preserved verbatim.
    assert.equal(compacted.byMessageId.get("msg-x")?.tokenCount, 150)
    assert.equal(compacted.byMessageId.get("msg-y")?.tokenCount, 75)
    assert.equal(compacted.byMessageId.get("msg-z")?.tokenCount, 33)
})

// =============================================================================
// Consumer 6: lib/compress/message-utils.ts:236
// Read pattern: `pruneEntry && pruneEntry.activeBlockIds.length > 0` → soft
// skip with reason "already-compressed".
// Invariant: after compact, the same read pattern returns true ONLY for
// messages with at least one live active block.
// =============================================================================
test("consumer 6 (message-utils.ts): activeBlockIds.length > 0 reliably flags already-compressed", () => {
    const blockA = makeBlock({ blockId: 1, active: true, effectiveMessageIds: ["msg-compressed"] })
    const blockB = makeBlock({ blockId: 2, active: false, effectiveMessageIds: ["msg-decompressed"] })
    const state = makeState([blockA, blockB])
    setEntry(state, "msg-compressed", 100, [1], [1])
    setEntry(state, "msg-decompressed", 50, [], [])

    const compacted = compactPruneMessagesState(state)

    const compressedEntry = compacted.byMessageId.get("msg-compressed")
    const decompressedEntry = compacted.byMessageId.get("msg-decompressed")

    // Mirror the consumer's read pattern verbatim.
    const isAlreadyCompressed =
        !!compressedEntry && compressedEntry.activeBlockIds.length > 0
    const isNotCompressed = !decompressedEntry || decompressedEntry.activeBlockIds.length === 0

    assert.equal(isAlreadyCompressed, true, "msg-compressed → already-compressed soft-skip")
    assert.equal(isNotCompressed, true, "msg-decompressed → not soft-skipped")
})

// =============================================================================
// Consumer 7: lib/commands/stats.ts:117
// Read pattern: `sessionMessages = count of entries with activeBlockIds.length > 0`
// and reads `entry.tokenCount` for the per-message totals.
// Invariant: after compact, tokenCount is preserved verbatim (PC-tokenCount)
// and the sessionMessages count equals the expected number.
// =============================================================================
test("consumer 7 (stats.ts): tokenCount preserved verbatim; sessionMessages count is correct", () => {
    const b1 = makeBlock({ blockId: 1, active: true, effectiveMessageIds: ["msg-1"] })
    const b2 = makeBlock({ blockId: 2, active: true, effectiveMessageIds: ["msg-2"] })
    const b3 = makeBlock({ blockId: 3, active: false, effectiveMessageIds: ["msg-3"] })
    const state = makeState([b1, b2, b3])
    setEntry(state, "msg-1", 1_000, [1], [1])
    setEntry(state, "msg-2", 2_500, [2], [2])
    setEntry(state, "msg-3", 7_777, [3], []) // not active

    const compacted = compactPruneMessagesState(state)

    // PC-tokenCount: exact preservation, no rounding, no recomputation.
    assert.equal(compacted.byMessageId.get("msg-1")?.tokenCount, 1_000)
    assert.equal(compacted.byMessageId.get("msg-2")?.tokenCount, 2_500)
    assert.equal(compacted.byMessageId.get("msg-3")?.tokenCount, 7_777)

    // Mirror stats.ts:117 sessionMessages counter.
    let sessionMessages = 0
    for (const entry of compacted.byMessageId.values()) {
        if (entry.activeBlockIds.length > 0) {
            sessionMessages++
        }
    }
    assert.equal(sessionMessages, 2, "exactly two messages are covered by a live active block")
})

// =============================================================================
// Consumer 8: lib/commands/context.ts:135
// Read pattern: per-message pruned flag =
// `byMessageId.get(msg.info.id)?.activeBlockIds.length > 0`.
// Invariant: after compact, the per-message flag returns the expected boolean.
// =============================================================================
test("consumer 8 (context.ts): per-message pruned flag matches activeBlockIds.length > 0", () => {
    const liveBlock = makeBlock({
        blockId: 1,
        active: true,
        effectiveMessageIds: ["msg-pruned-a", "msg-pruned-b"],
    })
    const state = makeState([liveBlock])
    setEntry(state, "msg-pruned-a", 100, [1], [1])
    setEntry(state, "msg-pruned-b", 50, [1], [1])
    setEntry(state, "msg-not-pruned", 0, [], []) // will be dropped (all empty)

    const compacted = compactPruneMessagesState(state)

    // Mirror context.ts read pattern.
    const isPruned = (id: string) => {
        const entry = compacted.byMessageId.get(id)
        return entry !== undefined && entry.activeBlockIds.length > 0
    }

    assert.equal(isPruned("msg-pruned-a"), true)
    assert.equal(isPruned("msg-pruned-b"), true)
    assert.equal(isPruned("msg-not-pruned"), false, "dropped entry → not pruned")
    assert.equal(isPruned("msg-never-seen"), false, "absent entry → not pruned")
})

// =============================================================================
// Consumer 9: lib/messages/prune.ts:203
// Read patterns:
//   (a) `byMessageId.size === 0 && activeByAnchorMessageId.size === 0` →
//       short-circuit (skip filterCompressedRanges)
//   (b) `pruneEntry && pruneEntry.activeBlockIds.length > 0` → skip-pruned
// Invariant: after compact, both guards behave consistently with the rebuilt
// byMessageId.
// =============================================================================
test("consumer 9 (prune.ts): byMessageId.size guard + skip-pruned filter post-compact", () => {
    // Case A: nothing alive → size guards both 0 → short-circuit.
    {
        const empty = makeState([])
        const compacted = compactPruneMessagesState(empty)
        const shouldShortCircuit =
            compacted.byMessageId.size === 0 && compacted.activeByAnchorMessageId.size === 0
        assert.equal(shouldShortCircuit, true, "empty state must short-circuit")
    }

    // Case B: has compressed message → no short-circuit, skip-pruned active.
    {
        const block = makeBlock({ blockId: 1, active: true, effectiveMessageIds: ["msg-skip"] })
        const state = makeState([block])
        setEntry(state, "msg-skip", 200, [1], [1])
        setEntry(state, "msg-pass", 50, [], []) // tokenCount survives but no active blocks

        const compacted = compactPruneMessagesState(state)

        const shouldShortCircuit =
            compacted.byMessageId.size === 0 && compacted.activeByAnchorMessageId.size === 0
        assert.equal(shouldShortCircuit, false, "non-empty state must NOT short-circuit")

        // Mirror skip-pruned filter at prune.ts:262.
        const skipEntry = compacted.byMessageId.get("msg-skip")
        const passEntry = compacted.byMessageId.get("msg-pass")
        const isSkipped = !!skipEntry && skipEntry.activeBlockIds.length > 0
        const isPassed = !!passEntry && passEntry.activeBlockIds.length > 0
        assert.equal(isSkipped, true, "compressed message is skipped from render")
        assert.equal(isPassed, false, "non-compressed message passes through")
    }
})

// =============================================================================
// Consumer 10: lib/compress/protected-content.ts:49
// Read pattern: `existingCompressionEntry && existingCompressionEntry.activeBlockIds.length > 0`
// → skip protected-content collection for already-compressed messages.
// Invariant: after compact, the read pattern correctly filters already-
// compressed messages out of the protected-content build step.
// =============================================================================
test("consumer 10 (protected-content.ts): activeBlockIds.length > 0 filters already-compressed messages", () => {
    const block = makeBlock({
        blockId: 1,
        active: true,
        effectiveMessageIds: ["msg-already-compressed"],
    })
    const state = makeState([block])
    setEntry(state, "msg-already-compressed", 100, [1], [1])
    setEntry(state, "msg-still-active", 0, [], []) // will be dropped (all empty)

    const compacted = compactPruneMessagesState(state)

    // Simulate the selection loop in appendProtectedUserMessages.
    const selectionMessageIds = ["msg-already-compressed", "msg-still-active", "msg-never-seen"]
    const protectedIds: string[] = []
    for (const messageId of selectionMessageIds) {
        const entry = compacted.byMessageId.get(messageId)
        if (entry && entry.activeBlockIds.length > 0) {
            continue
        }
        protectedIds.push(messageId)
    }

    assert.deepEqual(
        protectedIds,
        ["msg-still-active", "msg-never-seen"],
        "already-compressed message filtered; other two pass to protected-content collection",
    )
})

// =============================================================================
// Consumer 11: lib/ui/notification.ts:258
// Read pattern: iterate byMessageId, collect (messageId, entry.tokenCount) for
// every entry where entry.activeBlockIds.length > 0.
// Invariant: after compact, this loop produces the exact expected map with
// preserved tokenCounts.
// =============================================================================
test("consumer 11 (notification.ts): activePrunedMessages map iteration yields (id, tokenCount) for active entries", () => {
    const b1 = makeBlock({ blockId: 1, active: true, effectiveMessageIds: ["msg-1"] })
    const b2 = makeBlock({ blockId: 2, active: true, effectiveMessageIds: ["msg-2"] })
    const b3 = makeBlock({ blockId: 3, active: false, effectiveMessageIds: ["msg-3"] })
    const state = makeState([b1, b2, b3])
    setEntry(state, "msg-1", 1_111, [1], [1])
    setEntry(state, "msg-2", 2_222, [2], [2])
    setEntry(state, "msg-3", 3_333, [3], []) // dead-block reference but tokenCount > 0

    const compacted = compactPruneMessagesState(state)

    // Mirror notification.ts:258 read pattern.
    const activePrunedMessages = new Map<string, number>()
    for (const [messageId, entry] of compacted.byMessageId) {
        if (entry.activeBlockIds.length > 0) {
            activePrunedMessages.set(messageId, entry.tokenCount)
        }
    }

    assert.equal(activePrunedMessages.size, 2, "exactly two active-pruned messages")
    assert.equal(activePrunedMessages.get("msg-1"), 1_111, "PC-tokenCount: msg-1 tokens preserved")
    assert.equal(activePrunedMessages.get("msg-2"), 2_222, "PC-tokenCount: msg-2 tokens preserved")
    assert.equal(activePrunedMessages.has("msg-3"), false, "msg-3 excluded (no active blocks)")
})

// =============================================================================
// Consumer 12: lib/state/utils.ts:23 (serializePruneMessagesState +
//                                     loadPruneMessagesState round-trip)
// Invariant: tokenCount, allBlockIds, activeBlockIds all parse back exactly
// after serialize → JSON → load (PC-persistence-roundtrip).
// Note: serialize calls compactPruneMessagesState when OPENCODE_DCP_GC !== "0",
// so the round-trip implicitly exercises the compact path.
// =============================================================================
test("consumer 12 (state/utils.ts): serialize → JSON → load round-trip preserves all 3 byMessageId fields", () => {
    const block = makeBlock({
        blockId: 1,
        active: true,
        effectiveMessageIds: ["msg-rt-a", "msg-rt-b"],
    })
    const state = makeState([block])
    setEntry(state, "msg-rt-a", 555, [1], [1])
    setEntry(state, "msg-rt-b", 999, [1], [1])

    const serialized = serializePruneMessagesState(state)
    const jsonStr = JSON.stringify(serialized)
    const reloaded = loadPruneMessagesState(JSON.parse(jsonStr))

    const a = reloaded.byMessageId.get("msg-rt-a")
    const b = reloaded.byMessageId.get("msg-rt-b")
    assert.ok(a, "msg-rt-a entry must round-trip")
    assert.ok(b, "msg-rt-b entry must round-trip")
    assert.equal(a.tokenCount, 555, "PC-tokenCount survives full round-trip")
    assert.deepEqual(a.allBlockIds, [1])
    assert.deepEqual(a.activeBlockIds, [1])
    assert.equal(b.tokenCount, 999)
    assert.deepEqual(b.allBlockIds, [1])
    assert.deepEqual(b.activeBlockIds, [1])
})

// =============================================================================
// Consumer 13: lib/state/persistence.ts:20 (PersistedPruneMessagesState schema)
// Read pattern: persisted.byMessageId is Record<string, PrunedMessageEntry> and
// loadAllSessionStats reads Object.keys(byMessageId).length as totalMessages.
// Invariant: persisted byMessageId parses through load with all 3 fields
// faithful to the serialized form, and Object.keys(...) matches the kept
// entry count from compact.
// =============================================================================
test("consumer 13 (persistence.ts): persisted byMessageId object parses with correct fields and key count", () => {
    const b1 = makeBlock({ blockId: 1, active: true, effectiveMessageIds: ["msg-p1"] })
    const b2 = makeBlock({ blockId: 2, active: true, effectiveMessageIds: ["msg-p2"] })
    const state = makeState([b1, b2])
    setEntry(state, "msg-p1", 42, [1], [1])
    setEntry(state, "msg-p2", 84, [2], [2])
    // An entry that compact MUST drop (all empty, tokenCount 0) to verify
    // the persisted key count tracks the rebuilt state, not the input.
    setEntry(state, "msg-dropped", 0, [], [])

    const serialized = serializePruneMessagesState(state)

    // PersistedPruneMessagesState.byMessageId is a Record<string, ...>;
    // loadAllSessionStats reads Object.keys(...).length.
    const persistedKeys = Object.keys(serialized.byMessageId)
    assert.equal(persistedKeys.length, 2, "compact drops the empty/zero entry before serialization")
    assert.ok(persistedKeys.includes("msg-p1"))
    assert.ok(persistedKeys.includes("msg-p2"))
    assert.equal(persistedKeys.includes("msg-dropped"), false)

    // Re-parse and assert each persisted entry has the 3 required fields.
    const reloaded = loadPruneMessagesState(JSON.parse(JSON.stringify(serialized)))
    for (const messageId of ["msg-p1", "msg-p2"]) {
        const entry = reloaded.byMessageId.get(messageId)
        assert.ok(entry, `${messageId} must reload`)
        assert.equal(typeof entry.tokenCount, "number")
        assert.ok(Array.isArray(entry.allBlockIds))
        assert.ok(Array.isArray(entry.activeBlockIds))
    }
    assert.equal(reloaded.byMessageId.get("msg-p1")?.tokenCount, 42)
    assert.equal(reloaded.byMessageId.get("msg-p2")?.tokenCount, 84)
})

// =============================================================================
// Consumer 14: lib/state/types.ts:66 (PrunedMessageEntry schema invariant)
// Invariant (structural): allBlockIds is a superset of activeBlockIds —
// activeBlockIds.length <= allBlockIds.length for every entry — and every
// activeBlockId is contained in allBlockIds. This is the type-level contract
// that all consumers implicitly depend on.
// =============================================================================
test("consumer 14 (types.ts): for every entry, activeBlockIds is a subset of allBlockIds post-compact", () => {
    const b1 = makeBlock({ blockId: 1, active: true, effectiveMessageIds: ["msg-1", "msg-2"] })
    const b2 = makeBlock({ blockId: 2, active: false, effectiveMessageIds: ["msg-2"], refBlockIds: [] })
    const b3 = makeBlock({ blockId: 3, active: true, effectiveMessageIds: ["msg-3"] })
    const state = makeState([b1, b2, b3])
    setEntry(state, "msg-1", 100, [1], [1])
    setEntry(state, "msg-2", 200, [1, 2], [1]) // 2 is dead-but-live (no, b2 has no path → dead)
    setEntry(state, "msg-3", 300, [3], [3])

    const compacted = compactPruneMessagesState(state)

    for (const [messageId, entry] of compacted.byMessageId) {
        assert.ok(
            entry.activeBlockIds.length <= entry.allBlockIds.length,
            `entry ${messageId}: activeBlockIds.length=${entry.activeBlockIds.length} must be <= allBlockIds.length=${entry.allBlockIds.length}`,
        )
        // Subset check: every active id must appear in allBlockIds.
        for (const activeId of entry.activeBlockIds) {
            assert.ok(
                entry.allBlockIds.includes(activeId),
                `entry ${messageId}: activeBlockIds[${activeId}] must be present in allBlockIds`,
            )
        }
        // Schema check: tokenCount is a number, both id arrays are number[].
        assert.equal(typeof entry.tokenCount, "number")
        assert.ok(Array.isArray(entry.allBlockIds))
        assert.ok(Array.isArray(entry.activeBlockIds))
    }
})
