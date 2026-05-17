import assert from "node:assert/strict"
import test from "node:test"
import { handleDecompressCommand } from "../lib/commands/decompress"
import { handleRecompressCommand } from "../lib/commands/recompress"
import { getRecompressibleCompressionTargets } from "../lib/commands/compression-targets"
import { compactPruneMessagesState } from "../lib/state/gc"
import { serializePruneMessagesState } from "../lib/state/utils"
import {
    createSessionState,
    type CompressionBlock,
    type SessionState,
    type WithParts,
} from "../lib/state"
import { Logger } from "../lib/logger"

function textPart(messageID: string, sessionID: string, text: string) {
    return {
        id: `${messageID}-part`,
        messageID,
        sessionID,
        type: "text" as const,
        text,
    }
}

function message(
    sessionID: string,
    id: string,
    role: "user" | "assistant",
    created: number,
    text: string,
): WithParts {
    return {
        info: {
            id,
            role,
            sessionID,
            agent: "assistant",
            model: {
                providerID: "anthropic",
                modelID: "claude-test",
            },
            time: { created },
        } as WithParts["info"],
        parts: [textPart(id, sessionID, text)],
    }
}

function createClient(prompts: string[] = []) {
    return {
        session: {
            get: async () => ({ data: { parentID: null } }),
            prompt: async ({
                body,
            }: {
                body: { parts: Array<{ text: string }> }
            }) => {
                prompts.push(body.parts[0]?.text || "")
            },
        },
    }
}

function buildBlock(overrides: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId: 66,
        runId: 66,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 100,
        summaryTokens: 10,
        durationMs: 0,
        mode: "range",
        topic: "topic-66",
        batchTopic: "topic-66",
        startId: "m0001",
        endId: "m0001",
        anchorMessageId: "msg-66-anchor",
        compressMessageId: "msg-66-compress",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["msg-66-anchor"],
        directToolIds: [],
        effectiveMessageIds: ["msg-66-anchor"],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "summary-66",
        ...overrides,
    }
}

function seedActiveBlock(state: SessionState, block: CompressionBlock): void {
    state.prune.messages.blocksById.set(block.blockId, block)
    state.prune.messages.activeBlockIds.add(block.blockId)
    state.prune.messages.activeByAnchorMessageId.set(
        block.anchorMessageId,
        block.blockId,
    )
    state.prune.messages.byMessageId.set(block.anchorMessageId, {
        tokenCount: 100,
        allBlockIds: [block.blockId],
        activeBlockIds: [block.blockId],
    })
    if (block.blockId >= state.prune.messages.nextBlockId) {
        state.prune.messages.nextBlockId = block.blockId + 1
    }
    if (block.runId >= state.prune.messages.nextRunId) {
        state.prune.messages.nextRunId = block.runId + 1
    }
}

function messagesForBlock(sessionID: string, block: CompressionBlock): WithParts[] {
    return [
        message(sessionID, block.anchorMessageId, "user", 1, "user text"),
        message(sessionID, block.compressMessageId, "assistant", 2, "compress origin"),
    ]
}

test("decompress sets deactivatedByUser=true and compact retains the block as GC root", async () => {
    const sessionID = `ses_decompress_retain_${process.pid}_${Date.now()}`
    const state = createSessionState()
    const block = buildBlock()
    seedActiveBlock(state, block)

    const messages = messagesForBlock(sessionID, block)
    const prompts: string[] = []
    const client = createClient(prompts)
    const logger = new Logger(false)

    await handleDecompressCommand({
        client,
        state,
        logger,
        sessionId: sessionID,
        messages,
        args: [String(block.blockId)],
    })

    assert.equal(block.active, false, "block.active flipped to false")
    assert.equal(block.deactivatedByUser, true, "deactivatedByUser flag set")
    assert.equal(
        state.prune.messages.activeBlockIds.has(block.blockId),
        false,
        "block removed from activeBlockIds",
    )

    const compacted = compactPruneMessagesState(state.prune.messages)
    const retained = compacted.blocksById.get(block.blockId)
    assert.ok(retained, "compact must retain deactivatedByUser block as GC root")
    assert.equal(retained?.active, false, "retained block remains inactive")
    assert.equal(
        retained?.deactivatedByUser,
        true,
        "retained block keeps deactivatedByUser=true",
    )
    assert.equal(
        compacted.activeBlockIds.has(block.blockId),
        false,
        "compacted state has no active reference to the block",
    )
})

test("decompress flag survives serialize round-trip via serializePruneMessagesState", async () => {
    const sessionID = `ses_decompress_serialize_${process.pid}_${Date.now()}`
    const state = createSessionState()
    const block = buildBlock()
    seedActiveBlock(state, block)

    const messages = messagesForBlock(sessionID, block)
    const prompts: string[] = []
    const client = createClient(prompts)
    const logger = new Logger(false)

    await handleDecompressCommand({
        client,
        state,
        logger,
        sessionId: sessionID,
        messages,
        args: [String(block.blockId)],
    })

    const persisted = serializePruneMessagesState(state.prune.messages)
    const serialized = JSON.parse(JSON.stringify(persisted))
    const persistedBlock = serialized.blocksById[String(block.blockId)]

    assert.ok(persistedBlock, "block must be present in persisted JSON form")
    assert.equal(
        persistedBlock.deactivatedByUser,
        true,
        "deactivatedByUser flag persists through serialization",
    )
    assert.equal(persistedBlock.active, false, "active=false persists through serialization")
    assert.equal(
        serialized.activeBlockIds.includes(block.blockId),
        false,
        "persisted activeBlockIds excludes the user-decompressed block",
    )
})

