import assert from "node:assert/strict"
import test from "node:test"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
    allocateRunId,
    applyCompressionState,
    reserveBlockIds,
    wrapBlockSummary,
    wrapCompressedSummary,
} from "../lib/compress/state"
import { compactPruneMessagesState } from "../lib/state/gc"
import { createSessionState } from "../lib/state"
import { serializePruneMessagesState } from "../lib/state/utils"
import type { CompressionBlock, PruneMessagesState, SessionState } from "../lib/state"
import type { SelectionResolution } from "../lib/compress/types"

const testDataHome = join(tmpdir(), `opencode-dcp-snowball-rollup-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-snowball-rollup-config-tests-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

/**
 * Seed a fully-formed active block directly into state. Mirrors what
 * applyCompressionState writes when a range compression completes, but skips
 * the wrap → render → apply pipeline so individual test cases can start from
 * a deterministic pre-rollup state.
 */
function seedActiveBlock(
    state: SessionState,
    blockId: number,
    anchorMessageId: string,
    bodyText: string,
    summaryTokens = 50,
): CompressionBlock {
    const summary = wrapBlockSummary(blockId, bodyText)
    const block: CompressionBlock = {
        blockId,
        runId: blockId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 500,
        summaryTokens,
        durationMs: 0,
        mode: "range",
        topic: `Topic ${blockId}`,
        batchTopic: `Topic ${blockId}`,
        startId: `m${String(blockId).padStart(4, "0")}`,
        endId: `m${String(blockId).padStart(4, "0")}`,
        anchorMessageId,
        compressMessageId: `compress-${blockId}`,
        compressCallId: `call-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [anchorMessageId],
        directToolIds: [],
        effectiveMessageIds: [anchorMessageId],
        effectiveToolIds: [],
        createdAt: blockId,
        summary,
    }
    state.prune.messages.blocksById.set(blockId, block)
    state.prune.messages.activeBlockIds.add(blockId)
    state.prune.messages.activeByAnchorMessageId.set(anchorMessageId, blockId)
    state.prune.messages.byMessageId.set(anchorMessageId, {
        tokenCount: 500,
        allBlockIds: [blockId],
        activeBlockIds: [blockId],
    })
    state.prune.messages.nextBlockId = Math.max(state.prune.messages.nextBlockId, blockId + 1)
    state.prune.messages.nextRunId = Math.max(state.prune.messages.nextRunId, blockId + 1)
    return block
}

/**
 * Build the SelectionResolution that resolveBlockRollupEntry produces for a
 * blockIds rollup entry: requiredBlockIds = [], messageTokenById = empty
 * (no new messages being tokenized), effective ids unioned from consumed
 * blocks.
 */
function buildRollupSelection(
    state: SessionState,
    consumedBlockIds: number[],
    anchorMessageId: string,
): SelectionResolution {
    const effectiveMessageIds = new Set<string>()
    const effectiveToolIds = new Set<string>()
    for (const id of consumedBlockIds) {
        const consumed = state.prune.messages.blocksById.get(id)
        if (!consumed) continue
        for (const msgId of consumed.effectiveMessageIds) effectiveMessageIds.add(msgId)
        for (const toolId of consumed.effectiveToolIds) effectiveToolIds.add(toolId)
    }

    return {
        startReference: {
            kind: "compressed-block",
            rawIndex: 0,
            blockId: consumedBlockIds[0],
            anchorMessageId,
        },
        endReference: {
            kind: "compressed-block",
            rawIndex: 0,
            blockId: consumedBlockIds[consumedBlockIds.length - 1],
            anchorMessageId,
        },
        messageIds: [...effectiveMessageIds],
        messageTokenById: new Map(),
        toolIds: [...effectiveToolIds],
        requiredBlockIds: [],
    }
}

/**
 * Drive one block-rollup round end-to-end: wrap → reserve id → applyCompressionState.
 * Mirrors the real range.ts pipeline for a block-rollup entry without going
 * through the locking/transaction layer.
 */
