/**
 * State persistence module for DCP plugin.
 * Persists pruned tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: ~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json
 */

import * as fs from "fs/promises"
import { existsSync } from "fs"
import { homedir } from "os"
import { basename, dirname, join } from "path"
import type { CompressionBlock, MessageIdState, PrunedMessageEntry, SessionState, SessionStats } from "./types"
import type { Logger } from "../logger"
import { rateLimitedWarn } from "../logger"
import { withSessionLock } from "./lock"
import { compactPruneMessagesState } from "./gc"
import { loadPruneMessagesState, serializePruneMessagesState } from "./utils"

/** Prune state as stored on disk */
export interface PersistedPruneMessagesState {
    // byMessageId: rebuilt by lib/state/gc.ts; preserved fields: tokenCount, allBlockIds, activeBlockIds (PC-persistence-roundtrip, PC-no-drop-active)
    byMessageId: Record<string, PrunedMessageEntry>
    blocksById: Record<string, CompressionBlock>
    activeBlockIds: number[]
    activeByAnchorMessageId: Record<string, number>
    nextBlockId: number
    nextRunId: number
}

export interface PersistedPrune {
    tools?: Record<string, number>
    messages?: PersistedPruneMessagesState
    /**
     * Prune snapshot marker.
     * version 0 = legacy pre-GC; version 1 = compacted reachability snapshot.
     */
    snapshot?: {
        version: number
    }
}

export interface PersistedNudges {
    contextLimitAnchors: string[]
    turnNudgeAnchors?: string[]
    iterationNudgeAnchors?: string[]
}

export interface PersistedMessageIds {
    byRawId: Record<string, string>
    nextRef: number
}

const MESSAGE_REF_REGEX = /^m\d{4}$/
const MESSAGE_REF_MIN_INDEX = 1
const MESSAGE_REF_MAX_INDEX = 9999
const MESSAGE_REF_LIMIT = MESSAGE_REF_MAX_INDEX + 1

function parsePersistedMessageRef(ref: string): number | null {
    if (!MESSAGE_REF_REGEX.test(ref)) {
        return null
    }
    const index = Number.parseInt(ref.slice(1), 10)
    if (index < MESSAGE_REF_MIN_INDEX || index > MESSAGE_REF_MAX_INDEX) {
        return null
    }
    return index
}

export function loadMessageIdState(persisted?: PersistedMessageIds): MessageIdState {
    const state: MessageIdState = {
        byRawId: new Map<string, string>(),
        byRef: new Map<string, string>(),
        nextRef: 1,
    }

    if (!persisted || typeof persisted !== "object") {
        return state
    }

    let maxValidRefIndex = 0
    const byRawId = persisted.byRawId
    if (byRawId && typeof byRawId === "object") {
        for (const [rawId, ref] of Object.entries(byRawId)) {
            if (typeof rawId !== "string" || rawId.length === 0 || typeof ref !== "string") {
                continue
            }

            const refIndex = parsePersistedMessageRef(ref)
            if (refIndex === null || state.byRef.has(ref)) {
                continue
            }

            state.byRawId.set(rawId, ref)
            state.byRef.set(ref, rawId)
            maxValidRefIndex = Math.max(maxValidRefIndex, refIndex)
        }
    }

    const persistedNextRef = persisted.nextRef
    const hasValidPersistedNextRef =
        typeof persistedNextRef === "number" &&
        Number.isInteger(persistedNextRef) &&
        persistedNextRef >= MESSAGE_REF_MIN_INDEX &&
        persistedNextRef <= MESSAGE_REF_LIMIT
    state.nextRef = Math.max(
        hasValidPersistedNextRef ? persistedNextRef : MESSAGE_REF_MIN_INDEX,
        maxValidRefIndex + 1,
    )

    return state
}

export interface PersistedSessionState {
    schemaVersion?: number
    sessionName?: string
    prune: PersistedPrune
    nudges: PersistedNudges
    stats: SessionStats
    lastCompaction?: number
    messageIds?: PersistedMessageIds
    lastUpdated: string
}

const STORAGE_DIR = join(
    process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
    "opencode",
    "storage",
    "plugin",
    "dcp",
)
const BACKUP_TTL_MS = 7 * 24 * 3600 * 1000
const MIGRATION_SNAPSHOT_VERSION = 1

