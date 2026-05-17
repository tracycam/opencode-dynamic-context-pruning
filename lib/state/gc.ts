import type { CompressionBlock, PrunedMessageEntry, PruneMessagesState } from "./types"

function cloneNumberArray(value: number[] | undefined): number[] | undefined {
    return value === undefined ? undefined : [...value]
}

function cloneStringArray(value: string[]): string[] {
    return [...value]
}

function cloneCompressionBlock(block: CompressionBlock): CompressionBlock {
    return {
        ...block,
        refBlockIds: cloneNumberArray(block.refBlockIds),
        includedBlockIds: cloneNumberArray(block.includedBlockIds) ?? [],
        consumedBlockIds: cloneNumberArray(block.consumedBlockIds) ?? [],
        parentBlockIds: cloneNumberArray(block.parentBlockIds) ?? [],
        directMessageIds: cloneStringArray(block.directMessageIds),
        directToolIds: cloneStringArray(block.directToolIds),
        effectiveMessageIds: cloneStringArray(block.effectiveMessageIds),
        effectiveToolIds: cloneStringArray(block.effectiveToolIds),
    }
}

function warnMissingRef(blockId: number, refBlockId: number): void {
    console.warn(
        `[dcp] compactPruneMessagesState warning: missing refBlockId ${refBlockId} referenced by blockId ${blockId}`,
    )
}

function warnMissingRoot(blockId: number): void {
    console.warn(`[dcp] compactPruneMessagesState warning: missing root blockId ${blockId}`)
}

function collectLiveBlockIds(messagesState: PruneMessagesState): Set<number> {
    const live = new Set<number>()
    const stack: number[] = []

    for (const blockId of messagesState.activeBlockIds) {
        stack.push(blockId)
    }
    for (const block of messagesState.blocksById.values()) {
        if (block.deactivatedByUser) {
            stack.push(block.blockId)
        }
    }

    while (stack.length > 0) {
        const blockId = stack.pop()
        if (blockId === undefined || live.has(blockId)) {
            continue
        }

        const block = messagesState.blocksById.get(blockId)
        if (!block) {
            warnMissingRoot(blockId)
            continue
        }

        live.add(blockId)
        for (const refBlockId of block.refBlockIds ?? []) {
            if (!messagesState.blocksById.has(refBlockId)) {
                warnMissingRef(blockId, refBlockId)
                continue
            }
            if (!live.has(refBlockId)) {
                stack.push(refBlockId)
            }
        }
    }

    return live
}

function filterLiveBlockIds(blockIds: number[], live: Set<number>): number[] {
    return blockIds.filter((blockId) => live.has(blockId))
}

function shouldDropEntry(entry: PrunedMessageEntry): boolean {
    return entry.allBlockIds.length === 0 && entry.activeBlockIds.length === 0 && entry.tokenCount === 0
}

/**
 * Compact a prune-message state into the current reachable snapshot.
 *
 * Contract α reachability: roots are every top-level active block plus every
 * `deactivatedByUser` block in `blocksById`. Reachability follows
 * `refBlockIds` only because the renderer treats that field as the
 * authoritative structural child allowlist; `consumedBlockIds` is supersession
 * metadata and is intentionally not traversed.
 *
 * Contract β by-message rebuild: `byMessageId` entries are copied from the old
 * map with `allBlockIds` filtered to the live block set, then
 * `activeBlockIds` derived from that filtered list and the rebuilt top-level
 * active set; per-message `tokenCount` is preserved. Entries are dropped only
 * when both block-id arrays are empty and `tokenCount` is zero. This composes
 * with the partial rebuild in `messages/sync.ts:107-114`: sync sanitizes/adds
 * current message coverage, while compact only removes block references that
 * are no longer reachable.
 *
 * The helper is pure with respect to its input: it returns a new state object
 * with new maps, sets, entries, and block/array copies. It preserves block IDs,
 * `nextBlockId`, and `nextRunId`, and is idempotent: compacting an already
 * compacted result produces the same state.
 */
export function compactPruneMessagesState(messagesState: PruneMessagesState): PruneMessagesState {
    const live = collectLiveBlockIds(messagesState)

    const blocksById = new Map<number, CompressionBlock>()
    for (const [blockId, block] of messagesState.blocksById) {
        if (live.has(blockId)) {
            blocksById.set(blockId, cloneCompressionBlock(block))
        }
    }

    const activeBlockIds = new Set<number>()
    for (const [blockId, block] of blocksById) {
        if (block.active === true) {
            activeBlockIds.add(blockId)
        }
    }

    const byMessageId = new Map<string, PrunedMessageEntry>()
    for (const [messageId, entry] of messagesState.byMessageId) {
        const allBlockIds = filterLiveBlockIds(entry.allBlockIds, live)
        const activeEntryBlockIds = allBlockIds.filter((blockId) => activeBlockIds.has(blockId))
        const nextEntry: PrunedMessageEntry = {
            tokenCount: entry.tokenCount,
            allBlockIds,
            activeBlockIds: activeEntryBlockIds,
        }

        if (!shouldDropEntry(nextEntry)) {
            byMessageId.set(messageId, nextEntry)
        }
    }

    const activeByAnchorMessageId = new Map<string, number>()
    for (const [anchorMessageId, blockId] of messagesState.activeByAnchorMessageId) {
        const block = blocksById.get(blockId)
        if (block?.active === true) {
            activeByAnchorMessageId.set(anchorMessageId, blockId)
        }
    }

    return {
        byMessageId,
        blocksById,
        activeBlockIds,
        activeByAnchorMessageId,
        nextBlockId: messagesState.nextBlockId,
        nextRunId: messagesState.nextRunId,
    }
}
