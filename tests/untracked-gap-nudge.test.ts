import assert from "node:assert/strict"
import test from "node:test"

import { buildCompressedBlockGuidance } from "../lib/prompts/extensions/nudge"
import { createSessionState, type CompressionBlock, type SessionState, type WithParts } from "../lib/state"
import { LARGE_UNTRACKED_TOKEN_THRESHOLD } from "../lib/state/coverage"
import { countAllMessageTokens } from "../lib/token-utils"

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return {
        id,
        messageID,
        sessionID,
        type: "text" as const,
        text,
    }
}

function repeatedWord(word: string, count: number): string {
    return Array.from({ length: count }, () => word).join(" ")
}

function createMessage(sessionID: string, id: string, index: number, words: number): WithParts {
    return {
        info: {
            id,
            role: index % 2 === 0 ? "assistant" : "user",
            sessionID,
            agent: "assistant",
            model: { providerID: "test", modelID: "gap-nudge-model" },
            time: { created: index },
        } as WithParts["info"],
        parts: [textPart(id, sessionID, `part-${index}`, repeatedWord(`word${index}`, words))],
    }
}

function createBlock(blockId: number, anchorMessageId: string, summaryTokens = 100): CompressionBlock {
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
        summary: `[Compressed conversation section]\nsummary ${blockId}\n`,
    }
}

function assignUntracked(state: SessionState, message: WithParts, refIndex: number): void {
    const ref = `m${String(refIndex).padStart(4, "0")}`
    state.messageIds.byRawId.set(message.info.id, ref)
    state.messageIds.byRef.set(ref, message.info.id)
}

function assignTracked(state: SessionState, message: WithParts, refIndex: number, blockId: number): void {
    assignUntracked(state, message, refIndex)
    state.prune.messages.byMessageId.set(message.info.id, {
        tokenCount: 100,
        allBlockIds: [blockId],
        activeBlockIds: [blockId],
    })
}

function formatApproxTokensK(n: number): string {
    return `${Math.round(n / 1000)}K`
}

test("below threshold omits the untracked gap diagnostic", () => {
    const state = createSessionState()
    const message = createMessage("ses_gap_below", "msg-1", 1, 100)
    assignUntracked(state, message, 1)

    const guidance = buildCompressedBlockGuidance(state, [message])

    assert.doesNotMatch(guidance, /Untracked messages \(NOT yet compressed\)/)
})

test("above threshold includes count, total tokens, and range bullets", () => {
    const state = createSessionState()
    const messages = [createMessage("ses_gap_above", "msg-1", 1, 80_000)]
    messages.forEach((message, index) => {
        assignUntracked(state, message, index + 1)
    })
    const totalTokens = messages.reduce((total, message) => total + countAllMessageTokens(message), 0)

    const guidance = buildCompressedBlockGuidance(state, messages)

    assert.ok(totalTokens > LARGE_UNTRACKED_TOKEN_THRESHOLD)
    assert.match(
        guidance,
        new RegExp(
            `Untracked messages \\(NOT yet compressed\\): 1 msgs, ~${formatApproxTokensK(totalTokens)} tokens`,
        ),
    )
    assert.match(guidance, /Largest untracked ranges:/)
    assert.match(guidance, /msg-1-msg-1 \(1 msgs, ~\d+K tokens\)/)
})

test("renders at most three largest ranges by tokens, then chronologically", () => {
    const state = createSessionState()
    const messages = [
        createMessage("ses_gap_top3", "msg-1", 1, 20_000),
        createMessage("ses_gap_top3", "msg-2", 2, 1),
        createMessage("ses_gap_top3", "msg-3", 3, 30_000),
        createMessage("ses_gap_top3", "msg-4", 4, 1),
        createMessage("ses_gap_top3", "msg-5", 5, 40_000),
        createMessage("ses_gap_top3", "msg-6", 6, 1),
        createMessage("ses_gap_top3", "msg-7", 7, 50_000),
    ]
    messages.forEach((message, index) => {
        if (index % 2 === 0) {
            assignUntracked(state, message, index + 1)
        } else {
            assignTracked(state, message, index + 1, index)
        }
    })

    const guidance = buildCompressedBlockGuidance(state, messages)

    assert.doesNotMatch(guidance, /msg-1-msg-1/)
    assert.match(guidance, /msg-3-msg-3[\s\S]*msg-5-msg-5[\s\S]*msg-7-msg-7/)
})

