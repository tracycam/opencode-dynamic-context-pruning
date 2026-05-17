import { formatBlockRef, formatMessageIdTag } from "../message-ids"
import type { CompressionBlock, PrunedMessageEntry, PruneMessagesState, SessionState } from "../state"
import { countTokens } from "../token-utils"
import { validateBlockRefs } from "./dag"
import { COMPRESSED_BLOCK_HEADER, deduplicateBlockContent, stripCompactMarkers } from "./dedup"
import { hasKnownBlock, parseStructuralRefs } from "./placeholder-parser"
import type { AppliedCompressionResult, CompressionStateInput, SelectionResolution } from "./types"

export { COMPRESSED_BLOCK_HEADER }

function nextBlockId(state: SessionState): number {
    const next = state.prune.messages.nextBlockId
    if (!Number.isInteger(next) || next < 1) {
        return 1
    }

    return next
}

export function previewBlockIds(state: SessionState, count: number): number[] {
    if (!Number.isInteger(count) || count < 0) {
        throw new Error(`Invalid block reservation count: ${count}`)
    }
    if (count === 0) {
        return []
    }

    const first = nextBlockId(state)
    return Array.from({ length: count }, (_, index) => first + index)
}

export function reserveBlockIds(state: SessionState, count: number): number[] {
    const ids = previewBlockIds(state, count)
    if (ids.length > 0) {
        state.prune.messages.nextBlockId = ids[ids.length - 1] + 1
    }
    return ids
}

export function allocateBlockId(state: SessionState): number {
    const [blockId] = reserveBlockIds(state, 1)
    if (blockId === undefined) {
        throw new Error("Failed to allocate compression block ID")
    }
    return blockId
}

export function allocateRunId(state: SessionState): number {
    const next = state.prune.messages.nextRunId
    if (!Number.isInteger(next) || next < 1) {
        state.prune.messages.nextRunId = 2
        return 1
    }

    state.prune.messages.nextRunId = next + 1
    return next
}

export function attachCompressionDuration(
    messagesState: PruneMessagesState,
    messageId: string,
    callId: string,
    durationMs: number,
): number {
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) {
        return 0
    }

    let updates = 0
    for (const block of messagesState.blocksById.values()) {
        if (block.compressMessageId !== messageId || block.compressCallId !== callId) {
            continue
        }

        block.durationMs = durationMs
        updates++
    }

    return updates
}

/**
 * Wrap a body string in the standard [Compressed conversation section] header
 * and dcp-message-id boundary footer used for stored block summaries.
 * Primitive used by wrapCompressedSummary and by tests that need to construct a
 * stored-form summary directly without dedup.
 */
export function wrapBlockSummary(blockId: number, summary: string): string {
    const header = COMPRESSED_BLOCK_HEADER
    const footer = formatMessageIdTag(formatBlockRef(blockId))
    const body = summary.trim()
    if (body.length === 0) {
        return `${header}\n${footer}`
    }
    return `${header}\n${body}\n\n${footer}`
}

export interface WrapCompressedSummaryArgs {
    blockId: number
    modelSummary: string
    consumedBlocks: ReadonlyArray<{
        id: number
        summary: string
        schemaVersion?: number
    }>
    blocksById: ReadonlyMap<
        number,
        { summary: string; refBlockIds?: number[]; schemaVersion?: number }
    >
    mode: "range" | "message" | "block-rollup"
}

export interface WrapCompressedSummaryDraftBlock {
    summary: string
    refBlockIds: number[]
    schemaVersion: number
    summaryTokens: number
}

export interface WrapCompressedSummaryResult {
    storedSummary: string
    refBlockIds: number[]
    draftBlock: WrapCompressedSummaryDraftBlock
}

