import { tool } from "@opencode-ai/plugin"
import type {
    CompressBlockRollupEntry,
    CompressRangeBoundaryEntry,
    ToolContext,
} from "./types"
import { renderBlockForContext, type BlockLike } from "./renderer"
import { RANGE_FORMAT_EXTENSION } from "../prompts/extensions/tool"
import { withSessionLock } from "../state/lock"
import type { CompressionBlock } from "../state"
import {
    RebaseConflict,
    persistCompressionState,
    prepareSession,
    rebasePlannedCompression,
    reloadLatestState,
    runCompressionStateTransaction,
    sendCompressionNotification,
    type NotificationEntry,
} from "./pipeline"
import {
    appendProtectedPromptInfo,
    appendProtectedTools,
    appendProtectedUserMessages,
} from "./protected-content"
import {
    appendMissingBlockSummaries,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
    resolveRanges,
    validateArgs,
    validateNonOverlapping,
    validateSummaryPlaceholders,
} from "./range-utils"
import { assertUsefulCompressedSummary, estimateSelectedTokens } from "./summary-limits"
import {
    COMPRESSED_BLOCK_HEADER,
    allocateRunId,
    applyCompressionState,
    previewBlockIds,
    reserveBlockIds,
    wrapCompressedSummary,
} from "./state"
import type { CompressRangeToolArgs } from "./types"

const MAX_REBASE_ATTEMPTS = 3

function buildSchema() {
    const rangeEntry = tool.schema.object({
        startId: tool.schema
            .string()
            .describe("Message or block ID marking the beginning of range (e.g. m0001, b2)"),
        endId: tool.schema
            .string()
            .describe("Message or block ID marking the end of range (e.g. m0012, b5)"),
        summary: tool.schema.string().describe("Complete technical summary replacing all content in range"),
    })
    const blockRollupEntry = tool.schema.object({
        blockIds: tool.schema
            .array(tool.schema.number().int().positive())
            .describe("Active compressed block IDs to merge and deactivate (e.g. [1, 2, 3])"),
        summary: tool.schema
            .string()
            .describe("Plain-text consolidated summary replacing the listed compressed blocks"),
    })

    return {
        topic: tool.schema
            .string()
            .describe("Short label (3-5 words) for display - e.g., 'Auth System Exploration'"),
        content: tool.schema
            .array(tool.schema.union([rangeEntry, blockRollupEntry]))
            .describe(
                "One or more compression entries: either startId/endId range entries or blockIds rollup entries",
            ),
    }
}

