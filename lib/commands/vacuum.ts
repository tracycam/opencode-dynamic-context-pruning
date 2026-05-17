/**
 * DCP Vacuum command handler.
 * Explicitly compacts persisted compression snapshots with a dedicated backup.
 */

import { copyFile, readdir, stat, unlink } from "node:fs/promises"
import { existsSync, statSync } from "node:fs"
import { basename, dirname } from "node:path"
import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import {
    createSessionState,
    getSessionFilePath,
    loadMessageIdState,
    loadSessionState,
    saveSessionState,
} from "../state"
import { compactPruneMessagesState } from "../state/gc"
import { withSessionLock } from "../state/lock"
import { loadPruneMap, loadPruneMessagesState } from "../state/utils"
import { sendIgnoredMessage } from "../ui/notification"
import { getCurrentParams } from "../token-utils"

const VACUUM_BACKUP_TTL_MS = 30 * 24 * 3600 * 1000
const GC_DISABLED_MESSAGE = "GC disabled by kill-switch; no-op"

export interface VacuumMetrics {
    blocks: number
    bytes: number
}

export interface VacuumReport {
    pre: VacuumMetrics
    post: VacuumMetrics
    blocks_removed: number
    bytes_saved: number
    snapshot_version: number
}

export interface VacuumCommandContext {
    client: any
    state: SessionState
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

function fileSize(filePath: string): number {
    return existsSync(filePath) ? statSync(filePath).size : 0
}

function formatVacuumMessage(report: VacuumReport): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      DCP Vacuum                           │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push(JSON.stringify(report, null, 2))

    return lines.join("\n")
}

async function cleanupStaleVacuumBackups(filePath: string, logger: Logger): Promise<void> {
    const directory = dirname(filePath)
    const prefix = `${basename(filePath)}.vacuum.bak.`

    let entries: string[]
    try {
        entries = await readdir(directory)
    } catch (error: any) {
        logger.warn("Failed to list vacuum backups", { error: error?.message })
        return
    }

    const cutoff = Date.now() - VACUUM_BACKUP_TTL_MS
    for (const entry of entries) {
        if (!entry.startsWith(prefix)) {
            continue
        }

        const backupPath = `${directory}/${entry}`
        try {
            const backupStat = await stat(backupPath)
            if (backupStat.mtimeMs >= cutoff) {
                continue
            }
            await unlink(backupPath)
            logger.info("Deleted stale vacuum backup", { backupPath })
        } catch (error: any) {
            logger.warn("Failed to clean up stale vacuum backup", {
                backupPath,
                error: error?.message,
            })
        }
    }
}

function hydrateFreshState(
    baseState: SessionState,
    sessionId: string,
    persisted: NonNullable<Awaited<ReturnType<typeof loadSessionState>>>,
): SessionState {
    const freshState = createSessionState()
    freshState.sessionId = sessionId
    freshState.isSubAgent = baseState.isSubAgent
    freshState.manualMode = baseState.manualMode
    freshState.compressPermission = baseState.compressPermission
    freshState.prune = {
        tools: loadPruneMap(persisted.prune.tools),
        messages: loadPruneMessagesState(persisted.prune.messages),
        snapshot: { version: persisted.prune.snapshot?.version ?? 0 },
    }
    freshState.nudges.contextLimitAnchors = new Set<string>(persisted.nudges.contextLimitAnchors || [])
    freshState.nudges.turnNudgeAnchors = new Set<string>(persisted.nudges.turnNudgeAnchors || [])
    freshState.nudges.iterationNudgeAnchors = new Set<string>(
        persisted.nudges.iterationNudgeAnchors || [],
    )
    freshState.stats = {
        pruneTokenCounter: persisted.stats?.pruneTokenCounter || 0,
        totalPruneTokens: persisted.stats?.totalPruneTokens || 0,
    }
    freshState.lastCompaction =
        typeof persisted.lastCompaction === "number" && Number.isFinite(persisted.lastCompaction)
            ? persisted.lastCompaction
            : 0
    freshState.messageIds = loadMessageIdState(persisted.messageIds)

    return freshState
}

function copyFreshStateToRuntime(runtimeState: SessionState, freshState: SessionState): void {
    runtimeState.prune = freshState.prune
    runtimeState.nudges = freshState.nudges
    runtimeState.stats = freshState.stats
    runtimeState.lastCompaction = freshState.lastCompaction
    runtimeState.messageIds = freshState.messageIds
}

export async function vacuumCommand(ctx: VacuumCommandContext): Promise<VacuumReport | null> {
    const { client, state, logger, sessionId, messages } = ctx
    const params = getCurrentParams(state, messages, logger)

    if (state.isSubAgent) {
        const message = "DCP vacuum skipped: subagent sessions cannot vacuum parent state."
        await sendIgnoredMessage(client, sessionId, message, params, logger)
        logger.info(message, { sessionId })
        return null
    }

    if (process.env.OPENCODE_DCP_GC === "0") {
        await sendIgnoredMessage(client, sessionId, GC_DISABLED_MESSAGE, params, logger)
        logger.info(GC_DISABLED_MESSAGE, { sessionId })
        return null
    }

    const report = await withSessionLock(sessionId, async () => {
        const filePath = getSessionFilePath(sessionId)
        const persisted = await loadSessionState(sessionId, logger, { migrate: false })
        if (persisted === null) {
            const emptyReport: VacuumReport = {
                pre: { blocks: 0, bytes: fileSize(filePath) },
                post: { blocks: 0, bytes: fileSize(filePath) },
                blocks_removed: 0,
                bytes_saved: 0,
                snapshot_version: 1,
            }
            return emptyReport
        }

        const freshState = hydrateFreshState(state, sessionId, persisted)
        const pre = {
            blocks: freshState.prune.messages.blocksById.size,
            bytes: fileSize(filePath),
        }
        const backupPath = `${filePath}.vacuum.bak.${new Date().toISOString()}`
        await copyFile(filePath, backupPath)
        await cleanupStaleVacuumBackups(filePath, logger)

        freshState.prune.messages = compactPruneMessagesState(freshState.prune.messages)
        freshState.prune.snapshot = { version: 1 }
        await saveSessionState(freshState, logger, persisted.sessionName, {
            alreadyLocked: true,
            pretty: false,
        })

        const post = {
            blocks: freshState.prune.messages.blocksById.size,
            bytes: fileSize(filePath),
        }
        const vacuumReport: VacuumReport = {
            pre,
            post,
            blocks_removed: pre.blocks - post.blocks,
            bytes_saved: pre.bytes - post.bytes,
            snapshot_version: 1,
        }

        copyFreshStateToRuntime(state, freshState)
        logger.info("Vacuum command completed", {
            sessionId,
            backupPath,
            report: vacuumReport,
        })

        return vacuumReport
    })

    await sendIgnoredMessage(client, sessionId, formatVacuumMessage(report), params, logger)
    return report
}

export const handleVacuumCommand = vacuumCommand
