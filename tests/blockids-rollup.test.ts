import assert from "node:assert/strict"
import test from "node:test"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { PluginConfig } from "../lib/config"
import { buildSearchContext } from "../lib/compress/search"
import { createCompressRangeTool } from "../lib/compress/range"
import { resolveRanges, validateArgs } from "../lib/compress/range-utils"
import { wrapBlockSummary, wrapCompressedSummary } from "../lib/compress/state"
import type { CompressRangeToolArgs, ToolContext } from "../lib/compress/types"
import { Logger } from "../lib/logger"
import { buildCompressedBlockGuidance, ACTIVE_BLOCK_ROLLUP_NUDGE_THRESHOLD } from "../lib/prompts/extensions/nudge"
import { createSessionState, type CompressionBlock, type SessionState, type WithParts } from "../lib/state"
import {
    getActiveSummaryTokenUsage,
    loadPruneMessagesState,
    serializePruneMessagesState,
} from "../lib/state/utils"

const testDataHome = join(tmpdir(), `opencode-dcp-rollup-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-rollup-config-tests-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        debug: false,
        pruneNotification: "off",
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

function createBlock(blockId: number, anchorMessageId: string, summaryTokens = 6_000): CompressionBlock {
    return {
        blockId,
        runId: blockId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 1_000,
        summaryTokens,
        durationMs: 0,
        mode: "range",
        topic: `Topic ${blockId}`,
        batchTopic: `Topic ${blockId}`,
        startId: `m${String(blockId).padStart(4, "0")}`,
        endId: `m${String(blockId).padStart(4, "0")}`,
        anchorMessageId,
        compressMessageId: `compress-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [anchorMessageId],
        directToolIds: [],
        effectiveMessageIds: [anchorMessageId],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: wrapBlockSummary(blockId, `summary for block ${blockId}`),
    }
}

function seedActiveBlocks(
    state: SessionState,
    messages: WithParts[],
    count: number,
    summaryTokens = 6_000,
): void {
    for (let index = 0; index < count; index++) {
        const blockId = index + 1
        const message = messages[index]
        if (!message) {
            throw new Error("not enough messages for test blocks")
        }
        const block = createBlock(blockId, message.info.id, summaryTokens)
        state.prune.messages.blocksById.set(blockId, block)
        state.prune.messages.activeBlockIds.add(blockId)
        state.prune.messages.activeByAnchorMessageId.set(message.info.id, blockId)
        state.prune.messages.byMessageId.set(message.info.id, {
            tokenCount: 1_000,
            allBlockIds: [blockId],
            activeBlockIds: [blockId],
        })
    }
    state.prune.messages.nextBlockId = count + 1
    state.prune.messages.nextRunId = count + 1
}

function createRollupTool(state: SessionState, messages: WithParts[]) {
    const logger = new Logger(false)
    const sessionID = messages[0]?.info.sessionID || "ses_rollup"
    return createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: messages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        } as unknown as ToolContext["prompts"],
    }).execute.bind(undefined) as (args: CompressRangeToolArgs, toolCtx?: unknown) => Promise<string>
}

function buildContextWithBlocks(count: number, summaryTokens = 6_000) {
    const sessionID = `ses_rollup_${Date.now()}_${Math.random().toString(16).slice(2)}`
    const messages = buildMessages(sessionID, Math.max(count, 1))
    const state = createSessionState()
    state.sessionId = sessionID
    seedActiveBlocks(state, messages, count, summaryTokens)
    return { state, messages, searchContext: buildSearchContext(state, messages) }
}