/**
 * Build the stored summary for a newly created compression block.
 *
 * Pipeline:
 *   1. stripCompactMarkers (lib/compress/dedup.ts) removes any prompt-only
 *      marker text the model may have parroted, leaving only bare `(bN)`
 *      refs.
 *   2. deduplicateBlockContent (lib/compress/dedup.ts) performs exact-
 *      substring dedup of consumed block bodies inside the cleaned summary,
 *      plus a defensive rendered-content leak check (T8 step 5).
 *   3. parseStructuralRefs backfills refBlockIds for preserved bare `(bN)`
 *      placeholders that dedup did not need to rewrite.
 *   4. wrapBlockSummary frames the result with the standard
 *      [Compressed conversation section] header and dcp-message-id footer.
 *
 * Phase 0 Contract E: returns { storedSummary, refBlockIds, draftBlock }.
 * For block-rollup mode, draftBlock.summaryTokens is computed inline via
 * countTokens(storedSummary) since the rollup body has no DAG children to
 * recursively render (refBlockIds stays [] — intentional squash; consumed
 * children are GC'd by compactPruneMessagesState). For range mode,
 * draftBlock.summaryTokens is left at 0 here; the caller builds a draft Map,
 * calls renderBlockForContext, and sets the real token count.
 *
 * blocksById and mode are accepted as part of the contract for future
 * expansion (DAG-wide validation, mode-specific framing); the dedup itself
 * uses blocksById to render consumed blocks for the leak check.
 */
export function wrapCompressedSummary(
    args: WrapCompressedSummaryArgs,
): WrapCompressedSummaryResult {
    const { blockId, modelSummary, consumedBlocks, blocksById, mode } = args

    // Strip any compact marker text the model may have parroted from the
    // compression prompt (e.g. `(bN) — existing compressed block [topic: 
    // "..."] — preserve this token exactly, ...`). Stored block summaries
    // must contain only bare `(bN)` refs (Oracle Round 3 gap 1: storage vs
    // prompt separation). stripCompactMarkers is anchored on the literal
    // marker template generated in range-utils.ts so unrelated text that
    // happens to mention (bN) is untouched.
    const cleaned = stripCompactMarkers(modelSummary)

    if (mode === "block-rollup") {
        const storedSummary = wrapBlockSummary(blockId, cleaned)
        return {
            storedSummary,
            refBlockIds: [],
            draftBlock: {
                summary: storedSummary,
                refBlockIds: [],
                schemaVersion: 2,
                summaryTokens: countTokens(storedSummary),
            },
        }
    }

    // Exact-substring + rendered-content dedup of consumed block content,
    // greedy longest-body-first so a short body that happens to be a
    // substring of a longer body does not pre-empt the longer match.
    // Each consumed block is replaced at most once.
    const { deduped, refBlockIds: dedupRefBlockIds } = deduplicateBlockContent(
        cleaned,
        consumedBlocks,
        blocksById,
    )
    const structuralRefBlockIds =
        mode === "range" ? parseStructuralRefs(deduped, consumedBlocks, new Map()) : []
    const refBlockIds = mergeKnownBlockRefs(
        dedupRefBlockIds,
        structuralRefBlockIds,
        consumedBlocks,
        blocksById,
    )

    const storedSummary = wrapBlockSummary(blockId, deduped)

    return {
        storedSummary,
        refBlockIds,
        draftBlock: {
            summary: storedSummary,
            refBlockIds,
            schemaVersion: 2,
            summaryTokens: 0,
        },
    }
}

function mergeKnownBlockRefs(
    dedupRefBlockIds: readonly number[],
    structuralRefBlockIds: readonly number[],
    consumedBlocks: WrapCompressedSummaryArgs["consumedBlocks"],
    blocksById: WrapCompressedSummaryArgs["blocksById"],
): number[] {
    const refBlockIds: number[] = []
    const seen = new Set<number>()

    for (const blockId of [...dedupRefBlockIds, ...structuralRefBlockIds]) {
        if (seen.has(blockId)) {
            continue
        }
        if (!hasKnownBlock(blockId, consumedBlocks, blocksById)) {
            continue
        }
        seen.add(blockId)
        refBlockIds.push(blockId)
    }

    return refBlockIds
}

