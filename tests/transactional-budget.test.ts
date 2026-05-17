import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import {
    runCompressionStateTransaction,
    type PersistCompressionBudgetOptions,
} from "../lib/compress/pipeline"
import { detectBodyLeak } from "../lib/state/body-leak"
import {
    BudgetExceeded,
    createSessionState,
    enforceBudgets,
    type CompressionBlock,
    type PruneMessagesState,
    type SessionState,
} from "../lib/state"
import { createPruneMessagesState } from "../lib/state/utils"

// Integration coverage for T16 (atomic transactional commit) + T17 (budget
// enforcement gates) + T18 (body-leak scanner). budgets.test.ts covers the
// enforceBudgets unit surface; this file covers how the pipeline's
// transactional commit interacts with each gate plus the dedicated breach
// shapes for the five active budgets.

function makeBlock(overrides: Partial<CompressionBlock> = {}): CompressionBlock {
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

function snapshotMessagesState(messages: PruneMessagesState) {
    return {
        nextBlockId: messages.nextBlockId,
        nextRunId: messages.nextRunId,
        activeBlockIds: Array.from(messages.activeBlockIds).sort((a, b) => a - b),
        activeByAnchorMessageId: Array.from(messages.activeByAnchorMessageId.entries()).sort(),
        byMessageId: Array.from(messages.byMessageId.entries())
            .map(([id, entry]) => [
                id,
                {
                    tokenCount: entry.tokenCount,
                    allBlockIds: [...entry.allBlockIds],
                    activeBlockIds: [...entry.activeBlockIds],
                },
            ])
            .sort(),
        blocksById: Array.from(messages.blocksById.entries())
            .map(([id, block]) => [id, snapshotBlock(block)])
            .sort((a, b) => (a[0] as number) - (b[0] as number)),
    }
}

function snapshotSessionState(state: SessionState) {
    return {
        stats: { ...state.stats },
        messages: snapshotMessagesState(state.prune.messages),
    }
}

function withStrictEnv<T>(envVal: "1" | undefined, fn: () => T): T {
    const prev = process.env.OPENCODE_DCP_BUDGET_STRICT
    if (envVal === undefined) {
        delete process.env.OPENCODE_DCP_BUDGET_STRICT
    } else {
        process.env.OPENCODE_DCP_BUDGET_STRICT = envVal
    }
    try {
        return fn()
    } finally {
        if (prev === undefined) {
            delete process.env.OPENCODE_DCP_BUDGET_STRICT
        } else {
            process.env.OPENCODE_DCP_BUDGET_STRICT = prev
        }
    }
}

function addBlockToState(state: SessionState, block: CompressionBlock): void {
    const messages = state.prune.messages
    messages.blocksById.set(block.blockId, block)
    messages.activeBlockIds.add(block.blockId)
    messages.activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
    messages.byMessageId.set(block.anchorMessageId, {
        tokenCount: 12,
        allBlockIds: [block.blockId],
        activeBlockIds: [block.blockId],
    })
    if (block.blockId >= messages.nextBlockId) {
        messages.nextBlockId = block.blockId + 1
    }
    if (block.runId >= messages.nextRunId) {
        messages.nextRunId = block.runId + 1
    }
}

test("transactional commit: gate passes → live state == draft", () => {
    withStrictEnv(undefined, () => {
        const state = createSessionState()
        const draftBlocks: CompressionBlock[] = []
        const budgetOptions: PersistCompressionBudgetOptions = { draftBlocks }
        let draftSnapshot: ReturnType<typeof snapshotSessionState> | undefined

        runCompressionStateTransaction(
            state,
            new Logger(false),
            (draftState) => {
                const draftBlock = makeBlock({
                    blockId: 1,
                    anchorMessageId: "msg-live",
                    directMessageIds: ["msg-live"],
                    effectiveMessageIds: ["msg-live"],
                    summary: "tiny summary that fits well under every budget",
                })
                addBlockToState(draftState, draftBlock)
                draftBlocks.push(draftBlock)
                draftSnapshot = snapshotSessionState(draftState)
            },
            budgetOptions,
        )

        assert.equal(budgetOptions.budgetsValidated, true)
        assert.ok(draftSnapshot, "expected draft snapshot captured inside callback")
        assert.deepStrictEqual(snapshotSessionState(state), draftSnapshot)
    })
})

test("transactional commit (strict): gate fails → live state unchanged", () => {
    withStrictEnv("1", () => {
        const state = createSessionState()
        addBlockToState(
            state,
            makeBlock({
                blockId: 1,
                anchorMessageId: "msg-seed",
                directMessageIds: ["msg-seed"],
                effectiveMessageIds: ["msg-seed"],
                summary: "seed summary",
            }),
        )
        const before = snapshotSessionState(state)
        const draftBlocks: CompressionBlock[] = []
        const budgetOptions: PersistCompressionBudgetOptions = { draftBlocks }

        assert.throws(
            () =>
                runCompressionStateTransaction(
                    state,
                    new Logger(false),
                    (draftState) => {
                        const oversized = makeBlock({
                            blockId: 2,
                            anchorMessageId: "msg-oversize",
                            directMessageIds: ["msg-oversize"],
                            effectiveMessageIds: ["msg-oversize"],
                            summary: "x".repeat(200 * 1024),
                        })
                        addBlockToState(draftState, oversized)
                        draftBlocks.push(oversized)
                    },
                    budgetOptions,
                ),
            (err) =>
                err instanceof BudgetExceeded &&
                err.breaches.some((breach) => breach.budget === "maxStoredBlockBytes"),
        )

        assert.notEqual(budgetOptions.budgetsValidated, true)
        assert.deepStrictEqual(snapshotSessionState(state), before)
    })
})

test("transactional commit (production): gate fails → live state == draft", () => {
    withStrictEnv(undefined, () => {
        const state = createSessionState()
        const draftBlocks: CompressionBlock[] = []
        const budgetOptions: PersistCompressionBudgetOptions = { draftBlocks }
        let draftSnapshot: ReturnType<typeof snapshotSessionState> | undefined

        runCompressionStateTransaction(
            state,
            new Logger(false),
            (draftState) => {
                const oversized = makeBlock({
                    blockId: 1,
                    anchorMessageId: "msg-oversize",
                    directMessageIds: ["msg-oversize"],
                    effectiveMessageIds: ["msg-oversize"],
                    summary: "x".repeat(200 * 1024),
                })
                addBlockToState(draftState, oversized)
                draftBlocks.push(oversized)
                draftSnapshot = snapshotSessionState(draftState)
            },
            budgetOptions,
        )

        assert.equal(budgetOptions.budgetsValidated, true)
        assert.ok(draftSnapshot, "expected draft snapshot captured inside callback")
        assert.deepStrictEqual(snapshotSessionState(state), draftSnapshot)
    })
})

test("enforceBudgets: maxStoredBlockBytes(128KiB) breach with 200KiB summary", () => {
    withStrictEnv(undefined, () => {
        const state = createPruneMessagesState()
        const draftBlock = makeBlock({ summary: "x".repeat(200 * 1024) })

        const result = enforceBudgets(state, { draftBlock })

        assert.equal(result.ok, false)
        const breach = result.breaches.find((b) => b.budget === "maxStoredBlockBytes")
        assert.ok(breach, "expected maxStoredBlockBytes breach")
        assert.ok(
            breach.actual > breach.limit,
            `actual ${breach.actual} should exceed limit ${breach.limit}`,
        )
        assert.equal(breach.limit, 128 * 1024)
    })
})

test("enforceBudgets: maxSerializedStateBytes(1MiB) breach when state JSON exceeds limit", () => {
    withStrictEnv(undefined, () => {
        const state = createPruneMessagesState()
        // Nine ~130 KiB block summaries pushes serialized state past 1 MiB
        // without tripping the per-block or block-count limits (only the
        // draftBlock check evaluates per-block bytes; populating
        // state.blocksById is exempt).
        for (let blockId = 1; blockId <= 9; blockId++) {
            state.blocksById.set(
                blockId,
                makeBlock({
                    blockId,
                    anchorMessageId: `msg-${blockId}`,
                    directMessageIds: [`msg-${blockId}`],
                    effectiveMessageIds: [`msg-${blockId}`],
                    summary: "x".repeat(130 * 1024),
                }),
            )
        }

        const result = enforceBudgets(state)

        assert.equal(result.ok, false)
        const breach = result.breaches.find((b) => b.budget === "maxSerializedStateBytes")
        assert.ok(breach, "expected maxSerializedStateBytes breach")
        assert.equal(breach.limit, 1024 * 1024)
        assert.ok(breach.actual > breach.limit)
    })
})

test("enforceBudgets: maxBlocksPerSession(512) breach with 600 blocks", () => {
    withStrictEnv(undefined, () => {
        const state = createPruneMessagesState()
        for (let blockId = 1; blockId <= 600; blockId++) {
            state.blocksById.set(blockId, makeBlock({ blockId }))
        }

        const result = enforceBudgets(state)

        assert.equal(result.ok, false)
        const breach = result.breaches.find((b) => b.budget === "maxBlocksPerSession")
        assert.ok(breach, "expected maxBlocksPerSession breach")
        assert.equal(breach.limit, 512)
        assert.equal(breach.actual, 600)
    })
})

test("enforceBudgets: maxRollupAfterBeforeRatio(0.80) breach when rollup keeps 0.95 of before", () => {
    withStrictEnv(undefined, () => {
        const state = createPruneMessagesState()
        // Two consumed summaries totalling 100 KiB (above the 32 KiB
        // MIN_ROLLUP_BEFORE_BYTES floor that gates this check), and a 95 KiB
        // rollup summary -> ratio 95/100 = 0.95 > 0.80 limit.
        const consumedA = makeBlock({
            blockId: 1,
            anchorMessageId: "msg-a",
            summary: "a".repeat(50 * 1024),
        })
        const consumedB = makeBlock({
            blockId: 2,
            anchorMessageId: "msg-b",
            summary: "b".repeat(50 * 1024),
        })
        const draftBlock = makeBlock({
            blockId: 3,
            anchorMessageId: "msg-rollup",
            summary: "c".repeat(95 * 1024),
        })

        const result = enforceBudgets(state, {
            draftBlock,
            consumedBlocks: new Map([
                [consumedA.blockId, consumedA],
                [consumedB.blockId, consumedB],
            ]),
        })

        assert.equal(result.ok, false)
        const breach = result.breaches.find((b) => b.budget === "maxRollupAfterBeforeRatio")
        assert.ok(breach, "expected maxRollupAfterBeforeRatio breach")
        assert.equal(breach.actual, 95 * 1024)
        assert.equal(breach.limit, Math.floor(100 * 1024 * 0.8))
    })
})

test("enforceBudgets: bodyLeakBytes(2KiB) breach via T18 scanner on verbatim 5KiB embed", () => {
    withStrictEnv(undefined, () => {
        const leakedBody = "Z".repeat(5 * 1024)
        const consumedBlock = makeBlock({
            blockId: 1,
            anchorMessageId: "msg-consumed",
            summary: leakedBody,
        })
        const draftBlock = makeBlock({
            blockId: 2,
            anchorMessageId: "msg-rollup",
            summary: `header before leak ${leakedBody} footer after leak`,
        })

        // T18 scanner reports leak directly: 5 KiB embed yields shingles at
        // 128-char strides, well above the 2 KiB leak threshold.
        const directResult = detectBodyLeak(
            draftBlock,
            new Map([[consumedBlock.blockId, consumedBlock]]),
        )
        assert.equal(directResult.leak, true)
        assert.ok(
            directResult.bytes > 2 * 1024,
            `expected leak bytes > 2KiB, got ${directResult.bytes}`,
        )

        // enforceBudgets surfaces the same leak as a bodyLeakBytes breach.
        const state = createPruneMessagesState()
        const result = enforceBudgets(state, {
            draftBlock,
            consumedBlocks: new Map([[consumedBlock.blockId, consumedBlock]]),
        })

        assert.equal(result.ok, false)
        const breach = result.breaches.find((b) => b.budget === "bodyLeakBytes")
        assert.ok(breach, "expected bodyLeakBytes breach")
        assert.equal(breach.limit, 2 * 1024)
        assert.ok(
            breach.actual > breach.limit,
            `actual ${breach.actual} should exceed limit ${breach.limit}`,
        )
    })
})