function applyBlockRollup(
    state: SessionState,
    consumedBlockIds: number[],
    modelSummary: string,
    anchorMessageId: string,
): { blockId: number; storedSummary: string; summaryTokens: number; refBlockIds: number[] } {
    const consumedBlocks = consumedBlockIds
        .map((id) => state.prune.messages.blocksById.get(id))
        .filter((b): b is CompressionBlock => b !== undefined)
        .map((b) => ({ id: b.blockId, summary: b.summary, schemaVersion: b.schemaVersion }))

    const [blockId] = reserveBlockIds(state, 1)
    if (blockId === undefined) {
        throw new Error("Failed to reserve rollup block id")
    }

    const wrapResult = wrapCompressedSummary({
        blockId,
        modelSummary,
        consumedBlocks,
        blocksById: state.prune.messages.blocksById,
        mode: "block-rollup",
    })

    const selection = buildRollupSelection(state, consumedBlockIds, anchorMessageId)
    const runId = allocateRunId(state)

    applyCompressionState(
        state,
        {
            topic: `Rollup of ${consumedBlockIds.join(",")}`,
            batchTopic: `Rollup of ${consumedBlockIds.join(",")}`,
            startId: `b${consumedBlockIds[0]}`,
            endId: `b${consumedBlockIds[consumedBlockIds.length - 1]}`,
            mode: "range",
            runId,
            compressMessageId: `compress-msg-${blockId}`,
            compressCallId: `compress-call-${blockId}`,
            summaryTokens: wrapResult.draftBlock.summaryTokens,
            refBlockIds: wrapResult.refBlockIds,
        },
        selection,
        anchorMessageId,
        blockId,
        wrapResult.storedSummary,
        consumedBlockIds,
    )

    return {
        blockId,
        storedSummary: wrapResult.storedSummary,
        summaryTokens: wrapResult.draftBlock.summaryTokens,
        refBlockIds: wrapResult.refBlockIds,
    }
}

function serializedSize(messagesState: PruneMessagesState): number {
    return JSON.stringify(serializePruneMessagesState(messagesState)).length
}

test("Test 1: single block-rollup squash returns refBlockIds=[] AND summaryTokens>0", () => {
    const state = createSessionState()
    state.sessionId = "ses_rollup_t1"

    seedActiveBlock(state, 1, "msg-1", "alpha findings about subsystem one")
    seedActiveBlock(state, 2, "msg-2", "beta hypothesis on cache layer behavior")
    seedActiveBlock(state, 3, "msg-3", "gamma confirmation from rerun of benchmark")

    const consumedBlocks = [1, 2, 3].map((id) => {
        const b = state.prune.messages.blocksById.get(id)
        assert.ok(b, `seed block ${id} must exist`)
        return { id: b.blockId, summary: b.summary, schemaVersion: b.schemaVersion }
    })

    const result = wrapCompressedSummary({
        blockId: 4,
        modelSummary:
            "Consolidated rollup summary covering alpha, beta, and gamma findings with no DAG children retained.",
        consumedBlocks,
        blocksById: state.prune.messages.blocksById,
        mode: "block-rollup",
    })

    // Squash invariant: block-rollup MUST NOT populate refBlockIds. Consumed
    // children become unreachable via active roots and are dropped by
    // compactPruneMessagesState; populating refBlockIds would keep them alive
    // forever, reproducing the snowball bug.
    assert.equal(
        result.refBlockIds.length,
        0,
        `block-rollup refBlockIds must be empty (squash); got ${JSON.stringify(result.refBlockIds)}`,
    )
    assert.equal(
        result.draftBlock.refBlockIds.length,
        0,
        `block-rollup draftBlock.refBlockIds must be empty (squash); got ${JSON.stringify(result.draftBlock.refBlockIds)}`,
    )

    // T3 bug fix: summaryTokens used to be hardcoded to 0 in the block-rollup
    // branch, which broke stats accounting and rollup-savings calculations.
    // The fix is countTokens(storedSummary) inline (no DAG children to
    // recursively render for a squash rollup).
    assert.ok(
        result.draftBlock.summaryTokens > 0,
        `block-rollup draftBlock.summaryTokens must be > 0 after T3 fix; got ${result.draftBlock.summaryTokens}`,
    )
    assert.equal(
        result.draftBlock.schemaVersion,
        2,
        "block-rollup draftBlock.schemaVersion must be 2 (refBlockIds-aware persistence)",
    )
})