function cloneCompressionBlockForMutation(block: CompressionBlock): CompressionBlock {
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

function clonePrunedMessageEntryForMutation(entry: PrunedMessageEntry): PrunedMessageEntry {
    return {
        ...entry,
        allBlockIds: [...entry.allBlockIds],
        activeBlockIds: [...entry.activeBlockIds],
    }
}

function getMutableCompressionBlock(
    messagesState: PruneMessagesState,
    blockId: number,
): CompressionBlock | undefined {
    const block = messagesState.blocksById.get(blockId)
    if (!block) {
        return undefined
    }

    const mutableBlock = cloneCompressionBlockForMutation(block)
    messagesState.blocksById.set(blockId, mutableBlock)
    return mutableBlock
}

function getMutablePrunedMessageEntry(
    messagesState: PruneMessagesState,
    messageId: string,
): PrunedMessageEntry | undefined {
    const entry = messagesState.byMessageId.get(messageId)
    if (!entry) {
        return undefined
    }

    const mutableEntry = clonePrunedMessageEntryForMutation(entry)
    messagesState.byMessageId.set(messageId, mutableEntry)
    return mutableEntry
}

export function applyCompressionState(
    state: SessionState,
    input: CompressionStateInput,
    selection: SelectionResolution,
    anchorMessageId: string,
    blockId: number,
    summary: string,
    consumedBlockIds: number[],
): AppliedCompressionResult {
    const messagesState = state.prune.messages
    const consumed = [...new Set(consumedBlockIds.filter((id) => Number.isInteger(id) && id > 0))]
    const included = [...consumed]

    const effectiveMessageIds = new Set<string>(selection.messageIds)
    const effectiveToolIds = new Set<string>(selection.toolIds)

    for (const consumedBlockId of consumed) {
        const consumedBlock = messagesState.blocksById.get(consumedBlockId)
        if (!consumedBlock) {
            continue
        }
        for (const messageId of consumedBlock.effectiveMessageIds) {
            effectiveMessageIds.add(messageId)
        }
        for (const toolId of consumedBlock.effectiveToolIds) {
            effectiveToolIds.add(toolId)
        }
    }

    const initiallyActiveMessages = new Set<string>()
    for (const messageId of effectiveMessageIds) {
        // byMessageId: rebuilt by lib/state/gc.ts; preserved fields: tokenCount, allBlockIds, activeBlockIds (PC-tokenCount-monotone, PC-allBlockIds-append)
        const entry = messagesState.byMessageId.get(messageId)
        if (entry && entry.activeBlockIds.length > 0) {
            initiallyActiveMessages.add(messageId)
        }
    }

    const initiallyActiveToolIds = new Set<string>()
    for (const activeBlockId of messagesState.activeBlockIds) {
        const activeBlock = messagesState.blocksById.get(activeBlockId)
        if (!activeBlock || !activeBlock.active) {
            continue
        }

        for (const toolId of activeBlock.effectiveToolIds) {
            initiallyActiveToolIds.add(toolId)
        }
    }

    const createdAt = Date.now()
    if (input.refBlockIds !== undefined) {
        validateBlockRefs(blockId, input.refBlockIds, messagesState.blocksById)
    }
    const block: CompressionBlock = {
        blockId,
        runId: input.runId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: input.summaryTokens,
        durationMs: 0,
        mode: input.mode,
        topic: input.topic,
        batchTopic: input.batchTopic,
        startId: input.startId,
        endId: input.endId,
        anchorMessageId,
        compressMessageId: input.compressMessageId,
        compressCallId: input.compressCallId,
        includedBlockIds: included,
        consumedBlockIds: consumed,
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [...effectiveMessageIds],
        effectiveToolIds: [...effectiveToolIds],
        createdAt,
        summary,
    }
    if (input.refBlockIds !== undefined) {
        block.refBlockIds = input.refBlockIds
        block.schemaVersion = 2
    }

    messagesState.blocksById.set(blockId, block)
    messagesState.activeBlockIds.add(blockId)
    messagesState.activeByAnchorMessageId.set(anchorMessageId, blockId)

    const deactivatedAt = Date.now()
    for (const consumedBlockId of consumed) {
        const existingConsumedBlock = messagesState.blocksById.get(consumedBlockId)
        if (!existingConsumedBlock) {
            continue
        }

        const consumedBlock = getMutableCompressionBlock(messagesState, consumedBlockId)
        if (!consumedBlock) {
            continue
        }

        const wasActive = consumedBlock.active
        consumedBlock.active = false
        consumedBlock.deactivatedAt = deactivatedAt
        consumedBlock.deactivatedByBlockId = blockId
        // When a previously user-decompressed block is consumed by a new
        // rollup, the new rollup overrides the user's decompression intent:
        // b{consumedBlockId} is now superseded by b{blockId} and should no
        // longer be kept alive by compact as a deactivatedByUser GC root.
        consumedBlock.deactivatedByUser = false
        if (!consumedBlock.parentBlockIds.includes(blockId)) {
            consumedBlock.parentBlockIds.push(blockId)
        }

        if (wasActive) {
            messagesState.activeBlockIds.delete(consumedBlockId)
            const mappedBlockId = messagesState.activeByAnchorMessageId.get(
                consumedBlock.anchorMessageId,
            )
            if (mappedBlockId === consumedBlockId) {
                messagesState.activeByAnchorMessageId.delete(consumedBlock.anchorMessageId)
            }
        }
    }

    const removeActiveBlockId = (
        entry: { activeBlockIds: number[] },
        blockIdToRemove: number,
    ): void => {
        if (entry.activeBlockIds.length === 0) {
            return
        }
        entry.activeBlockIds = entry.activeBlockIds.filter((id) => id !== blockIdToRemove)
    }

    for (const consumedBlockId of consumed) {
        const consumedBlock = messagesState.blocksById.get(consumedBlockId)
        if (!consumedBlock) {
            continue
        }
        for (const messageId of consumedBlock.effectiveMessageIds) {
            const entry = getMutablePrunedMessageEntry(messagesState, messageId)
            if (!entry) {
                continue
            }
            removeActiveBlockId(entry, consumedBlockId)
        }
    }

    for (const messageId of selection.messageIds) {
        const tokenCount = selection.messageTokenById.get(messageId) || 0
        const existing = getMutablePrunedMessageEntry(messagesState, messageId)

        if (!existing) {
            messagesState.byMessageId.set(messageId, {
                tokenCount,
                allBlockIds: [blockId],
                activeBlockIds: [blockId],
            })
            continue
        }

        existing.tokenCount = Math.max(existing.tokenCount, tokenCount)
        if (!existing.allBlockIds.includes(blockId)) {
            existing.allBlockIds.push(blockId)
        }
        if (!existing.activeBlockIds.includes(blockId)) {
            existing.activeBlockIds.push(blockId)
        }
    }

    for (const messageId of block.effectiveMessageIds) {
        if (selection.messageTokenById.has(messageId)) {
            continue
        }

        const existing = getMutablePrunedMessageEntry(messagesState, messageId)
        if (!existing) {
            continue
        }
        if (!existing.allBlockIds.includes(blockId)) {
            existing.allBlockIds.push(blockId)
        }
        if (!existing.activeBlockIds.includes(blockId)) {
            existing.activeBlockIds.push(blockId)
        }
    }

    let compressedTokens = 0
    const newlyCompressedMessageIds: string[] = []
    for (const messageId of effectiveMessageIds) {
        const entry = messagesState.byMessageId.get(messageId)
        if (!entry) {
            continue
        }

        const isNowActive = entry.activeBlockIds.length > 0
        const wasActive = initiallyActiveMessages.has(messageId)

        if (isNowActive && !wasActive) {
            compressedTokens += entry.tokenCount
            newlyCompressedMessageIds.push(messageId)
        }
    }

    const newlyCompressedToolIds: string[] = []
    for (const toolId of effectiveToolIds) {
        if (!initiallyActiveToolIds.has(toolId)) {
            newlyCompressedToolIds.push(toolId)
        }
    }

    block.directMessageIds = [...newlyCompressedMessageIds]
    block.directToolIds = [...newlyCompressedToolIds]

    block.compressedTokens = compressedTokens
    const isRollup =
        consumed.length > 0 && compressedTokens === 0 && block.directMessageIds.length === 0

    if (isRollup) {
        let deactivatedSummaryTokens = 0
        for (const consumedBlockId of consumed) {
            const consumedBlock = messagesState.blocksById.get(consumedBlockId)
            if (!consumedBlock) continue
            deactivatedSummaryTokens += consumedBlock.summaryTokens
        }
        const netSaved = deactivatedSummaryTokens - block.summaryTokens
        block.summarySavingsTokens = netSaved
        if (netSaved > 0) {
            state.stats.pruneTokenCounter += netSaved
        }
    }

    state.stats.pruneTokenCounter += compressedTokens
    state.stats.totalPruneTokens += state.stats.pruneTokenCounter
    state.stats.pruneTokenCounter = 0

    return {
        compressedTokens,
        messageIds: selection.messageIds,
        newlyCompressedMessageIds,
        newlyCompressedToolIds,
    }
}