interface SaveSessionStateOptions {
    alreadyLocked?: boolean
    pretty?: boolean
}

interface LoadSessionStateOptions {
    migrate?: boolean
}

async function ensureStorageDir(): Promise<void> {
    if (!existsSync(STORAGE_DIR)) {
        await fs.mkdir(STORAGE_DIR, { recursive: true })
    }
}

export function getSessionFilePath(sessionId: string): string {
    return join(STORAGE_DIR, `${sessionId}.json`)
}

function getBackupFilePath(filePath: string): string {
    return `${filePath}.bak`
}

function getTemporaryFilePath(filePath: string): string {
    return `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`
}

function getMigrationBackupFilePath(filePath: string): string {
    return `${filePath}.migrate.bak.${new Date().toISOString()}`
}

async function cleanupStaleBackup(filePath: string, sessionId: string, logger: Logger): Promise<void> {
    const backupPath = getBackupFilePath(filePath)
    try {
        const stat = await fs.stat(backupPath)
        if (Date.now() - stat.mtimeMs <= BACKUP_TTL_MS) {
            return
        }

        await fs.unlink(backupPath)
        logger.info("Deleted stale session state backup", {
            sessionId,
            backupPath,
        })
    } catch (error: any) {
        if (error?.code === "ENOENT") {
            return
        }
        rateLimitedWarn(
            `session=${sessionId}:Failed to clean up stale session state backup`,
            `Failed to clean up stale session state backup error=${error?.message}`,
        )
    }
}

async function cleanupStaleMigrationBackups(
    filePath: string,
    sessionId: string,
    logger: Logger,
): Promise<void> {
    const directory = dirname(filePath)
    const prefix = `${basename(filePath)}.migrate.bak.`

    try {
        const files = await fs.readdir(directory)
        await Promise.all(
            files
                .filter((file) => file.startsWith(prefix))
                .map(async (file) => {
                    const backupPath = join(directory, file)
                    const stat = await fs.stat(backupPath)
                    if (Date.now() - stat.mtimeMs <= BACKUP_TTL_MS) {
                        return
                    }

                    await fs.unlink(backupPath)
                    logger.info("Deleted stale migrated session state backup", {
                        sessionId,
                        backupPath,
                    })
                }),
        )
    } catch (error: any) {
        if (error?.code === "ENOENT") {
            return
        }
        logger.warn("Failed to clean up stale migrated session state backups", {
            sessionId,
            error: error?.message,
        })
    }
}

async function removeTemporaryFile(tmpPath: string): Promise<void> {
    try {
        await fs.unlink(tmpPath)
    } catch {}
}

async function fsyncFile(filePath: string): Promise<void> {
    const fileHandle = await fs.open(filePath, "r")
    try {
        await fileHandle.sync()
    } finally {
        await fileHandle.close()
    }
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
    const tmpPath = getTemporaryFilePath(filePath)

    try {
        await fs.writeFile(tmpPath, content, "utf-8")
        await fsyncFile(tmpPath)

        if (existsSync(filePath)) {
            await fs.copyFile(filePath, getBackupFilePath(filePath))
        }

        await fs.rename(tmpPath, filePath)
    } catch (error) {
        await removeTemporaryFile(tmpPath)
        throw error
    }
}

async function readExistingLastCompaction(sessionId: string): Promise<number> {
    const filePath = getSessionFilePath(sessionId)
    if (!existsSync(filePath)) {
        return 0
    }

    try {
        const content = await fs.readFile(filePath, "utf-8")
        const parsed: unknown = JSON.parse(content)
        if (!parsed || typeof parsed !== "object" || !("lastCompaction" in parsed)) {
            return 0
        }

        const lastCompaction = (parsed as { lastCompaction?: unknown }).lastCompaction
        return typeof lastCompaction === "number" && Number.isFinite(lastCompaction)
            ? lastCompaction
            : 0
    } catch {
        return 0
    }
}

async function writePersistedSessionState(
    sessionId: string,
    state: PersistedSessionState,
    logger: Logger,
    pretty = true,
): Promise<void> {
    await ensureStorageDir()

    const filePath = getSessionFilePath(sessionId)
    const content = pretty ? JSON.stringify(state, null, 2) : JSON.stringify(state)
    await writeFileAtomically(filePath, content)

    logger.info("Saved session state to disk", {
        sessionId,
        totalTokensSaved: state.stats.totalPruneTokens,
    })
}