test("Test 2: after applyCompressionState + compact, only the rollup block survives", () => {
    const state = createSessionState()
    state.sessionId = "ses_rollup_t2"

    seedActiveBlock(state, 1, "msg-1", "alpha body")
    seedActiveBlock(state, 2, "msg-2", "beta body")
    seedActiveBlock(state, 3, "msg-3", "gamma body")

    const { blockId: rollupId } = applyBlockRollup(
        state,
        [1, 2, 3],
        "Consolidated rollup summary for alpha, beta, gamma.",
        "msg-1",
    )
    assert.equal(rollupId, 4, "expected reserved rollup id to be 4")

    // Confirm pre-compact state: rollup active, consumed blocks deactivated
    // but still in blocksById (compact has not run yet).
    assert.ok(state.prune.messages.activeBlockIds.has(4))
    assert.ok(!state.prune.messages.activeBlockIds.has(1))
    assert.ok(!state.prune.messages.activeBlockIds.has(2))
    assert.ok(!state.prune.messages.activeBlockIds.has(3))
    assert.equal(state.prune.messages.blocksById.size, 4)

    const compacted = compactPruneMessagesState(state.prune.messages)

    // Reachability GC drops b1, b2, b3 — they have no active root reaching
    // them (refBlockIds=[] on b4 by squash invariant) and they are not
    // deactivatedByUser GC roots.
    assert.equal(
        compacted.blocksById.size,
        1,
        `expected only the rollup block to survive compact; survivors=${[...compacted.blocksById.keys()].join(",")}`,
    )
    assert.ok(compacted.blocksById.has(4), "rollup block b4 must survive compact")
    assert.ok(!compacted.blocksById.has(1), "consumed b1 must be dropped")
    assert.ok(!compacted.blocksById.has(2), "consumed b2 must be dropped")
    assert.ok(!compacted.blocksById.has(3), "consumed b3 must be dropped")
})

test("Test 3: user-decompress on rollup keeps it as GC root; consumed children stay absent", () => {
    const state = createSessionState()
    state.sessionId = "ses_rollup_t3"

    seedActiveBlock(state, 1, "msg-1", "alpha body")
    seedActiveBlock(state, 2, "msg-2", "beta body")
    seedActiveBlock(state, 3, "msg-3", "gamma body")

    applyBlockRollup(state, [1, 2, 3], "Consolidated rollup.", "msg-1")

    // First compact: b1-b3 dropped, b4 active (mirrors Test 2 result).
    state.prune.messages = compactPruneMessagesState(state.prune.messages)
    assert.equal(state.prune.messages.blocksById.size, 1)

    // Simulate /dcp decompress on b4: deactivatedByUser=true, active=false.
    const b4 = state.prune.messages.blocksById.get(4)
    assert.ok(b4, "rollup b4 must exist after first compact")
    b4.deactivatedByUser = true
    b4.active = false
    state.prune.messages.activeBlockIds.delete(4)

    const compacted = compactPruneMessagesState(state.prune.messages)

    // deactivatedByUser blocks are GC roots — b4 stays so /dcp recompress
    // can flip it back. b1-b3 were already absent and stay absent.
    assert.equal(
        compacted.blocksById.size,
        1,
        `expected only b4 retained as deactivatedByUser root; survivors=${[...compacted.blocksById.keys()].join(",")}`,
    )
    assert.ok(compacted.blocksById.has(4), "b4 must be retained as deactivatedByUser root")
    assert.ok(!compacted.blocksById.has(1), "b1 must remain absent")
    assert.ok(!compacted.blocksById.has(2), "b2 must remain absent")
    assert.ok(!compacted.blocksById.has(3), "b3 must remain absent")
    const retainedB4 = compacted.blocksById.get(4)
    assert.ok(retainedB4)
    assert.equal(retainedB4.deactivatedByUser, true)
    assert.equal(retainedB4.active, false)
})

