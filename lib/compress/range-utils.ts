import type { CompressionBlock, SessionState } from "../state"
import { extractBlockPlaceholders } from "../message-ids"
import { stripCompactMarkers } from "./dedup"
import { resolveAnchorMessageId, resolveBoundaryIds, resolveSelection } from "./search"
import type {
    BoundaryReference,
    CompressBlockRollupEntry,
    CompressRangeBoundaryEntry,
    CompressRangeToolArgs,
    InjectedSummaryResult,
    ParsedBlockPlaceholder,
    ResolvedRangeCompression,
    SearchContext,
} from "./types"

const BLOCK_PLACEHOLDER_REGEX = /\(b(\d+)\)|\{block_(\d+)\}/gi

export class ValidationError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "ValidationError"
    }
}

export function validateArgs(args: CompressRangeToolArgs): void {
    if (typeof args.topic !== "string" || args.topic.trim().length === 0) {
        throw new Error("topic is required and must be a non-empty string")
    }

    if (!Array.isArray(args.content) || args.content.length === 0) {
        throw new Error("content is required and must be a non-empty array")
    }

    for (let index = 0; index < args.content.length; index++) {
        const entry = args.content[index]
        const rawEntry = entry as
            | (Partial<CompressRangeBoundaryEntry> & Partial<CompressBlockRollupEntry>)
            | undefined
        const prefix = `content[${index}]`
        const hasStartId = rawEntry?.startId !== undefined
        const hasEndId = rawEntry?.endId !== undefined
        const hasRangeSelector = hasStartId || hasEndId
        const hasBlockSelector = rawEntry?.blockIds !== undefined

        if ((hasRangeSelector && hasBlockSelector) || (!hasRangeSelector && !hasBlockSelector)) {
            throw new Error(
                `${prefix} must include exactly one selector: startId/endId or blockIds`,
            )
        }

        if (hasRangeSelector) {
            if (typeof rawEntry?.startId !== "string" || rawEntry.startId.trim().length === 0) {
                throw new Error(`${prefix}.startId is required and must be a non-empty string`)
            }

            if (typeof rawEntry?.endId !== "string" || rawEntry.endId.trim().length === 0) {
                throw new Error(`${prefix}.endId is required and must be a non-empty string`)
            }
        } else {
            if (!Array.isArray(rawEntry?.blockIds) || rawEntry.blockIds.length === 0) {
                throw new Error(`${prefix}.blockIds is required and must be a non-empty array`)
            }

            const seenBlockIds = new Set<number>()
            for (const blockId of rawEntry.blockIds) {
                if (!Number.isInteger(blockId) || blockId <= 0) {
                    throw new Error(`${prefix}.blockIds must contain only positive integers`)
                }
                if (seenBlockIds.has(blockId)) {
                    throw new Error(`${prefix}.blockIds contains duplicate block ID ${blockId}`)
                }
                seenBlockIds.add(blockId)
            }
        }

        if (typeof rawEntry?.summary !== "string" || rawEntry.summary.trim().length === 0) {
            throw new Error(`${prefix}.summary is required and must be a non-empty string`)
        }
    }
}

function assertRollupSummaryHasNoBlockRefs(summary: string): void {
    const cleaned = stripCompactMarkers(summary)
    if (extractBlockPlaceholders(cleaned).length > 0) {
        throw new Error(
            "block rollup summary cannot contain (bN) references; describe the merged content as plain text",
        )
    }
}

