import assert from "node:assert/strict"
import test from "node:test"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildCleanupTriggerPrompt } from "../lib/commands/cleanup"
import { wrapBlockSummary } from "../lib/compress/state"
import {
    createSessionState,
    type CompressionBlock,
    type SessionState,
    type WithParts,
} from "../lib/state"

const testDataHome = join(tmpdir(), `opencode-dcp-cleanup-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-cleanup-config-tests-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

function createBlock(blockId: number, topic: string, summaryTokens = 2_000): CompressionBlock {
    return {
        blockId,
        runId: blockId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 1_000,
        summaryTokens,
        durationMs: 0,
        mode: "range",
        topic,
        batchTopic: topic,
        startId: `m${String(blockId).padStart(4, "0")}`,
        endId: `m${String(blockId).padStart(4, "0")}`,
        anchorMessageId: `msg-${blockId}`,
        compressMessageId: `compress-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [`msg-${blockId}`],
        directToolIds: [],
        effectiveMessageIds: [`msg-${blockId}`],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: wrapBlockSummary(blockId, `summary for ${topic}`),
    }
}

function seedActiveBlocks(state: SessionState, blocks: CompressionBlock[]) {
    for (const block of blocks) {
        state.prune.messages.blocksById.set(block.blockId, block)
        state.prune.messages.activeBlockIds.add(block.blockId)
        state.prune.messages.activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
        state.prune.messages.byMessageId.set(block.anchorMessageId, {
            tokenCount: 1_000,
            allBlockIds: [block.blockId],
            activeBlockIds: [block.blockId],
        })
    }
    state.prune.messages.nextBlockId = blocks.length + 1
    state.prune.messages.nextRunId = blocks.length + 1
}

test("buildCleanupTriggerPrompt returns null when there are no active blocks", () => {
    const state = createSessionState()
    state.sessionId = "ses_no_blocks"
    const prompt = buildCleanupTriggerPrompt(state)
    assert.equal(prompt, null)
})

test("buildCleanupTriggerPrompt builds model-facing prompt with trigger marker, block table, and rollup syntax", () => {
    const state = createSessionState()
    state.sessionId = "ses_with_blocks"
    seedActiveBlocks(state, [
        createBlock(1, "Auth exploration", 1_500),
        createBlock(2, "API design decisions", 2_300),
        createBlock(3, "Database schema", 800),
    ])

    const prompt = buildCleanupTriggerPrompt(state)
    assert.ok(prompt, "prompt should not be null when there are active blocks")
    assert.ok(prompt.includes("<cleanup triggered manually>"), "missing trigger marker")
    assert.ok(prompt.includes("Active compressed blocks in this session: 3"), "missing block count")
    assert.ok(prompt.includes("b1"), "missing b1 in table")
    assert.ok(prompt.includes("b2"), "missing b2 in table")
    assert.ok(prompt.includes("b3"), "missing b3 in table")
    assert.ok(prompt.includes("Auth exploration"), "missing topic for b1")
    assert.ok(prompt.includes("Database schema"), "missing topic for b3")
    assert.ok(prompt.includes("blockIds:"), "missing blockIds rollup syntax")
    assert.ok(prompt.includes("compress tool"), "missing compress tool instruction")
    assert.ok(
        prompt.includes("MUST be plain text") && prompt.includes("(bN) references"),
        "missing plain-text/no-(bN) rule",
    )
})

test("buildCleanupTriggerPrompt sorts blocks by id and truncates blockIds example after 3 entries", () => {
    const state = createSessionState()
    state.sessionId = "ses_sorted"
    seedActiveBlocks(state, [
        createBlock(5, "Topic 5"),
        createBlock(2, "Topic 2"),
        createBlock(7, "Topic 7"),
        createBlock(1, "Topic 1"),
        createBlock(3, "Topic 3"),
    ])

    const prompt = buildCleanupTriggerPrompt(state)
    assert.ok(prompt)

    // Active blocks table should be ascending by id
    const idxB1 = prompt.indexOf(" b1 ")
    const idxB2 = prompt.indexOf(" b2 ")
    const idxB3 = prompt.indexOf(" b3 ")
    const idxB5 = prompt.indexOf(" b5 ")
    const idxB7 = prompt.indexOf(" b7 ")
    assert.ok(idxB1 < idxB2 && idxB2 < idxB3 && idxB3 < idxB5 && idxB5 < idxB7, "block table not sorted ascending")

    // Example payload should include the first 3 IDs and ellipsis
    assert.match(prompt, /blockIds:\s*\[1,2,3,\.\.\.\]/, "expected truncated rollup example with first 3 IDs")
})

test("buildCleanupTriggerPrompt prompt does NOT itself contain (bN) prose references that would be rejected", () => {
    // The trigger prompt is a user message — it must not contain bare `(bN)` mentions
    // that the compress tool would mistake for structural placeholders. The phrase
    // we use is "(bN) references" which is meta-explanation, not a placeholder.
    const state = createSessionState()
    state.sessionId = "ses_no_bn_proseref"
    seedActiveBlocks(state, [createBlock(1, "Topic 1"), createBlock(2, "Topic 2")])

    const prompt = buildCleanupTriggerPrompt(state)
    assert.ok(prompt)
    // (b1), (b2), etc. (capital or lowercase 'b' followed by a digit in parens) must not appear
    assert.equal(/\(b\d+\)/i.test(prompt), false, "trigger prompt must not contain (bN) placeholder syntax")
})
