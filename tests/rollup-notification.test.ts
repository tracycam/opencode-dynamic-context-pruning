import assert from "node:assert/strict"
import test from "node:test"

import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { createSessionState, type CompressionBlock, type SessionState } from "../lib/state"
import { sendCompressNotification } from "../lib/ui/notification"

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