export function resolveBlockRollupEntry(
    entry: CompressBlockRollupEntry,
    index: number,
    searchContext: SearchContext,
    state: SessionState,
): ResolvedRangeCompression {
    assertRollupSummaryHasNoBlockRefs(entry.summary)

    const consumedBlockIds: number[] = []
    const consumedBlocks: CompressionBlock[] = []
    const seenBlockIds = new Set<number>()

    for (const blockId of entry.blockIds) {
        if (!Number.isInteger(blockId) || blockId <= 0) {
            throw new Error(`content[${index}].blockIds must contain only positive integers`)
        }
        if (seenBlockIds.has(blockId)) {
            throw new Error(`content[${index}].blockIds contains duplicate block ID ${blockId}`)
        }
        seenBlockIds.add(blockId)

        const persistedBlock = state.prune.messages.blocksById.get(blockId)
        if (!persistedBlock) {
            throw new Error(`content[${index}].blockIds references unknown block ID ${blockId}`)
        }

        const activeBlock = searchContext.summaryByBlockId.get(blockId)
        if (!persistedBlock.active || !activeBlock) {
            throw new Error(`content[${index}].blockIds references inactive block ID ${blockId}`)
        }

        consumedBlockIds.push(blockId)
        consumedBlocks.push(activeBlock)
    }

    const references = consumedBlocks.map((block) => {
        const rawIndex = searchContext.rawIndexById.get(block.anchorMessageId)
        if (rawIndex === undefined) {
            throw new Error(
                `content[${index}].blockIds references block ID ${block.blockId} whose anchor message is not available in the current conversation context`,
            )
        }
        return {
            kind: "compressed-block" as const,
            rawIndex,
            blockId: block.blockId,
            anchorMessageId: block.anchorMessageId,
        }
    })

    references.sort((left, right) => left.rawIndex - right.rawIndex || left.blockId - right.blockId)
    const startReference = references[0]
    const endReference = references[references.length - 1]
    if (!startReference || !endReference) {
        throw new Error(`content[${index}].blockIds must contain at least one active block ID`)
    }

    const effectiveMessageIds = new Set<string>()
    const effectiveToolIds = new Set<string>()
    for (const block of consumedBlocks) {
        for (const messageId of block.effectiveMessageIds) {
            effectiveMessageIds.add(messageId)
        }
        for (const toolId of block.effectiveToolIds) {
            effectiveToolIds.add(toolId)
        }
    }

    return {
        index,
        source: "block-rollup",
        entry: {
            blockIds: [...consumedBlockIds],
            summary: entry.summary,
        },
        selection: {
            startReference,
            endReference,
            messageIds: [...effectiveMessageIds],
            messageTokenById: new Map(),
            toolIds: [...effectiveToolIds],
            requiredBlockIds: [],
        },
        anchorMessageId: startReference.anchorMessageId || consumedBlocks[0]?.anchorMessageId || "",
        consumedBlockIds,
    }
}

export function resolveRanges(
    args: CompressRangeToolArgs,
    searchContext: SearchContext,
    state: SessionState,
): ResolvedRangeCompression[] {
    return args.content.map((entry, index) => {
        if ("blockIds" in entry) {
            return resolveBlockRollupEntry(entry, index, searchContext, state)
        }
        const normalizedEntry = {
            startId: entry.startId.trim(),
            endId: entry.endId.trim(),
            summary: entry.summary,
        }

        const { startReference, endReference } = resolveBoundaryIds(
            searchContext,
            state,
            normalizedEntry.startId,
            normalizedEntry.endId,
        )
        const selection = resolveSelection(searchContext, startReference, endReference)

        return {
            index,
            source: "range",
            entry: normalizedEntry,
            selection,
            anchorMessageId: resolveAnchorMessageId(startReference),
            consumedBlockIds: [],
        }
    })
}

export function validateNonOverlapping(plans: ResolvedRangeCompression[]): void {
    const issues: string[] = []

    for (let leftIndex = 0; leftIndex < plans.length; leftIndex++) {
        const previous = plans[leftIndex]
        if (!previous) {
            continue
        }
        for (let rightIndex = leftIndex + 1; rightIndex < plans.length; rightIndex++) {
            const current = plans[rightIndex]
            if (!current) {
                continue
            }

            const duplicateBlockId = previous.consumedBlockIds.find((blockId) =>
                current.consumedBlockIds.includes(blockId),
            )
            if (duplicateBlockId !== undefined) {
                issues.push(
                    `content[${previous.index}] and content[${current.index}] both consume block ID ${duplicateBlockId}. A block can only be rolled up once in a single compress call.`,
                )
                continue
            }

            const previousLabel = formatPlanLabel(previous)
            const currentLabel = formatPlanLabel(current)

            if (previous.source === "range" && current.source === "range") {
                const first =
                    previous.selection.startReference.rawIndex <= current.selection.startReference.rawIndex
                        ? previous
                        : current
                const second = first === previous ? current : previous
                if (second.selection.startReference.rawIndex <= first.selection.endReference.rawIndex) {
                    issues.push(
                        `content[${first.index}] (${formatPlanLabel(first)}) overlaps content[${second.index}] (${formatPlanLabel(second)}). Overlapping ranges cannot be compressed in the same batch.`,
                    )
                }
                continue
            }

            if (hasEffectiveMessageOverlap(previous, current)) {
                issues.push(
                    `content[${previous.index}] (${previousLabel}) overlaps content[${current.index}] (${currentLabel}) by effective messages. Overlapping ranges cannot be compressed in the same batch.`,
                )
            }
        }
    }

    if (issues.length > 0) {
        throw new Error(
            issues.length === 1 ? issues[0] : issues.map((issue) => `- ${issue}`).join("\n"),
        )
    }
}