test("validation accepts blockIds-only entries and rejects invalid selector shapes", () => {
    assert.doesNotThrow(() =>
        validateArgs({
            topic: "Rollup validation",
            content: [{ blockIds: [1], summary: "merged settled content" }],
        }),
    )

    assert.throws(
        () =>
            validateArgs({
                topic: "Rollup validation",
                content: [{ summary: "missing selector" }],
            } as unknown as CompressRangeToolArgs),
        /exactly one selector/,
    )
    assert.throws(
        () =>
            validateArgs({
                topic: "Rollup validation",
                content: [
                    { startId: "m0001", endId: "m0002", blockIds: [1], summary: "both" },
                ],
            } as unknown as CompressRangeToolArgs),
        /exactly one selector/,
    )
    assert.throws(
        () =>
            validateArgs({
                topic: "Rollup validation",
                content: [{ blockIds: [1, 1], summary: "duplicate" }],
            }),
        /duplicate block ID 1/,
    )
    assert.throws(
        () =>
            validateArgs({
                topic: "Rollup validation",
                content: [{ blockIds: [1, -2], summary: "negative" }],
            } as unknown as CompressRangeToolArgs),
        /positive integers/,
    )
    assert.throws(
        () =>
            validateArgs({
                topic: "Rollup validation",
                content: [{ blockIds: [1, 1.5], summary: "float" }],
            } as unknown as CompressRangeToolArgs),
        /positive integers/,
    )
})

test("validation rejects unknown, inactive, duplicate, and prose-ref rollup blocks", () => {
    const { state, searchContext } = buildContextWithBlocks(2)
    assert.throws(
        () =>
            resolveRanges(
                { topic: "Unknown", content: [{ blockIds: [9], summary: "merged" }] },
                searchContext,
                state,
            ),
        /unknown block ID 9/,
    )

    const inactive = state.prune.messages.blocksById.get(2)
    assert.ok(inactive)
    inactive.active = false
    state.prune.messages.activeBlockIds.delete(2)
    const inactiveContext = buildSearchContext(state, buildMessages("ses_inactive", 2))
    assert.throws(
        () =>
            resolveRanges(
                { topic: "Inactive", content: [{ blockIds: [2], summary: "merged" }] },
                inactiveContext,
                state,
            ),
        /inactive block ID 2/,
    )

    assert.throws(
        () =>
            resolveRanges(
                { topic: "Ref safety", content: [{ blockIds: [1], summary: "blah (b1) blah" }] },
                searchContext,
                state,
            ),
        /block rollup summary cannot contain \(bN\) references/,
    )
})

test("state rollup deactivates consumed blocks and reduces active summary tokens", async () => {
    const sessionID = `ses_rollup_state_${Date.now()}`
    const messages = buildMessages(sessionID, 3)
    const state = createSessionState()
    state.sessionId = sessionID
    seedActiveBlocks(state, messages, 3)
    const beforeTokens = getActiveSummaryTokenUsage(state)
    const execute = createRollupTool(state, messages)

    const result = await execute(
        {
            topic: "Merged topics",
            content: [{ blockIds: [1, 2, 3], summary: "merged settled topics" }],
        },
        { sessionID, messageID: "msg-compress-rollup", metadata: () => {}, ask: async () => {} },
    )

    assert.equal(result, "Rolled up 3 blocks into [Compressed conversation section].")
    const rollup = state.prune.messages.blocksById.get(4)
    assert.ok(rollup)
    assert.equal(rollup.active, true)
    assert.deepEqual(rollup.consumedBlockIds, [1, 2, 3])
    assert.deepEqual(rollup.refBlockIds, [])
    assert.equal(rollup.schemaVersion, 2)

    for (const consumedId of [1, 2, 3]) {
        const consumed = state.prune.messages.blocksById.get(consumedId)
        assert.ok(consumed)
        assert.equal(consumed.active, false)
        assert.equal(consumed.deactivatedByBlockId, 4)
    }

    assert.ok(state.prune.messages.activeBlockIds.has(4))
    assert.ok(!state.prune.messages.activeBlockIds.has(1))
    assert.ok(getActiveSummaryTokenUsage(state) < beforeTokens)
})

test("range compression still records structural refBlockIds for consumed content", () => {
    const state = createSessionState()
    const child = createBlock(1, "msg-1", 100)
    state.prune.messages.blocksById.set(1, child)

    const wrapped = wrapCompressedSummary({
        blockId: 2,
        modelSummary: `new content plus ${child.summary}`,
        consumedBlocks: [{ id: 1, summary: child.summary, schemaVersion: child.schemaVersion }],
        blocksById: state.prune.messages.blocksById,
        mode: "range",
    })

    assert.deepEqual(wrapped.refBlockIds, [1])
    assert.match(wrapped.storedSummary, /\(b1\)/)
})