function shouldMigrateLoadedState(state: PersistedSessionState): boolean {
    if (process.env.OPENCODE_DCP_GC === "0") {
        return false
    }

    const version = state.prune.snapshot?.version
    return typeof version !== "number" || version < MIGRATION_SNAPSHOT_VERSION
}

async function migrateLoadedState(
    sessionId: string,
    filePath: string,
    state: PersistedSessionState,
    logger: Logger,
): Promise<PersistedSessionState> {
    if (!shouldMigrateLoadedState(state)) {
        return state
    }

    try {
        return await withSessionLock(sessionId, async () => {
            const messages = loadPruneMessagesState(state.prune.messages)
            const blocksPre = messages.blocksById.size
            const compactedMessages = compactPruneMessagesState(messages)
            const migratedState: PersistedSessionState = {
                ...state,
                prune: {
                    ...state.prune,
                    messages: serializePruneMessagesState(compactedMessages),
                    snapshot: { version: MIGRATION_SNAPSHOT_VERSION },
                },
                lastUpdated: new Date().toISOString(),
            }
            const migrationBackupPath = getMigrationBackupFilePath(filePath)

            await fs.copyFile(filePath, migrationBackupPath)
            await writePersistedSessionState(sessionId, migratedState, logger, false)
            logger.info(
                `dcp.gc.migrate session=${sessionId} blocks_pre=${blocksPre} blocks_post=${compactedMessages.blocksById.size}`,
            )

            return migratedState
        })
    } catch (error: any) {
        const message = `dcp.gc.migrate failed session=${sessionId} error=${error?.message ?? String(error)}`
        rateLimitedWarn(`dcp.gc.migrate.${sessionId}`, message)
        logger.warn("dcp.gc.migrate failed", {
            sessionId,
            error: error?.message,
        })
        return state
    }
}

export async function saveSessionState(
    sessionState: SessionState,
    logger: Logger,
    sessionName?: string,
    options: SaveSessionStateOptions = {},
): Promise<void> {
    try {
        if (!sessionState.sessionId) {
            return
        }
        const sessionId = sessionState.sessionId

        const persist = async (): Promise<void> => {
            const existingLastCompaction = await readExistingLastCompaction(sessionId)

            const state: PersistedSessionState = {
                schemaVersion: 1,
                sessionName: sessionName,
                prune: {
                    tools: Object.fromEntries(sessionState.prune.tools),
                    messages: serializePruneMessagesState(sessionState.prune.messages),
                    snapshot: { version: 1 },
                },
                nudges: {
                    contextLimitAnchors: Array.from(sessionState.nudges.contextLimitAnchors),
                    turnNudgeAnchors: Array.from(sessionState.nudges.turnNudgeAnchors),
                    iterationNudgeAnchors: Array.from(sessionState.nudges.iterationNudgeAnchors),
                },
                stats: sessionState.stats,
                lastCompaction: Math.max(sessionState.lastCompaction, existingLastCompaction),
                messageIds: {
                    byRawId: Object.fromEntries(sessionState.messageIds.byRawId),
                    nextRef: sessionState.messageIds.nextRef,
                },
                lastUpdated: new Date().toISOString(),
            }

            await writePersistedSessionState(sessionId, state, logger, options.pretty ?? true)
        }

        if (options.alreadyLocked) {
            await persist()
        } else {
            await withSessionLock(sessionId, persist)
        }
    } catch (error: any) {
        logger.error("Failed to save session state", {
            sessionId: sessionState.sessionId,
            error: error?.message,
        })
        throw error
    }
}