test("active-block info bullets coexist with gap diagnostic", () => {
    const state = createSessionState()
    const messages = [createMessage("ses_gap_active_blocks", "msg-1", 1, 80_000)]
    const message = messages[0] as WithParts
    assignUntracked(state, message, 1)
    state.prune.messages.blocksById.set(7, createBlock(7, "msg-tracked", 600))
    state.prune.messages.activeBlockIds.add(7)

    const guidance = buildCompressedBlockGuidance(state, messages)

    assert.match(guidance, /Active compressed blocks in this session: 1 \(b7\)/)
    assert.match(guidance, /Untracked messages \(NOT yet compressed\):/)
})

test("token totals are formatted as approximate K markdown bullets", () => {
    const state = createSessionState()
    const messages = [createMessage("ses_gap_format", "msg-1", 1, 80_000)]
    const message = messages[0] as WithParts
    assignUntracked(state, message, 1)

    const guidance = buildCompressedBlockGuidance(state, messages)

    assert.match(guidance, /^- Untracked messages \(NOT yet compressed\): \d+ msgs, ~\d+K tokens$/m)
    assert.match(guidance, /^\s{4}- msg-1-msg-1 \(1 msgs, ~\d+K tokens\)$/m)
})

test("buildCompressedBlockGuidance accepts state and messages", () => {
    const state = createSessionState()
    const messages = [createMessage("ses_gap_signature", "msg-1", 1, 80_000)]
    const message = messages[0] as WithParts
    assignUntracked(state, message, 1)

    const guidance: string = buildCompressedBlockGuidance(state, messages)

    assert.match(guidance, /Untracked messages/)
})

test("identical-token range ranking is deterministic and chronological", () => {
    const state = createSessionState()
    const messages = [
        createMessage("ses_gap_equal_order", "msg-1", 1, 20_000),
        createMessage("ses_gap_equal_order", "msg-2", 2, 1),
        createMessage("ses_gap_equal_order", "msg-3", 3, 20_000),
        createMessage("ses_gap_equal_order", "msg-4", 4, 1),
        createMessage("ses_gap_equal_order", "msg-5", 5, 20_000),
        createMessage("ses_gap_equal_order", "msg-6", 6, 1),
        createMessage("ses_gap_equal_order", "msg-7", 7, 20_000),
    ]
    messages.forEach((message, index) => {
        if (index % 2 === 0) {
            assignUntracked(state, message, index + 1)
        } else {
            assignTracked(state, message, index + 1, index)
        }
    })

    const guidance = buildCompressedBlockGuidance(state, messages)

    assert.match(guidance, /msg-1-msg-1[\s\S]*msg-3-msg-3[\s\S]*msg-5-msg-5/)
    assert.doesNotMatch(guidance, /msg-7-msg-7/)
})

test("largest range rendering trims to three bullets when more than three ranges exist", () => {
    const state = createSessionState()
    const messages = [
        createMessage("ses_gap_trim", "msg-1", 1, 20_000),
        createMessage("ses_gap_trim", "msg-2", 2, 1),
        createMessage("ses_gap_trim", "msg-3", 3, 30_000),
        createMessage("ses_gap_trim", "msg-4", 4, 1),
        createMessage("ses_gap_trim", "msg-5", 5, 40_000),
        createMessage("ses_gap_trim", "msg-6", 6, 1),
        createMessage("ses_gap_trim", "msg-7", 7, 50_000),
    ]
    messages.forEach((message, index) => {
        if (index % 2 === 0) {
            assignUntracked(state, message, index + 1)
        } else {
            assignTracked(state, message, index + 1, index)
        }
    })

    const guidance = buildCompressedBlockGuidance(state, messages)
    const rangeBullets = guidance
        .split("\n")
        .filter((line) => /^\s{4}- msg-\d+-msg-\d+ /.test(line))

    assert.equal(rangeBullets.length, 3)
})

test("empty messages never render an untracked gap section", () => {
    const state = createSessionState()

    const guidance = buildCompressedBlockGuidance(state, [])

    assert.doesNotMatch(guidance, /Untracked messages \(NOT yet compressed\)/)
    assert.doesNotMatch(guidance, /Largest untracked ranges:/)
})