test("nudge includes count, token total, and exact rollup syntax above threshold", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_rollup_nudge", ACTIVE_BLOCK_ROLLUP_NUDGE_THRESHOLD + 1)
    seedActiveBlocks(state, messages, ACTIVE_BLOCK_ROLLUP_NUDGE_THRESHOLD + 1, 100)

    const guidance = buildCompressedBlockGuidance(state)

    assert.match(guidance, /Currently: 6 active compressed blocks totaling 600 tokens\./)
    assert.match(
        guidance,
        /content: \[\{blockIds: \[1,2,3\], summary: "consolidated summary of the merged settled topics"\}\]/,
    )
})

test("summary limit uses consumed block summaryTokens for blockIds rollup", async () => {
    const sessionID = `ses_rollup_limit_${Date.now()}`
    const messages = buildMessages(sessionID, 2)
    const state = createSessionState()
    state.sessionId = sessionID
    seedActiveBlocks(state, messages, 2, 5_000)
    const execute = createRollupTool(state, messages)

    await assert.rejects(
        () =>
            execute(
                {
                    topic: "Oversized rollup",
                    content: [{ blockIds: [1, 2], summary: "oversized ".repeat(20_000) }],
                },
                { sessionID, messageID: "msg-compress-limit", metadata: () => {}, ask: async () => {} },
            ),
        /Compression summary is not smaller than the selected content/,
    )
})

test("rollup updates summarySavingsTokens and totalPruneTokens by net deactivated tokens", async () => {
    const sessionID = `ses_rollup_savings_${Date.now()}`
    const messages = buildMessages(sessionID, 3)
    const state = createSessionState()
    state.sessionId = sessionID
    seedActiveBlocks(state, messages, 3, 6_000)
    const execute = createRollupTool(state, messages)

    await execute(
        {
            topic: "Savings accounting",
            content: [{ blockIds: [1, 2, 3], summary: "merged settled topics" }],
        },
        { sessionID, messageID: "msg-compress-savings", metadata: () => {}, ask: async () => {} },
    )

    const rollup = state.prune.messages.blocksById.get(4)
    assert.ok(rollup)
    assert.equal(rollup.compressedTokens, 0)
    assert.equal(rollup.summarySavingsTokens, 6_000 * 3 - rollup.summaryTokens)
    assert.ok(rollup.summarySavingsTokens > 0)
    assert.equal(state.stats.totalPruneTokens, rollup.summarySavingsTokens)
})

test("range compression leaves summarySavingsTokens undefined", async () => {
    const sessionID = `ses_range_savings_${Date.now()}`
    const messages = buildMessages(sessionID, 3)
    const state = createSessionState()
    state.sessionId = sessionID
    const execute = createRollupTool(state, messages)

    await execute(
        {
            topic: "Range savings",
            content: [{ startId: "m0001", endId: "m0003", summary: "short range summary" }],
        },
        { sessionID, messageID: "msg-compress-range", metadata: () => {}, ask: async () => {} },
    )

    const block = state.prune.messages.blocksById.get(1)
    assert.ok(block)
    assert.equal(block.summarySavingsTokens, undefined)
    assert.equal(state.stats.totalPruneTokens, block.compressedTokens)
})

test("summarySavingsTokens survives prune message state round trip", () => {
    const state = createSessionState()
    const blockWithSavings = {
        ...createBlock(1, "msg-1"),
        summarySavingsTokens: 64_033,
        schemaVersion: 2,
    }
    const legacyBlock = createBlock(2, "msg-2")

    state.prune.messages.blocksById.set(1, blockWithSavings)
    state.prune.messages.blocksById.set(2, legacyBlock)
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeBlockIds.add(2)

    const serialized = serializePruneMessagesState(state.prune.messages)
    const reloaded = loadPruneMessagesState(JSON.parse(JSON.stringify(serialized)))

    assert.equal(reloaded.blocksById.get(1)?.summarySavingsTokens, 64_033)
    assert.equal(reloaded.blocksById.get(2)?.summarySavingsTokens, undefined)
})
