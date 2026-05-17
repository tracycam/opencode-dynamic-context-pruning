import assert from "node:assert/strict"
import test from "node:test"
import {
    BudgetExceeded,
    enforceBudgets,
    type CompressionBlock,
} from "../lib/state"
import { createPruneMessagesState } from "../lib/state/utils"

function block(overrides: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 100,
        summaryTokens: 10,
        durationMs: 0,
        mode: "range",
        topic: "topic",
        batchTopic: "topic",
        startId: "m0001",
        endId: "m0001",
        anchorMessageId: "msg-a",
        compressMessageId: "msg-compress",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["msg-a"],
        directToolIds: [],
        effectiveMessageIds: ["msg-a"],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "summary",
        ...overrides,
    }
}

test("budget enforcement passes compact small state", () => {
    const state = createPruneMessagesState()
    const draftBlock = block()
    state.blocksById.set(draftBlock.blockId, draftBlock)

    assert.deepEqual(enforceBudgets(state, { draftBlock }), { ok: true, breaches: [] })
})

test("strict budget enforcement throws BudgetExceeded", () => {
    const previous = process.env.OPENCODE_DCP_BUDGET_STRICT
    process.env.OPENCODE_DCP_BUDGET_STRICT = "1"
    try {
        const state = createPruneMessagesState()
        for (let blockId = 1; blockId <= 513; blockId++) {
            state.blocksById.set(blockId, block({ blockId }))
        }

        assert.throws(
            () => enforceBudgets(state),
            (error) =>
                error instanceof BudgetExceeded &&
                error.breaches.some((breach) => breach.budget === "maxBlocksPerSession"),
        )
    } finally {
        if (previous === undefined) {
            delete process.env.OPENCODE_DCP_BUDGET_STRICT
        } else {
            process.env.OPENCODE_DCP_BUDGET_STRICT = previous
        }
    }
})

test("production budget enforcement logs and continues", () => {
    const previous = process.env.OPENCODE_DCP_BUDGET_STRICT
    delete process.env.OPENCODE_DCP_BUDGET_STRICT
    try {
        const state = createPruneMessagesState()
        const draftBlock = block({ summary: "x".repeat(132 * 1024) })

        const result = enforceBudgets(state, { draftBlock })

        assert.equal(result.ok, false)
        assert.ok(result.breaches.some((breach) => breach.budget === "maxStoredBlockBytes"))
    } finally {
        if (previous !== undefined) {
            process.env.OPENCODE_DCP_BUDGET_STRICT = previous
        }
    }
})

test("rollup ratio budget only applies after 32KiB before size", () => {
    const state = createPruneMessagesState()
    const first = block({ blockId: 1, summary: "a".repeat(20 * 1024) })
    const second = block({ blockId: 2, summary: "b".repeat(20 * 1024) })
    const draftBlock = block({ blockId: 3, summary: "c".repeat(33 * 1024) })

    const result = enforceBudgets(state, {
        draftBlock,
        consumedBlocks: new Map([
            [first.blockId, first],
            [second.blockId, second],
        ]),
    })

    assert.equal(result.ok, false)
    assert.ok(
        result.breaches.some((breach) => breach.budget === "maxRollupAfterBeforeRatio"),
    )
})