test("recompress flips deactivatedByUser back to false and reactivates the block", async () => {
    const sessionID = `ses_recompress_flip_${process.pid}_${Date.now()}`
    const state = createSessionState()
    const block = buildBlock()
    seedActiveBlock(state, block)

    const messages = messagesForBlock(sessionID, block)
    const prompts: string[] = []
    const client = createClient(prompts)
    const logger = new Logger(false)

    await handleDecompressCommand({
        client,
        state,
        logger,
        sessionId: sessionID,
        messages,
        args: [String(block.blockId)],
    })
    assert.equal(block.deactivatedByUser, true, "precondition: decompress set flag")
    assert.equal(block.active, false, "precondition: decompress made block inactive")

    await handleRecompressCommand({
        client,
        state,
        logger,
        sessionId: sessionID,
        messages,
        args: [String(block.blockId)],
    })

    assert.equal(block.deactivatedByUser, false, "recompress cleared deactivatedByUser")
    assert.equal(block.active, true, "recompress restored block.active=true")
    assert.equal(
        state.prune.messages.activeBlockIds.has(block.blockId),
        true,
        "recompress re-added the block to activeBlockIds",
    )
})

test("recompress with missing refBlockIds child does not throw and proceeds gracefully", async () => {
    const sessionID = `ses_recompress_missing_ref_${process.pid}_${Date.now()}`
    const state = createSessionState()
    // b66 references b1 via refBlockIds (v2 DAG), but b1 was dropped from blocksById.
    // This simulates state that survived an earlier compact where b1 was already absent.
    const block = buildBlock({
        refBlockIds: [1],
        schemaVersion: 2,
        summary: "summary referencing (b1)",
    })
    seedActiveBlock(state, block)

    const messages = messagesForBlock(sessionID, block)
    const prompts: string[] = []
    const client = createClient(prompts)
    const logger = new Logger(false)

    // Decompress first so we have a recompressible target.
    await handleDecompressCommand({
        client,
        state,
        logger,
        sessionId: sessionID,
        messages,
        args: [String(block.blockId)],
    })
    assert.equal(block.deactivatedByUser, true)
    assert.equal(state.prune.messages.blocksById.has(1), false, "b1 absent before compact")

    // Compact must NOT throw despite the dangling refBlockIds=[1]. It logs a warning
    // and continues. b66 is retained because deactivatedByUser=true is a GC root.
    assert.doesNotThrow(() => {
        const compacted = compactPruneMessagesState(state.prune.messages)
        assert.ok(compacted.blocksById.get(block.blockId), "b66 retained across compact")
    })

    // Recompress must not throw and must flip the flag back.
    await assert.doesNotReject(async () => {
        await handleRecompressCommand({
            client,
            state,
            logger,
            sessionId: sessionID,
            messages,
            args: [String(block.blockId)],
        })
    }, "recompress must handle missing refBlockIds child gracefully")

    assert.equal(
        block.deactivatedByUser,
        false,
        "recompress cleared deactivatedByUser despite missing refBlockId",
    )
    assert.equal(block.active, true, "recompress reactivated the block")
})

test("recompressible-targets scan returns only deactivatedByUser blocks", () => {
    const state = createSessionState()

    const activeBlock = buildBlock({
        blockId: 66,
        runId: 66,
        active: true,
        deactivatedByUser: false,
        anchorMessageId: "msg-66-anchor",
        compressMessageId: "msg-66-compress",
        directMessageIds: ["msg-66-anchor"],
        effectiveMessageIds: ["msg-66-anchor"],
    })
    const deactivatedBlock = buildBlock({
        blockId: 50,
        runId: 50,
        active: false,
        deactivatedByUser: true,
        deactivatedAt: 1,
        anchorMessageId: "msg-50-anchor",
        compressMessageId: "msg-50-compress",
        directMessageIds: ["msg-50-anchor"],
        effectiveMessageIds: ["msg-50-anchor"],
    })

    state.prune.messages.blocksById.set(activeBlock.blockId, activeBlock)
    state.prune.messages.blocksById.set(deactivatedBlock.blockId, deactivatedBlock)
    state.prune.messages.activeBlockIds.add(activeBlock.blockId)
    state.prune.messages.activeByAnchorMessageId.set(
        activeBlock.anchorMessageId,
        activeBlock.blockId,
    )
    state.prune.messages.byMessageId.set(activeBlock.anchorMessageId, {
        tokenCount: 100,
        allBlockIds: [activeBlock.blockId],
        activeBlockIds: [activeBlock.blockId],
    })
    state.prune.messages.byMessageId.set(deactivatedBlock.anchorMessageId, {
        tokenCount: 80,
        allBlockIds: [deactivatedBlock.blockId],
        activeBlockIds: [],
    })

    const availableMessageIds = new Set([
        activeBlock.compressMessageId,
        deactivatedBlock.compressMessageId,
    ])
    const targets = getRecompressibleCompressionTargets(
        state.prune.messages,
        availableMessageIds,
    )

    const candidateIds = targets.map((t) => t.displayId).sort((a, b) => a - b)
    assert.deepEqual(
        candidateIds,
        [deactivatedBlock.blockId],
        "only the deactivatedByUser block is recompressible",
    )
    assert.equal(
        targets.some((t) => t.displayId === activeBlock.blockId),
        false,
        "the still-active block must not appear in recompressible candidates",
    )
})
