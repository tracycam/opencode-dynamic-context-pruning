import type { SessionState, WithParts } from "../../state"
import {
    computeUntrackedRanges,
    LARGE_UNTRACKED_TOKEN_THRESHOLD,
} from "../../state/coverage"
import { getActiveSummaryTokenUsage } from "../../state/utils"

export const ACTIVE_BLOCK_ROLLUP_NUDGE_THRESHOLD = 5

function formatApproxTokensK(tokens: number): string {
    return `${Math.round(tokens / 1000)}K`
}

export function buildCompressedBlockGuidance(state: SessionState, messages: WithParts[] = []): string {
    const refs = Array.from(state.prune.messages.activeBlockIds)
        .filter((id) => Number.isInteger(id) && id > 0)
        .sort((a, b) => a - b)
        .map((id) => `b${id}`)
    const blockCount = refs.length
    const blockList = blockCount > 0 ? refs.join(", ") : "none"
    const activeSummaryTokens = getActiveSummaryTokenUsage(state)
    const guidance = [
        "Compressed block context:",
        `- Active compressed blocks in this session: ${blockCount} (${blockList})`,
        "- If your selected compression range includes any listed block, include each required placeholder exactly once in the summary using `(bN)`.",
    ]

    if (blockCount > ACTIVE_BLOCK_ROLLUP_NUDGE_THRESHOLD) {
        guidance.push(
            `- Currently: ${blockCount} active compressed blocks totaling ${activeSummaryTokens.toLocaleString()} tokens.`,
            '- If many old blocks cover settled topics, consider rolling them up: `content: [{blockIds: [1,2,3], summary: "consolidated summary of the merged settled topics"}]`',
        )
    }

    const coverage = computeUntrackedRanges(state, messages)
    if (coverage.totalUntrackedTokens > LARGE_UNTRACKED_TOKEN_THRESHOLD) {
        const largestRanges = coverage.ranges
            .map((range, index) => ({ range, index }))
            .sort((left, right) => {
                const tokenDelta = right.range.approxTokens - left.range.approxTokens
                return tokenDelta !== 0 ? tokenDelta : left.index - right.index
            })
            .slice(0, 3)
            .sort((left, right) => left.index - right.index)

        guidance.push(
            `- Untracked messages (NOT yet compressed): ${coverage.totalUntrackedCount} msgs, ~${formatApproxTokensK(coverage.totalUntrackedTokens)} tokens`,
            "- Largest untracked ranges:",
            ...largestRanges.map(
                ({ range }) =>
                    `    - ${range.startId}-${range.endId} (${range.messageCount} msgs, ~${formatApproxTokensK(range.approxTokens)} tokens)`,
            ),
            "- Recommended: select a SINGLE wide range covering older settled history this turn; multi-turn drip-compression leaves accumulating context.",
        )
    }

    return guidance.join("\n")
}

export function renderMessagePriorityGuidance(priorityLabel: string, refs: string[]): string {
    const refList = refs.length > 0 ? refs.join(", ") : "none"

    return [
        "Message priority context:",
        "- Higher-priority older messages consume more context and should be compressed right away if it is safe to do so.",
        `- ${priorityLabel}-priority message IDs before this point: ${refList}`,
    ].join("\n")
}

export function appendGuidanceToDcpTag(nudgeText: string, guidance: string): string {
    if (!guidance.trim()) {
        return nudgeText
    }

    const closeTag = "</dcp-system-reminder>"
    const closeTagIndex = nudgeText.lastIndexOf(closeTag)

    if (closeTagIndex === -1) {
        return nudgeText
    }

    const beforeClose = nudgeText.slice(0, closeTagIndex).trimEnd()
    const afterClose = nudgeText.slice(closeTagIndex)
    return `${beforeClose}\n\n${guidance}\n${afterClose}`
}
