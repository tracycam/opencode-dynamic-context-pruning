import type { Logger } from "../logger"
import type { CompressionBlock, SessionState, WithParts } from "../state"
import { syncCompressionBlocks } from "../messages"
import { getActiveSummaryTokenUsage } from "../state/utils"
import { getCurrentParams } from "../token-utils"
import { sendIgnoredMessage } from "../ui/notification"
import { formatTokenCount } from "../ui/utils"

export interface CleanupCommandContext {
    client: any
    state: SessionState
    logger: Logger
    sessionId: string
    messages: WithParts[]
    args: string[]
}

export interface CleanupCommandResult {
    /** Prompt to inject as the model-facing user message via pendingManualTrigger.
     *  null means no trigger should be issued (e.g. nothing to roll up or invalid args). */
    prompt: string | null
}

function getActiveBlocks(state: SessionState): CompressionBlock[] {
    return Array.from(state.prune.messages.activeBlockIds)
        .map((blockId) => state.prune.messages.blocksById.get(blockId))
        .filter((block): block is CompressionBlock => block?.active === true)
        .sort((left, right) => left.blockId - right.blockId)
}

function formatActiveBlocksTable(activeBlocks: CompressionBlock[]): string[] {
    const idWidth = Math.max(...activeBlocks.map((block) => `b${block.blockId}`.length)) + 2
    const tokenWidth =
        Math.max(...activeBlocks.map((block) => formatTokenCount(block.summaryTokens).length)) + 2

    return activeBlocks.map((block) => {
        const id = `b${block.blockId}`.padEnd(idWidth)
        const tokens = formatTokenCount(block.summaryTokens).padEnd(tokenWidth)
        const topic = block.topic.replace(/\s+/g, " ").trim() || "(no topic)"
        return `  ${id}${tokens}${topic}`
    })
}

/**
 * Builds the model-facing trigger prompt that replaces the user's `/dcp cleanup`
 * message via applyPendingManualTrigger. Returns null when there is nothing to
 * roll up so the caller can short-circuit without nudging the model.
 */
export function buildCleanupTriggerPrompt(state: SessionState): string | null {
    const activeBlocks = getActiveBlocks(state)
    if (activeBlocks.length === 0) {
        return null
    }

    const totalTokens = getActiveSummaryTokenUsage(state)
    const blockIds = activeBlocks.map((block) => block.blockId)
    const tableLines = formatActiveBlocksTable(activeBlocks)

    const lines: string[] = []
    lines.push("<cleanup triggered manually>")
    lines.push("")
    lines.push(
        "Manual mode trigger received. You must now use the compress tool with a blockIds rollup.",
    )
    lines.push("")
    lines.push(
        `Active compressed blocks in this session: ${activeBlocks.length} (~${formatTokenCount(totalTokens)} total tokens).`,
    )
    lines.push("")
    lines.push("Active blocks:")
    lines.push(...tableLines)
    lines.push("")
    lines.push(
        "Decide which blocks cover settled topics that no longer need separate block identities, and merge them via the compress tool using the blockIds rollup form:",
    )
    lines.push("")
    lines.push(
        `  content: [{blockIds: [${blockIds.slice(0, 3).join(",")}${blockIds.length > 3 ? ",..." : ""}], summary: "consolidated summary of the merged settled topics"}]`,
    )
    lines.push("")
    lines.push("Rules:")
    lines.push(
        "- The rollup summary MUST be plain text. Do NOT include (bN) references in a blockIds rollup summary — they will be rejected.",
    )
    lines.push(
        "- Group related blocks by topic. Multiple rollup entries in one compress call are allowed.",
    )
    lines.push("- Skip blocks that are still actively relevant to ongoing work.")
    lines.push(
        "- If after review nothing should be rolled up, return a brief explanation instead of calling compress.",
    )
    lines.push("")
    lines.push(
        "After calling compress, return a brief explanation of which blocks were rolled up and why.",
    )

    return lines.join("\n")
}

/**
 * Handles the `/dcp cleanup` slash command.
 *
 * On success, refreshes block state and returns a model-facing trigger prompt
 * that the caller writes into state.pendingManualTrigger so the next chat.params
 * cycle rewrites the user's slash-command message into a real model nudge.
 *
 * When there is nothing to roll up, sends a TUI-only notice and returns
 * { prompt: null } so the caller can suppress the trigger.
 */
export async function handleCleanupCommand(
    ctx: CleanupCommandContext,
): Promise<CleanupCommandResult> {
    const { client, state, logger, sessionId, messages, args } = ctx
    const params = getCurrentParams(state, messages, logger)

    if (args.length > 0) {
        await sendIgnoredMessage(
            client,
            sessionId,
            "Invalid arguments. Usage: /dcp cleanup",
            params,
            logger,
        )
        return { prompt: null }
    }

    syncCompressionBlocks(state, logger, messages, { authoritative: true })
    const prompt = buildCleanupTriggerPrompt(state)

    if (prompt === null) {
        await sendIgnoredMessage(
            client,
            sessionId,
            "No active compressed blocks are available to roll up.",
            params,
            logger,
        )
        logger.info("Cleanup command: nothing to roll up", {
            activeBlockCount: state.prune.messages.activeBlockIds.size,
        })
        return { prompt: null }
    }

    logger.info("Cleanup command triggered", {
        activeBlockCount: state.prune.messages.activeBlockIds.size,
        activeSummaryTokens: getActiveSummaryTokenUsage(state),
    })

    return { prompt }
}