function formatPlanLabel(plan: ResolvedRangeCompression): string {
    return plan.source === "range"
        ? `${plan.entry.startId}..${plan.entry.endId}`
        : `blocks ${plan.entry.blockIds.join(",")}`
}

function hasEffectiveMessageOverlap(
    left: ResolvedRangeCompression,
    right: ResolvedRangeCompression,
): boolean {
    const leftMessages = new Set(left.selection.messageIds)
    for (const messageId of right.selection.messageIds) {
        if (leftMessages.has(messageId)) {
            return true
        }
    }
    return false
}

export function parseBlockPlaceholders(summary: string): ParsedBlockPlaceholder[] {
    const placeholders: ParsedBlockPlaceholder[] = []
    const regex = new RegExp(BLOCK_PLACEHOLDER_REGEX)

    let match: RegExpExecArray | null = regex.exec(summary)
    while (match !== null) {
        const full = match[0]
        const blockIdPart = match[1] || match[2]
        const parsed = Number.parseInt(blockIdPart, 10)
        if (!Number.isInteger(parsed)) {
            continue
        }

        placeholders.push({
            raw: full,
            blockId: parsed,
            startIndex: match.index,
            endIndex: match.index + full.length,
        })
        match = regex.exec(summary)
    }

    return placeholders
}

export function validateSummaryPlaceholders(
    placeholders: ParsedBlockPlaceholder[],
    requiredBlockIds: number[],
    newBlockId: number,
    startReference: BoundaryReference,
    endReference: BoundaryReference,
    summaryByBlockId: Map<number, CompressionBlock>,
): number[] {
    const boundaryOptionalIds = new Set<number>()
    if (startReference.kind === "compressed-block") {
        if (startReference.blockId === undefined) {
            throw new Error("Failed to map boundary matches back to raw messages")
        }
        boundaryOptionalIds.add(startReference.blockId)
    }
    if (endReference.kind === "compressed-block") {
        if (endReference.blockId === undefined) {
            throw new Error("Failed to map boundary matches back to raw messages")
        }
        boundaryOptionalIds.add(endReference.blockId)
    }

    const strictRequiredIds = requiredBlockIds.filter((id) => !boundaryOptionalIds.has(id))
    const requiredSet = new Set(requiredBlockIds)
    const keptPlaceholderIds = new Set<number>()
    const validPlaceholders: ParsedBlockPlaceholder[] = []

    for (const placeholder of placeholders) {
        const placeholderId = placeholder.blockId

        if (placeholderId === undefined) {
            continue
        }

        if (placeholderId === newBlockId) {
            throw new ValidationError("self-ref")
        }

        if (placeholderId >= newBlockId) {
            throw new ValidationError("forward-ref")
        }

        if (!summaryByBlockId.has(placeholderId)) {
            console.warn(`Compressed block placeholder missing from summary map: (b${placeholderId})`)
            continue
        }

        if (!requiredSet.has(placeholderId) || keptPlaceholderIds.has(placeholderId)) {
            continue
        }

        validPlaceholders.push(placeholder)
        keptPlaceholderIds.add(placeholderId)
    }

    placeholders.length = 0
    placeholders.push(...validPlaceholders)

    return strictRequiredIds.filter((id) => !keptPlaceholderIds.has(id))
}

