import assert from "node:assert/strict"
import test from "node:test"

import type { PluginConfig } from "../lib/config"
import { createCompressRangeTool } from "../lib/compress/range"
import { applyCompressionState } from "../lib/compress/state"
import type { CompressRangeToolArgs, SelectionResolution, ToolContext } from "../lib/compress/types"
import { Logger } from "../lib/logger"
import { createSessionState, type CompressionBlock, type SessionState, type WithParts } from "../lib/state"
import { loadPruneMessagesState, serializePruneMessagesState } from "../lib/state/utils"
import { sendCompressNotification } from "../lib/ui/notification"
import { formatTokenCount } from "../lib/ui/utils"

function buildConfig(pruneNotification: "minimal" | "detailed" = "detailed"): PluginConfig {
    return {
        enabled: true,
        debug: false,
        pruneNotification,
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: true,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            mode: "range",
            permission: "allow",
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: [],
            protectTags: false,
            protectUserMessages: false,
        },
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: true,
                turns: 4,
                protectedTools: [],
            },
        },
    }
}

function createBlock(blockId: number, overrides: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 1_000,
        durationMs: 0,
        schemaVersion: 2,
        mode: "range",
        topic: `Topic ${blockId}`,
        batchTopic: "Topic",
        startId: `b${blockId}`,
        endId: `b${blockId}`,
        anchorMessageId: `msg-${blockId}`,
        compressMessageId: `compress-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: `summary ${blockId}`,
        ...overrides,
    }
}

function addBlock(state: SessionState, block: CompressionBlock): void {
    state.prune.messages.blocksById.set(block.blockId, block)
    if (block.active) {
        state.prune.messages.activeBlockIds.add(block.blockId)
    }
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return {
        id,
        messageID,
        sessionID,
        type: "text" as const,
        text,
    }
}

function createMessage(sessionID: string, id: string, index: number): WithParts {
    return {
        info: {
            id,
            role: index % 2 === 0 ? "user" : "assistant",
            sessionID,
            model: {
                providerID: "test",
                modelID: "rollup-model",
            },
            time: { created: index },
        } as WithParts["info"],
        parts: [textPart(id, sessionID, `part-${index}`, `message ${index} content`)],
    }
}

function buildMessages(sessionID: string, count: number): WithParts[] {
    return Array.from({ length: count }, (_, index) =>
        createMessage(sessionID, `msg-${index + 1}`, index + 1),
    )
}

function seedActiveBlock(
    state: SessionState,
    blockId: number,
    messageId: string,
    summaryTokens: number,
): void {
    addBlock(
        state,
        createBlock(blockId, {
            summaryTokens,
            compressedTokens: 1_000,
            anchorMessageId: messageId,
            directMessageIds: [messageId],
            effectiveMessageIds: [messageId],
        }),
    )
    state.prune.messages.activeByAnchorMessageId.set(messageId, blockId)
    state.prune.messages.byMessageId.set(messageId, {
        tokenCount: 1_000,
        allBlockIds: [blockId],
        activeBlockIds: [blockId],
    })
    state.prune.messages.nextBlockId = Math.max(state.prune.messages.nextBlockId, blockId + 1)
    state.prune.messages.nextRunId = Math.max(state.prune.messages.nextRunId, blockId + 1)
}

function createRangeTool(
    state: SessionState,
    messages: WithParts[],
    recorder = createPromptRecorder(),
) {
    const logger = new Logger(false)
    return {
        recorder,
        execute: createCompressRangeTool({
            client: {
                session: {
                    messages: async () => ({ data: messages }),
                    get: async () => ({ data: { parentID: null } }),
                    prompt: recorder.client.session.prompt,
                },
            },
            state,
            logger,
            config: buildConfig("detailed"),
            prompts: {
                reload() {},
                getRuntimePrompts() {
                    return { compressRange: "", compressMessage: "" }
                },
            } as unknown as ToolContext["prompts"],
        }).execute.bind(undefined) as (
            args: CompressRangeToolArgs,
            toolCtx?: unknown,
        ) => Promise<string>,
    }
}

function rollupSelection(consumedBlockId: number, messageId: string): SelectionResolution {
    return {
        startReference: {
            kind: "compressed-block",
            rawIndex: 0,
            blockId: consumedBlockId,
            anchorMessageId: messageId,
        },
        endReference: {
            kind: "compressed-block",
            rawIndex: 0,
            blockId: consumedBlockId,
            anchorMessageId: messageId,
        },
        messageIds: [],
        messageTokenById: new Map(),
        toolIds: [],
        requiredBlockIds: [consumedBlockId],
    }
}

function applySingleBlockRollup(
    state: SessionState,
    consumedSummaryTokens: number,
    newSummaryTokens: number,
): CompressionBlock {
    seedActiveBlock(state, 1, "msg-1", consumedSummaryTokens)
    applyCompressionState(
        state,
        {
            topic: "Rollup",
            batchTopic: "Rollup",
            startId: "b1",
            endId: "b1",
            mode: "range",
            runId: 1,
            compressMessageId: "compress-rollup",
            summaryTokens: newSummaryTokens,
            refBlockIds: [],
        },
        rollupSelection(1, "msg-1"),
        "msg-1",
        2,
        "rollup summary",
        [1],
    )
    const rollup = state.prune.messages.blocksById.get(2)
    assert.ok(rollup)
    return rollup
}

function createPromptRecorder() {
    let capturedText = ""
    return {
        client: {
            session: {
                prompt: async (input: { body: { parts: Array<{ text: string }> } }) => {
                    capturedText = input.body.parts[0]?.text ?? ""
                },
            },
        },
        get text() {
            return capturedText
        },
    }
}

test("rollup notification uses summarySavingsTokens and block item counts", async () => {
    const state = createSessionState()
    state.stats.totalPruneTokens = 17_000
    for (const blockId of [1, 2, 3]) {
        addBlock(
            state,
            createBlock(blockId, {
                active: false,
                summaryTokens: 6_000,
                deactivatedByBlockId: 4,
            }),
        )
    }
    addBlock(
        state,
        createBlock(4, {
            consumedBlockIds: [1, 2, 3],
            summaryTokens: 1_000,
            summarySavingsTokens: 17_000,
        }),
    )
    const recorder = createPromptRecorder()

    await sendCompressNotification(
        recorder.client,
        new Logger(false),
        buildConfig("detailed"),
        state,
        "ses_rollup_notification",
        [{ blockId: 4, runId: 1, summary: "test summary", summaryTokens: 1_000 }],
        "Topic",
        ["msg-1", "msg-2", "msg-3"],
        {},
    )

    assert.match(recorder.text, /-17K removed/)
    assert.doesNotMatch(recorder.text, /-0 removed/)
    assert.match(recorder.text, /Items: 3 blocks rolled up/)
    assert.doesNotMatch(recorder.text, /Items: 0 messages compressed/)
})

test("range compression notification still uses compressedTokens", async () => {
    const state = createSessionState()
    state.stats.totalPruneTokens = 5_000
    addBlock(
        state,
        createBlock(1, {
            compressedTokens: 5_000,
            summarySavingsTokens: undefined,
            summaryTokens: 500,
            directMessageIds: ["msg-1", "msg-2"],
            effectiveMessageIds: ["msg-1", "msg-2"],
        }),
    )
    const recorder = createPromptRecorder()

    await sendCompressNotification(
        recorder.client,
        new Logger(false),
        buildConfig("detailed"),
        state,
        "ses_range_notification",
        [{ blockId: 1, runId: 1, summary: "test summary", summaryTokens: 500 }],
        "Topic",
        ["msg-1", "msg-2"],
        {},
    )

    assert.match(recorder.text, /-5K removed/)
    assert.match(recorder.text, /Items: 2 messages compressed/)
})

test("bloating rollup preserves negative savings without reducing prune totals", async () => {
    const state = createSessionState()
    const rollup = applySingleBlockRollup(state, 100, 500)
    const recorder = createPromptRecorder()

    assert.equal(rollup.summarySavingsTokens, -400)
    assert.equal(state.stats.totalPruneTokens, 0)

    await sendCompressNotification(
        recorder.client,
        new Logger(false),
        buildConfig("detailed"),
        state,
        "ses_negative_rollup",
        [{ blockId: rollup.blockId, runId: 1, summary: "bloated summary", summaryTokens: 500 }],
        "Topic",
        ["msg-1"],
        {},
    )

    assert.match(recorder.text, /-0 removed/)
})

test("mixed range and rollup batch combines removed-token metrics and return wording", async () => {
    const sessionID = `ses_mixed_rollup_${Date.now()}`
    const messages = buildMessages(sessionID, 5)
    const state = createSessionState()
    state.sessionId = sessionID
    seedActiveBlock(state, 1, "msg-4", 6_000)
    seedActiveBlock(state, 2, "msg-5", 6_000)
    const { execute, recorder } = createRangeTool(state, messages)

    const result = await execute(
        {
            topic: "Mixed batch",
            content: [
                { startId: "m0001", endId: "m0002", summary: "short range summary" },
                { blockIds: [1, 2], summary: "merged settled rollup" },
            ],
        },
        { sessionID, messageID: "msg-compress-mixed", metadata: () => {}, ask: async () => {} },
    )

    const rangeBlock = state.prune.messages.blocksById.get(3)
    const rollupBlock = state.prune.messages.blocksById.get(4)
    assert.ok(rangeBlock)
    assert.ok(rollupBlock)
    assert.equal(rangeBlock.summarySavingsTokens, undefined)
    assert.ok(rangeBlock.compressedTokens > 0)
    assert.ok((rollupBlock.summarySavingsTokens ?? 0) > 0)
    assert.equal(rollupBlock.compressedTokens, 0)
    assert.equal(
        result,
        "Compressed 2 messages and rolled up 2 blocks into [Compressed conversation section].",
    )

    const expectedRemoved = rangeBlock.compressedTokens + (rollupBlock.summarySavingsTokens ?? 0)
    assert.match(recorder.text, new RegExp(`-${formatTokenCount(expectedRemoved, true)} removed`))
})

test("rollup summary savings survive persisted message-state reload", () => {
    const state = createSessionState()
    const rollup = applySingleBlockRollup(state, 6_000, 1_000)
    const serialized = serializePruneMessagesState(state.prune.messages)
    const reloaded = loadPruneMessagesState(JSON.parse(JSON.stringify(serialized)))

    assert.equal(reloaded.blocksById.get(rollup.blockId)?.summarySavingsTokens, 5_000)
    assert.equal(state.stats.totalPruneTokens, 5_000)
})

test("minimal rollup notification reflects savings without item count", async () => {
    const state = createSessionState()
    state.stats.totalPruneTokens = 17_000
    addBlock(
        state,
        createBlock(1, {
            consumedBlockIds: [2, 3, 4],
            summaryTokens: 1_000,
            summarySavingsTokens: 17_000,
        }),
    )
    const recorder = createPromptRecorder()

    await sendCompressNotification(
        recorder.client,
        new Logger(false),
        buildConfig("minimal"),
        state,
        "ses_minimal_rollup",
        [{ blockId: 1, runId: 1, summary: "minimal summary", summaryTokens: 1_000 }],
        "Topic",
        ["msg-1"],
        {},
    )

    assert.match(recorder.text, /^▣ DCP \| -17K removed, \+1K summary — Compression #1$/)
    assert.doesNotMatch(recorder.text, /Items:/)
})