export function createCompressRangeTool(ctx: ToolContext): ReturnType<typeof tool> {
    ctx.prompts.reload()
    const runtimePrompts = ctx.prompts.getRuntimePrompts()

    return tool({
        description: runtimePrompts.compressRange + RANGE_FORMAT_EXTENSION,
        args: buildSchema(),
        async execute(args, toolCtx) {
            const input = args as CompressRangeToolArgs
            validateArgs(input)
            const callId =
                typeof (toolCtx as unknown as { callID?: unknown }).callID === "string"
                    ? (toolCtx as unknown as { callID: string }).callID
                    : undefined

            for (let attempt = 1; attempt <= MAX_REBASE_ATTEMPTS; attempt++) {
                try {
                    const { rawMessages, searchContext } = await prepareSession(
                        ctx,
                        toolCtx,
                        `Compress Range: ${input.topic}`,
                    )
                    const resolvedPlans = resolveRanges(input, searchContext, ctx.state)
                    validateNonOverlapping(resolvedPlans)

                    const result = await withSessionLock(toolCtx.sessionID, async () => {
                        await reloadLatestState(ctx.state, toolCtx.sessionID, ctx.logger)
                        rebasePlannedCompression(resolvedPlans, ctx.state)

                        const blockIds = previewBlockIds(ctx.state, resolvedPlans.length)
                        const preparedPlans: Array<{
                            source: "range"
                            entry: CompressRangeBoundaryEntry
                            selection: (typeof resolvedPlans)[number]["selection"]
                            anchorMessageId: string
                            finalSummary: string
                            consumedBlockIds: number[]
                        } | {
                            source: "block-rollup"
                            entry: CompressBlockRollupEntry
                            selection: (typeof resolvedPlans)[number]["selection"]
                            anchorMessageId: string
                            finalSummary: string
                            consumedBlockIds: number[]
                        }> = []
                        for (const [index, plan] of resolvedPlans.entries()) {
                            if (plan.source === "block-rollup") {
                                preparedPlans.push({
                                    source: plan.source,
                                    entry: plan.entry,
                                    selection: plan.selection,
                                    anchorMessageId: plan.anchorMessageId,
                                    finalSummary: plan.entry.summary,
                                    consumedBlockIds: plan.consumedBlockIds,
                                })
                                continue
                            }
                            const parsedPlaceholders = parseBlockPlaceholders(plan.entry.summary)
                            const missingBlockIds = validateSummaryPlaceholders(
                                parsedPlaceholders,
                                plan.selection.requiredBlockIds,
                                blockIds[index] ?? 0,
                                plan.selection.startReference,
                                plan.selection.endReference,
                                searchContext.summaryByBlockId,
                            )

                            const injected = injectBlockPlaceholders(
                                plan.entry.summary,
                                parsedPlaceholders,
                                searchContext.summaryByBlockId,
                                plan.selection.startReference,
                                plan.selection.endReference,
                                new Set(plan.selection.requiredBlockIds),
                            )

                            const summaryWithUsers = appendProtectedUserMessages(
                                injected.expandedSummary,
                                plan.selection,
                                searchContext,
                                ctx.state,
                                ctx.config.compress.protectUserMessages,
                            )

                            const summaryWithPromptInfo = appendProtectedPromptInfo(
                                summaryWithUsers,
                                plan.selection,
                                searchContext,
                                ctx.state,
                                ctx.config.compress.protectTags,
                            )

                            const summaryWithTools = await appendProtectedTools(
                                ctx.client,
                                ctx.state,
                                ctx.config.experimental.allowSubAgents,
                                summaryWithPromptInfo,
                                plan.selection,
                                searchContext,
                                ctx.config.compress.protectedTools,
                                ctx.config.protectedFilePatterns,
                            )

                            const completedSummary = appendMissingBlockSummaries(
                                summaryWithTools,
                                missingBlockIds,
                                searchContext.summaryByBlockId,
                                injected.consumedBlockIds,
                            )

                            preparedPlans.push({
                                source: plan.source,
                                entry: plan.entry,
                                selection: plan.selection,
                                anchorMessageId: plan.anchorMessageId,
                                finalSummary: completedSummary.expandedSummary,
                                consumedBlockIds: completedSummary.consumedBlockIds,
                            })
                        }

                        const validatedPlans = preparedPlans.map((preparedPlan, index) => {
                            const blockId = blockIds[index]
                            if (blockId === undefined) {
                                throw new Error("Failed to preview compression block ID")
                            }

                            const consumedBlocks: Array<{
                                id: number
                                summary: string
                                schemaVersion?: number
                            }> = []
                            for (const consumedId of preparedPlan.consumedBlockIds) {
                                const consumed = searchContext.summaryByBlockId.get(consumedId)
                                if (!consumed) {
                                    continue
                                }
                                consumedBlocks.push({
                                    id: consumedId,
                                    summary: consumed.summary,
                                    schemaVersion: consumed.schemaVersion,
                                })
                            }

                            const wrapResult = wrapCompressedSummary({
                                blockId,
                                modelSummary: preparedPlan.finalSummary,
                                consumedBlocks,
                                blocksById: searchContext.summaryByBlockId,
                                mode:
                                    preparedPlan.source === "block-rollup" ? "block-rollup" : "range",
                            })
                            const { storedSummary, refBlockIds } = wrapResult

                            // Phase 0 Contract A: render the draft block against a draft Map so we can
                            // measure tokens WITHOUT mutating state.prune.messages.blocksById. The draft
                            // is committed only after assertUsefulCompressedSummary passes and
                            // reserveBlockIds/applyCompressionState succeed below.
                            // wrapCompressedSummary returns draftBlock already populated with refBlockIds
                            // and schemaVersion: 2 from the exact-substring dedup pass (T8); summaryTokens
                            // remains 0 until renderBlockForContext fills it in here (T12 prep).
                            const draftBlock: BlockLike & { summaryTokens: number } =
                                wrapResult.draftBlock
                            const draftBlocksById = new Map<number, BlockLike>(
                                ctx.state.prune.messages.blocksById,
                            )
                            draftBlocksById.set(blockId, draftBlock)
                            const { renderedTokens } = renderBlockForContext(blockId, draftBlocksById)
                            draftBlock.summaryTokens = renderedTokens
                            const summaryTokens = renderedTokens
                            const selectedTokens = estimateSelectedTokens(
                                ctx.state,
                                preparedPlan.selection,
                                preparedPlan.consumedBlockIds,
                            )
                            assertUsefulCompressedSummary(summaryTokens, selectedTokens)

                            return {
                                ...preparedPlan,
                                blockId,
                                storedSummary,
                                refBlockIds,
                                summaryTokens,
                            }
                        })

                        const budgetDraftBlocks: CompressionBlock[] = []
                        const consumedBlocksByDraftBlockId = new Map<
                            number,
                            Map<number, CompressionBlock>
                        >()
                        const budgetOptions = {
                            draftBlocks: budgetDraftBlocks,
                            consumedBlocksByDraftBlockId,
                        }

                        const result = runCompressionStateTransaction(
                            ctx.state,
                            ctx.logger,
                            (draftState) => {
                                reserveBlockIds(draftState, validatedPlans.length)
                                const runId = allocateRunId(draftState)
                                const notifications: NotificationEntry[] = []
                                let totalCompressedMessages = 0
                                let totalRolledUpBlocks = 0

                                for (const preparedPlan of validatedPlans) {
                                    const consumedBlocksForBudget = new Map<number, CompressionBlock>()
                                    for (const consumedBlockId of preparedPlan.consumedBlockIds) {
                                        const consumedBlock = draftState.prune.messages.blocksById.get(
                                            consumedBlockId,
                                        )
                                        if (consumedBlock) {
                                            consumedBlocksForBudget.set(consumedBlockId, {
                                                ...consumedBlock,
                                            })
                                        }
                                    }

                                    const applied = applyCompressionState(
                                        draftState,
                                        {
                                            topic: input.topic,
                                            batchTopic: input.topic,
                                            startId:
                                                preparedPlan.source === "block-rollup"
                                                    ? `b${preparedPlan.entry.blockIds[0]}`
                                                    : preparedPlan.entry.startId,
                                            endId:
                                                preparedPlan.source === "block-rollup"
                                                    ? `b${preparedPlan.entry.blockIds[preparedPlan.entry.blockIds.length - 1]}`
                                                    : preparedPlan.entry.endId,
                                            mode: "range",
                                            runId,
                                            compressMessageId: toolCtx.messageID,
                                            compressCallId: callId,
                                            summaryTokens: preparedPlan.summaryTokens,
                                            refBlockIds: preparedPlan.refBlockIds,
                                        },
                                        preparedPlan.selection,
                                        preparedPlan.anchorMessageId,
                                        preparedPlan.blockId,
                                        preparedPlan.storedSummary,
                                        preparedPlan.consumedBlockIds,
                                    )

                                    const draftBlock = draftState.prune.messages.blocksById.get(
                                        preparedPlan.blockId,
                                    )
                                    if (draftBlock) {
                                        budgetDraftBlocks.push(draftBlock)
                                        consumedBlocksByDraftBlockId.set(
                                            preparedPlan.blockId,
                                            consumedBlocksForBudget,
                                        )
                                    }

                                    if (preparedPlan.source === "block-rollup") {
                                        totalRolledUpBlocks += preparedPlan.consumedBlockIds.length
                                    } else {
                                        totalCompressedMessages += applied.messageIds.length
                                    }

                                    notifications.push({
                                        blockId: preparedPlan.blockId,
                                        runId,
                                        summary: preparedPlan.finalSummary,
                                        summaryTokens: preparedPlan.summaryTokens,
                                    })
                                }

                                return { notifications, totalCompressedMessages, totalRolledUpBlocks }
                            },
                            budgetOptions,
                        )

                        await persistCompressionState(
                            ctx.state,
                            toolCtx.sessionID,
                            ctx.logger,
                            budgetOptions,
                        )

                        return result
                    })

                    await sendCompressionNotification(
                        ctx,
                        toolCtx,
                        rawMessages,
                        result.notifications,
                        input.topic,
                    )

                    if (result.totalRolledUpBlocks > 0 && result.totalCompressedMessages === 0) {
                        return `Rolled up ${result.totalRolledUpBlocks} blocks into ${COMPRESSED_BLOCK_HEADER}.`
                    }
                    if (result.totalRolledUpBlocks > 0) {
                        return `Compressed ${result.totalCompressedMessages} messages and rolled up ${result.totalRolledUpBlocks} blocks into ${COMPRESSED_BLOCK_HEADER}.`
                    }
                    return `Compressed ${result.totalCompressedMessages} messages into ${COMPRESSED_BLOCK_HEADER}.`
                } catch (error) {
                    if (error instanceof RebaseConflict && attempt < MAX_REBASE_ATTEMPTS) {
                        continue
                    }
                    throw error
                }
            }

            throw new Error("Failed to compress range after rebase retries")
        },
    })
}