export function injectBlockPlaceholders(
    summary: string,
    placeholders: ParsedBlockPlaceholder[],
    summaryByBlockId: Map<number, CompressionBlock>,
    startReference: BoundaryReference,
    endReference: BoundaryReference,
    consumedBlockIds: Set<number>,
): InjectedSummaryResult {
    let cursor = 0
    let expanded = summary
    const consumed: number[] = []
    const consumedSeen = new Set<number>()

    if (placeholders.length > 0) {
        expanded = ""
        for (const placeholder of placeholders) {
            const target = summaryByBlockId.get(placeholder.blockId)
            if (!target) {
                throw new Error(`Compressed block not found: (b${placeholder.blockId})`)
            }

            expanded += summary.slice(cursor, placeholder.startIndex)
            expanded += consumedBlockIds.has(placeholder.blockId)
                ? `(b${placeholder.blockId}) — existing compressed block [topic: "${target.topic || "untitled"}"] — preserve this token exactly, do not expand or paraphrase`
                : `(b${placeholder.blockId}) — preserved compressed block — do not paraphrase or replace`
            cursor = placeholder.endIndex

            if (!consumedSeen.has(placeholder.blockId)) {
                consumedSeen.add(placeholder.blockId)
                consumed.push(placeholder.blockId)
            }
        }

        expanded += summary.slice(cursor)
    }

    expanded = injectBoundarySummary(
        expanded,
        startReference,
        "start",
        summaryByBlockId,
        consumedBlockIds,
        consumed,
        consumedSeen,
    )
    expanded = injectBoundarySummary(
        expanded,
        endReference,
        "end",
        summaryByBlockId,
        consumedBlockIds,
        consumed,
        consumedSeen,
    )

    return {
        expandedSummary: expanded,
        consumedBlockIds: consumed,
    }
}

export function appendMissingBlockSummaries(
    summary: string,
    missingBlockIds: number[],
    summaryByBlockId: Map<number, CompressionBlock>,
    consumedBlockIds: number[],
): InjectedSummaryResult {
    const consumedSeen = new Set<number>(consumedBlockIds)
    const consumed = [...consumedBlockIds]

    const missingSummaries: string[] = []
    for (const blockId of missingBlockIds) {
        if (consumedSeen.has(blockId)) {
            continue
        }

        const target = summaryByBlockId.get(blockId)
        if (!target) {
            throw new Error(`Compressed block not found: (b${blockId})`)
        }

        missingSummaries.push(
            `\n### (b${blockId})\n(b${blockId}) — existing compressed block [topic: "${target.topic || "untitled"}"] — preserve this token exactly, do not expand or paraphrase`,
        )
        consumedSeen.add(blockId)
        consumed.push(blockId)
    }

    if (missingSummaries.length === 0) {
        return {
            expandedSummary: summary,
            consumedBlockIds: consumed,
        }
    }

    const heading =
        "\n\nThe following previously compressed summaries were also part of this conversation section:"

    return {
        expandedSummary: summary + heading + missingSummaries.join(""),
        consumedBlockIds: consumed,
    }
}

function injectBoundarySummary(
    summary: string,
    reference: BoundaryReference,
    position: "start" | "end",
    summaryByBlockId: Map<number, CompressionBlock>,
    consumedBlockIds: Set<number>,
    consumed: number[],
    consumedSeen: Set<number>,
): string {
    if (reference.kind !== "compressed-block" || reference.blockId === undefined) {
        return summary
    }
    if (consumedSeen.has(reference.blockId)) {
        return summary
    }

    const target = summaryByBlockId.get(reference.blockId)
    if (!target) {
        throw new Error(`Compressed block not found: (b${reference.blockId})`)
    }

    const injectedBody = consumedBlockIds.has(reference.blockId)
        ? `(b${reference.blockId}) — existing compressed block [topic: "${target.topic || "untitled"}"] — preserve this token exactly, do not expand or paraphrase`
        : `(b${reference.blockId}) — preserved compressed block — do not paraphrase or replace`
    const left = position === "start" ? injectedBody.trim() : summary.trim()
    const right = position === "start" ? summary.trim() : injectedBody.trim()
    const next = !left ? right : !right ? left : `${left}\n\n${right}`

    consumedSeen.add(reference.blockId)
    consumed.push(reference.blockId)
    return next
}