export async function loadSessionState(
    sessionId: string,
    logger: Logger,
    options: LoadSessionStateOptions = {},
): Promise<PersistedSessionState | null> {
    try {
        const filePath = getSessionFilePath(sessionId)
        await cleanupStaleBackup(filePath, sessionId, logger)
        await cleanupStaleMigrationBackups(filePath, sessionId, logger)

        if (!existsSync(filePath)) {
            return null
        }

        const content = await fs.readFile(filePath, "utf-8")
        let state = JSON.parse(content) as PersistedSessionState

        const hasPruneTools = state?.prune?.tools && typeof state.prune.tools === "object"
        const hasPruneMessages = state?.prune?.messages && typeof state.prune.messages === "object"
        const hasNudgeFormat = state?.nudges && typeof state.nudges === "object"
        if (
            !state ||
            !state.prune ||
            !hasPruneTools ||
            !hasPruneMessages ||
            !state.stats ||
            !hasNudgeFormat
        ) {
            rateLimitedWarn(`session=${sessionId}:Invalid session state file, ignoring`, "Invalid session state file, ignoring")
            return null
        }

        const rawContextLimitAnchors = Array.isArray(state.nudges.contextLimitAnchors)
            ? state.nudges.contextLimitAnchors
            : []
        const validAnchors = rawContextLimitAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedAnchors = [...new Set(validAnchors)]
        if (validAnchors.length !== rawContextLimitAnchors.length) {
            rateLimitedWarn(
                `session=${sessionId}:Filtered out malformed contextLimitAnchors entries`,
                "Filtered out malformed contextLimitAnchors entries",
            )
        }
        state.nudges.contextLimitAnchors = dedupedAnchors

        const rawTurnNudgeAnchors = Array.isArray(state.nudges.turnNudgeAnchors)
            ? state.nudges.turnNudgeAnchors
            : []
        const validSoftAnchors = rawTurnNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedSoftAnchors = [...new Set(validSoftAnchors)]
        if (validSoftAnchors.length !== rawTurnNudgeAnchors.length) {
            rateLimitedWarn(
                `session=${sessionId}:Filtered out malformed turnNudgeAnchors entries`,
                "Filtered out malformed turnNudgeAnchors entries",
            )
        }
        state.nudges.turnNudgeAnchors = dedupedSoftAnchors

        const rawIterationNudgeAnchors = Array.isArray(state.nudges.iterationNudgeAnchors)
            ? state.nudges.iterationNudgeAnchors
            : []
        const validIterationAnchors = rawIterationNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedIterationAnchors = [...new Set(validIterationAnchors)]
        if (validIterationAnchors.length !== rawIterationNudgeAnchors.length) {
            rateLimitedWarn(
                `session=${sessionId}:Filtered out malformed iterationNudgeAnchors entries`,
                "Filtered out malformed iterationNudgeAnchors entries",
            )
        }
        state.nudges.iterationNudgeAnchors = dedupedIterationAnchors

        if (options.migrate !== false) {
            state = await migrateLoadedState(sessionId, filePath, state, logger)
        }

        logger.info("Loaded session state from disk", {
            sessionId: sessionId,
        })

        return state
    } catch (error: any) {
        rateLimitedWarn(
            `session=${sessionId}:Failed to load session state`,
            `Failed to load session state error=${error?.message}`,
        )
        return null
    }
}

export interface AggregatedStats {
    totalTokens: number
    totalTools: number
    totalMessages: number
    sessionCount: number
}

export async function loadAllSessionStats(logger: Logger): Promise<AggregatedStats> {
    const result: AggregatedStats = {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
    }

    try {
        if (!existsSync(STORAGE_DIR)) {
            return result
        }

        const files = await fs.readdir(STORAGE_DIR)
        const jsonFiles = files.filter((f) => f.endsWith(".json"))

        for (const file of jsonFiles) {
            try {
                const filePath = join(STORAGE_DIR, file)
                const content = await fs.readFile(filePath, "utf-8")
                const state = JSON.parse(content) as PersistedSessionState

                if (state?.stats?.totalPruneTokens && state?.prune) {
                    result.totalTokens += state.stats.totalPruneTokens
                    result.totalTools += state.prune.tools
                        ? Object.keys(state.prune.tools).length
                        : 0
                    result.totalMessages += state.prune.messages?.byMessageId
                        ? Object.keys(state.prune.messages.byMessageId).length
                        : 0
                    result.sessionCount++
                }
            } catch {
                // Skip invalid files
            }
        }

        logger.debug("Loaded all-time stats", result)
    } catch (error: any) {
        rateLimitedWarn("session=global:Failed to load all-time stats", `Failed to load all-time stats error=${error?.message}`)
    }

    return result
}
