import type { SessionState } from "../../state"
import { getActiveSummaryTokenUsage } from "../../state/utils"

export const ACTIVE_BLOCK_ROLLUP_NUDGE_THRESHOLD = 5

export function buildCompressedBlockGuidance(state: SessionState): string {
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
