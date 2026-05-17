import { isIgnoredUserMessage } from "../messages/query"
import { countAllMessageTokens } from "../token-utils"
import type { SessionState, WithParts } from "./types"

export interface UntrackedCoverage {
    ranges: Array<{
        startId: string
        endId: string
        messageCount: number
        approxTokens: number
    }>
    totalUntrackedCount: number
    totalUntrackedTokens: number
}

export const LARGE_UNTRACKED_TOKEN_THRESHOLD = 50_000

export function computeUntrackedRanges(
    _state: SessionState,
    _messages: WithParts[],
): UntrackedCoverage {
    const ranges: UntrackedCoverage["ranges"] = []
    let currentRange: UntrackedCoverage["ranges"][number] | null = null

    const closeCurrentRange = () => {
        if (currentRange) {
            ranges.push(currentRange)
            currentRange = null
        }
    }

    for (const message of _messages) {
        if (isIgnoredUserMessage(message)) {
            continue
        }

        if (!_state.messageIds.byRawId.has(message.info.id)) {
            continue
        }

        // byMessageId: rebuilt by lib/state/gc.ts; preserved fields: activeBlockIds (PC-activeBlockIds-derived)
        const entry = _state.prune.messages.byMessageId.get(message.info.id)
        const isUntracked = !entry || entry.activeBlockIds.length === 0

        if (!isUntracked) {
            closeCurrentRange()
            continue
        }

        const approxTokens = countAllMessageTokens(message)
        if (!currentRange) {
            currentRange = {
                startId: message.info.id,
                endId: message.info.id,
                messageCount: 1,
                approxTokens,
            }
            continue
        }

        currentRange.endId = message.info.id
        currentRange.messageCount += 1
        currentRange.approxTokens += approxTokens
    }

    closeCurrentRange()

    return {
        ranges,
        totalUntrackedCount: ranges.reduce((total, range) => total + range.messageCount, 0),
        totalUntrackedTokens: ranges.reduce((total, range) => total + range.approxTokens, 0),
    }
}