test("Test 4: subsequent rollup consuming a user-decompressed block overrides decompression intent", () => {
    const state = createSessionState()
    state.sessionId = "ses_rollup_t4"

    seedActiveBlock(state, 1, "msg-1", "alpha body")
    seedActiveBlock(state, 2, "msg-2", "beta body")
    seedActiveBlock(state, 3, "msg-3", "gamma body")

    applyBlockRollup(state, [1, 2, 3], "First rollup.", "msg-1")
    state.prune.messages = compactPruneMessagesState(state.prune.messages)

    // User-decompress b4 (mirrors Test 3 setup).
    const b4 = state.prune.messages.blocksById.get(4)
    assert.ok(b4)
    b4.deactivatedByUser = true
    b4.active = false
    state.prune.messages.activeBlockIds.delete(4)

    // Restore b4 to active so the new rollup can consume it. This mirrors the
    // production flow where /dcp recompress sets active=true and
    // deactivatedByUser=false before any new rollup runs; without it, the
    // public block-rollup tool would reject b4 as inactive (range-utils
    // validation). For this lower-level test we restore active=true
    // directly but KEEP deactivatedByUser=true to verify applyCompressionState
    // clears it when the block is re-consumed.
    b4.active = true
    state.prune.messages.activeBlockIds.add(4)

    const { blockId: rollupId } = applyBlockRollup(
        state,
        [4],
        "Second rollup absorbing b4 contents.",
        "msg-1",
    )
    assert.equal(rollupId, 5, "expected new rollup id to be 5")

    // applyCompressionState must reset deactivatedByUser=false on consumed
    // blocks: the new rollup overrides the prior decompression intent, so b4
    // should no longer be retained as a deactivatedByUser GC root.
    const b4PostRollup = state.prune.messages.blocksById.get(4)
    assert.ok(b4PostRollup)
    assert.equal(
        b4PostRollup.deactivatedByUser,
        false,
        "consumed block deactivatedByUser must be cleared by new rollup (override)",
    )
    assert.equal(b4PostRollup.active, false)
    assert.equal(b4PostRollup.deactivatedByBlockId, 5)

    const compacted = compactPruneMessagesState(state.prune.messages)
    assert.equal(
        compacted.blocksById.size,
        1,
        `chain should collapse to only b5; survivors=${[...compacted.blocksById.keys()].join(",")}`,
    )
    assert.ok(compacted.blocksById.has(5), "b5 must survive compact")
    assert.ok(!compacted.blocksById.has(4), "b4 must be dropped (deactivatedByUser cleared)")
})

test("Test 5: 10 sequential rollups stay bounded — size ≤ 1.5× first-rollup size after compact", () => {
    const state = createSessionState()
    state.sessionId = "ses_rollup_t5"

    // Seed enough active blocks to give the first rollup something to chew on.
    // Each round consumes the previous rollup so the chain length is what
    // matters; we use 3 seed blocks so the first rollup is a meaningful 3→1
    // squash, not a trivial 1→1.
    for (let i = 1; i <= 3; i++) {
        seedActiveBlock(state, i, `msg-${i}`, `seed body for block ${i} `.repeat(20), 200)
    }

    let currentActiveIds: number[] = [1, 2, 3]
    let firstRollupSize = 0
    let finalRollupId = 0

    for (let round = 1; round <= 10; round++) {
        const summary =
            `Round ${round} consolidated rollup body covering subsystem ${round}. ` +
            `Each rollup absorbs the prior compressed block(s) without retaining DAG children. `.repeat(3)

        const { blockId: rollupId } = applyBlockRollup(state, currentActiveIds, summary, "msg-1")
        finalRollupId = rollupId

        // Compact between rounds so subsequent rounds see a GC'd state — this
        // is the realistic snowball scenario where serialize-time GC runs.
        state.prune.messages = compactPruneMessagesState(state.prune.messages)

        if (round === 1) {
            firstRollupSize = serializedSize(state.prune.messages)
            assert.ok(firstRollupSize > 0, "first rollup size must be measurable")
        }

        // Next round consumes only this round's rollup output.
        currentActiveIds = [rollupId]
    }

    // After 10 rollups + compacts, blocksById should contain at most the
    // active newest rollup plus optionally one deactivatedByUser root (none
    // in this test since we never decompressed). The strict expectation is
    // size === 1; we allow ≤ 2 per the plan's bound spec.
    assert.ok(
        state.prune.messages.blocksById.size <= 2,
        `expected blocksById.size ≤ 2 after 10 rollups; got ${state.prune.messages.blocksById.size}, survivors=${[...state.prune.messages.blocksById.keys()].join(",")}`,
    )
    assert.ok(
        state.prune.messages.blocksById.has(finalRollupId),
        `final rollup block ${finalRollupId} must survive`,
    )

    const finalSize = serializedSize(state.prune.messages)
    const ratio = finalSize / firstRollupSize
    assert.ok(
        finalSize <= firstRollupSize * 1.5,
        `snowball bound violated: finalSize=${finalSize}, firstRollupSize=${firstRollupSize}, ratio=${ratio.toFixed(3)} must be ≤ 1.5`,
    )
})
