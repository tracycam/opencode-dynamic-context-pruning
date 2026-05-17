import assert from "node:assert/strict"
import test from "node:test"

import { RebaseConflict, rebasePlannedCompression } from "../lib/compress/pipeline"
import { createSessionState, type CompressionBlock, type SessionState } from "../lib/state"

function makeBlock(overrides: Partial<CompressionBlock> & { blockId: number }): CompressionBlock {
    return {
        blockId: overrides.blockId,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 100,
        summaryTokens: 50,
        durationMs: 0,
        topic: "test-block",
        startId: `msg-${overrides.blockId}`,
        endId: `msg-${overrides.blockId}`,
        anchorMessageId: `msg-${overrides.blockId}`,
        compressMessageId: `compress-${overrides.blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: 1000,
        summary: "test summary",
        ...overrides,
    }
}

function makeState(blocks: CompressionBlock[], nextBlockId: number): SessionState {
    const state = createSessionState()
    state.prune.messages.nextBlockId = nextBlockId
    for (const block of blocks) {
        state.prune.messages.blocksById.set(block.blockId, block)
        if (block.active) {
            state.prune.messages.activeBlockIds.add(block.blockId)
            state.prune.messages.activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
        }
    }
    return state
}

function makeRollupPlan(consumedBlockIds: number[]): {
    selection: { requiredBlockIds: number[] }
    consumedBlockIds: number[]
} {
    return {
        // Block-rollup mode always emits an empty requiredBlockIds list
        // (see range-utils.ts resolveBlockRollupEntry).
        selection: { requiredBlockIds: [] },
        consumedBlockIds,
    }
}

test("rebasePlannedCompression: rollup over all-active consumed blocks succeeds", () => {
    const state = makeState(
        [
            makeBlock({ blockId: 1, active: true }),
            makeBlock({ blockId: 2, active: true }),
        ],
        3,
    )
    const plan = makeRollupPlan([1, 2])

    assert.doesNotThrow(() => rebasePlannedCompression([plan], state))
})

test("rebasePlannedCompression: concurrent rollup deactivated a consumed block -> RebaseConflict", () => {
    // Scenario: rollup-A wants to consume b1, b2.
    // A concurrent rollup-B has already been committed (assigned blockId 3),
    // deactivating b2. The reloaded latestState reflects that, so the rebase
    // of rollup-A (currentBlockId = nextBlockId + 0 = 4) must reject.
    const state = makeState(
        [
            makeBlock({ blockId: 1, active: true }),
            makeBlock({ blockId: 2, active: false, deactivatedByBlockId: 3 }),
        ],
        4,
    )
    const plan = makeRollupPlan([1, 2])

    assert.throws(
        () => rebasePlannedCompression([plan], state),
        (err: unknown) =>
            err instanceof RebaseConflict &&
            /b2/.test(err.message) &&
            !/b1/.test(err.message),
    )
})

test("rebasePlannedCompression: block-rollup mode with empty requiredBlockIds still detects inactive consumed block (T4 gap)", () => {
    // T4 extended the rebase check to walk consumedBlockIds.
    // In block-rollup mode requiredBlockIds is always [] (see range-utils.ts:166),
    // so the previous implementation that only walked requiredBlockIds would
    // silently let this conflict through.
    const state = makeState(
        [makeBlock({ blockId: 1, active: false, deactivatedByBlockId: 2 })],
        3,
    )
    const plan = makeRollupPlan([1])

    // Sanity check: the plan really is in block-rollup mode (no required blocks).
    assert.deepStrictEqual(plan.selection.requiredBlockIds, [])

    assert.throws(
        () => rebasePlannedCompression([plan], state),
        (err: unknown) => err instanceof RebaseConflict && /b1/.test(err.message),
    )
})

test("rebasePlannedCompression: self-deactivation (deactivatedByBlockId === preview blockId) is not a conflict", () => {
    // Only EARLIER deactivations matter. If the consumed block was deactivated
    // by this very rollup (i.e. by the preview blockId we'd assign here),
    // that is by definition not a concurrent conflict and rebase must succeed.
    // nextBlockId = 5 -> firstPreviewBlockId = 5 -> currentBlockId(index 0) = 5.
    const state = makeState(
        [makeBlock({ blockId: 1, active: false, deactivatedByBlockId: 5 })],
        5,
    )
    const plan = makeRollupPlan([1])

    assert.doesNotThrow(() => rebasePlannedCompression([plan], state))
})
