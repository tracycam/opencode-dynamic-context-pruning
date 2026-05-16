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

function formatCleanupMessage(state: SessionState): string {
    const activeBlocks = Array.from(state.prune.messages.activeBlockIds)
        .map((blockId) => state.prune.messages.blocksById.get(blockId))
        .filter((block): block is CompressionBlock => block?.active === true)
        .sort((left, right) => left.blockId - right.blockId)

    const lines: string[] = []
    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      DCP Cleanup                          │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")

    if (activeBlocks.length === 0) {
        lines.push("No active compressed blocks are available to roll up.")
        return lines.join("\n")
    }

    const totalTokens = getActiveSummaryTokenUsage(state)
    const blockIds = activeBlocks.map((block) => block.blockId)
    lines.push(
        `Active compressed blocks: ${activeBlocks.length} (~${formatTokenCount(totalTokens)} total).`,
    )
    lines.push("")
    lines.push("Candidate rollup payload:")
    lines.push(
        `content: [{blockIds: [${blockIds.join(",")}], summary: "consolidated summary of the merged settled topics"}]`,
    )
    lines.push("")
    lines.push("Active blocks:")

    const idWidth = Math.max(...activeBlocks.map((block) => `b${block.blockId}`.length)) + 2
    const tokenWidth = Math.max(
        ...activeBlocks.map((block) => formatTokenCount(block.summaryTokens).length),
    ) + 2

    for (const block of activeBlocks) {
        const id = `b${block.blockId}`.padEnd(idWidth)
        const tokens = formatTokenCount(block.summaryTokens).padEnd(tokenWidth)
        const topic = block.topic.replace(/\s+/g, " ").trim() || "(no topic)"
        lines.push(`  ${id}${tokens}${topic}`)
    }

    lines.push("")
    lines.push(
        "Use blockIds rollup only for settled topics that no longer need separate block identities. The rollup summary must be plain text and must not contain (bN) references.",
    )

    return lines.join("\n")
}

export async function handleCleanupCommand(ctx: CleanupCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages, args } = ctx
    const params = getCurrentParams(state, messages, logger)

    if (args.length > 0) {
        await sendIgnoredMessage(client, sessionId, "Invalid arguments. Usage: /dcp cleanup", params, logger)
        return
    }

    syncCompressionBlocks(state, logger, messages, { authoritative: true })
    const message = formatCleanupMessage(state)
    await sendIgnoredMessage(client, sessionId, message, params, logger)

    logger.info("Cleanup command executed", {
        activeBlockCount: state.prune.messages.activeBlockIds.size,
        activeSummaryTokens: getActiveSummaryTokenUsage(state),
    })
}
