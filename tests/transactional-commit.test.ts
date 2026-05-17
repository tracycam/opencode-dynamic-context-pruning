import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import { applyCompressionState, allocateRunId, reserveBlockIds } from "../lib/compress/state"
import { runCompressionStateTransaction } from "../lib/compress/pipeline"
import { createSessionState, type CompressionBlock, type SessionState } from "../lib/state"
import type { SelectionResolution } from "../lib/compress/types"

function selectionFor(
    messageId: string,
    tokenCount: number,
    requiredBlockIds: number[] = [],
): SelectionResolution {
    return {
        startReference: { kind: "message", rawIndex: 0, messageId },
        endReference: { kind: "message", rawIndex: 0, messageId },
        messageIds: [messageId],
        messageTokenById: new Map([[messageId, tokenCount]]),
        toolIds: [],
        requiredBlockIds,
    }
}

function snapshotBlock(block: CompressionBlock): CompressionBlock {
    return {
        ...block,
        refBlockIds: block.refBlockIds === undefined ? undefined : [...block.refBlockIds],
        includedBlockIds: [...block.includedBlockIds],
        consumedBlockIds: [...block.consumedBlockIds],
        parentBlockIds: [...block.parentBlockIds],
        directMessageIds: [...block.directMessageIds],
        directToolIds: [...block.directToolIds],
        effectiveMessageIds: [...block.effectiveMessageIds],
        effectiveToolIds: [...block.effectiveToolIds],
    }
}

function snapshotState(state: SessionState) {
    const messages = state.prune.messages

    return {
        stats: { ...state.stats },
        messages: {
            nextBlockId: messages.nextBlockId,
            nextRunId: messages.nextRunId,
            activeBlockIds: Array.from(messages.activeBlockIds),
            activeByAnchorMessageId: Array.from(messages.activeByAnchorMessageId.entries()),
            byMessageId: Array.from(messages.byMessageId.entries()).map(([messageId, entry]) => [
                messageId,
                {
                    tokenCount: entry.tokenCount,
                    allBlockIds: [...entry.allBlockIds],
                    activeBlockIds: [...entry.activeBlockIds],
                },
            ]),
            blocksById: Array.from(messages.blocksById.entries()).map(([blockId, block]) => [
                blockId,
                snapshotBlock(block),
            ]),
        },
    }
}

function applyBlock(
    state: SessionState,
    messageId: string,
    consumedBlockIds: number[] = [],
): number {
    const [blockId] = reserveBlockIds(state, 1)
    if (blockId === undefined) {
        throw new Error("expected block ID reservation")
    }
    const runId = allocateRunId(state)

    applyCompressionState(
        state,
        {
            topic: "Atomicity",
            batchTopic: "Atomicity",
            startId: messageId,
            endId: messageId,
            mode: "range",
            runId,
            compressMessageId: `compress-${blockId}`,
            summaryTokens: 4,
            refBlockIds: [],
        },
        selectionFor(messageId, 12, consumedBlockIds),
        messageId,
        blockId,
        `summary ${blockId}`,
        consumedBlockIds,
    )

    return blockId
}

test("transaction failure leaves live compression state deep-equal", () => {
    const state = createSessionState()
    const seedBlockId = applyBlock(state, "msg-seed")
    const before = snapshotState(state)

    assert.throws(
        () =>
            runCompressionStateTransaction(state, new Logger(false), (draftState) => {
                applyBlock(draftState, "msg-draft", [seedBlockId])
                throw new Error("forced validation failure")
            }),
        /forced validation failure/,
    )

    assert.deepStrictEqual(snapshotState(state), before)
})

test("transaction success commits the compacted draft state", () => {
    const state = createSessionState()
    let expectedDraftSnapshot: ReturnType<typeof snapshotState> | undefined

    const blockId = runCompressionStateTransaction(state, new Logger(false), (draftState) => {
        const appliedBlockId = applyBlock(draftState, "msg-live")
        expectedDraftSnapshot = snapshotState(draftState)
        return appliedBlockId
    })

    assert.equal(blockId, 1)
    assert.ok(expectedDraftSnapshot, "expected draft snapshot")
    assert.deepStrictEqual(snapshotState(state), expectedDraftSnapshot)
})
