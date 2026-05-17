import assert from "node:assert/strict"
import { existsSync, mkdirSync } from "node:fs"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

// Isolated XDG locations so persistence reads/writes never touch real user state.
const testDataHome = join(tmpdir(), `opencode-dcp-migrate-on-load-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-migrate-on-load-config-tests-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

const projectRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)))
const storageDir = join(testDataHome, "opencode", "storage", "plugin", "dcp")
const legacyBaselinePath = join(
    projectRoot,
    ".sisyphus",
    "evidence",
    "baseline",
    "ses_1d3a77f50ffeaS1NcyP2XlA9lB.json",
)

// Import AFTER env vars are set so persistence.ts captures the isolated STORAGE_DIR.
const { Logger } = await import("../lib/logger")
const { loadSessionState } = await import("../lib/state")

function sessionFilePath(sessionId: string): string {
    return join(storageDir, `${sessionId}.json`)
}

function migrationBackupPrefix(sessionId: string): string {
    return `${sessionId}.json.migrate.bak.`
}

async function listMigrationBackups(sessionId: string): Promise<string[]> {
    if (!existsSync(storageDir)) {
        return []
    }
    const prefix = migrationBackupPrefix(sessionId)
    const files = await fs.readdir(storageDir)
    return files.filter((file) => file.startsWith(prefix))
}

async function cleanupSession(sessionId: string): Promise<void> {
    if (!existsSync(storageDir)) {
        return
    }
    const files = await fs.readdir(storageDir)
    await Promise.all(
        files
            .filter((file) => file.startsWith(`${sessionId}.json`))
            .map((file) => fs.rm(join(storageDir, file), { force: true })),
    )
}

async function copyLegacyBaseline(sessionId: string): Promise<void> {
    await fs.mkdir(storageDir, { recursive: true })
    await fs.copyFile(legacyBaselinePath, sessionFilePath(sessionId))
}

interface WarnRecord {
    message: string
    data?: any
}

// Wraps Logger so warn calls are recorded; we intercept warn() on the instance.
// The migration fail-soft path emits logger.warn("dcp.gc.migrate failed", { sessionId, error })
// which is the assertion target for test 3.
function makeRecordingLogger(): { logger: InstanceType<typeof Logger>; warns: WarnRecord[] } {
    const warns: WarnRecord[] = []
    const logger = new Logger(false)
    ;(logger as any).warn = (message: string, data?: any) => {
        warns.push({ message, data })
        return Promise.resolve()
    }
    return { logger, warns }
}

function restoreGcEnv(previous: string | undefined): void {
    if (previous === undefined) {
        delete process.env.OPENCODE_DCP_GC
    } else {
        process.env.OPENCODE_DCP_GC = previous
    }
}

const MIGRATE_BAK_ISO_RE =
    /\.migrate\.bak\.\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

test(
    "1. legacy fixture migrates on first load: shrinks to <=100KB, snapshot.version=1, .migrate.bak.<ISO> exists",
    { timeout: 30_000 },
    async (t) => {
        const sessionId = `ses_migrate_load_1_${process.pid}_${Date.now()}`
        const previousGc = process.env.OPENCODE_DCP_GC
        delete process.env.OPENCODE_DCP_GC
        await cleanupSession(sessionId)

        try {
            await copyLegacyBaseline(sessionId)
            const preStat = await fs.stat(sessionFilePath(sessionId))
            t.diagnostic(`pre-migration size=${preStat.size} bytes`)
            assert.ok(
                preStat.size > 800_000,
                `baseline should be ~870KB legacy fixture, got ${preStat.size}`,
            )

            const loaded = await loadSessionState(sessionId, new Logger(false))
            assert.notEqual(loaded, null, "loadSessionState returned null")

            const postStat = await fs.stat(sessionFilePath(sessionId))
            t.diagnostic(
                `post-migration size=${postStat.size} bytes (delta=${preStat.size - postStat.size})`,
            )
            assert.ok(
                postStat.size <= 100_000,
                `expected migrated file <=100KB, got ${postStat.size}`,
            )
            assert.equal(
                loaded?.prune.snapshot?.version,
                1,
                "in-memory snapshot.version must be 1 after migration",
            )

            const backups = await listMigrationBackups(sessionId)
            t.diagnostic(`migration backups: ${JSON.stringify(backups)}`)
            assert.equal(backups.length, 1, `expected 1 .migrate.bak.<ISO>, got ${backups.length}`)
            assert.match(
                backups[0],
                MIGRATE_BAK_ISO_RE,
                "migration backup filename must end with ISO timestamp",
            )
        } finally {
            restoreGcEnv(previousGc)
            await cleanupSession(sessionId)
        }
    },
)

test(
    "2. v1 fixture no-op on second load: file mtime unchanged",
    { timeout: 30_000 },
    async (t) => {
        const sessionId = `ses_migrate_load_2_${process.pid}_${Date.now()}`
        const previousGc = process.env.OPENCODE_DCP_GC
        delete process.env.OPENCODE_DCP_GC
        await cleanupSession(sessionId)

        try {
            await copyLegacyBaseline(sessionId)

            const first = await loadSessionState(sessionId, new Logger(false))
            assert.notEqual(first, null)
            assert.equal(first?.prune.snapshot?.version, 1)

            const firstStat = await fs.stat(sessionFilePath(sessionId))
            t.diagnostic(`first-load mtimeMs=${firstStat.mtimeMs} size=${firstStat.size}`)

            // Sleep so any rewrite would produce a measurably different mtime.
            await new Promise((resolve) => setTimeout(resolve, 50))

            const second = await loadSessionState(sessionId, new Logger(false))
            assert.notEqual(second, null)
            assert.equal(
                second?.prune.snapshot?.version,
                1,
                "second load should still report version 1",
            )

            const secondStat = await fs.stat(sessionFilePath(sessionId))
            t.diagnostic(
                `second-load mtimeMs=${secondStat.mtimeMs} size=${secondStat.size}`,
            )
            assert.equal(
                secondStat.mtimeMs,
                firstStat.mtimeMs,
                "second load must NOT rewrite an already-v1 file",
            )
            assert.equal(secondStat.size, firstStat.size)
        } finally {
            restoreGcEnv(previousGc)
            await cleanupSession(sessionId)
        }
    },
)

test(
    "3. compact throw -> fail-soft + warn: 66 blocks preserved, no top-level throw",
    { timeout: 30_000 },
    async (t) => {
        const sessionId = `ses_migrate_load_3_${process.pid}_${Date.now()}`
        const previousGc = process.env.OPENCODE_DCP_GC
        const originalMapValues = Map.prototype.values
        delete process.env.OPENCODE_DCP_GC
        await cleanupSession(sessionId)

        try {
            await copyLegacyBaseline(sessionId)

            const { logger, warns } = makeRecordingLogger()

            // Monkey-patch the only Map.values() call inside compactPruneMessagesState
            // (collectLiveBlockIds traverses blocksById.values()) so the compact step
            // throws on first call. The migrate fail-soft branch must catch this,
            // log a warning, and return the pre-compact loaded state untouched.
            Map.prototype.values = function patchedValues(this: Map<unknown, unknown>) {
                throw new Error("synthetic compact throw")
            }

            let loaded: Awaited<ReturnType<typeof loadSessionState>> = null
            let topLevelThrow: unknown = null
            try {
                loaded = await loadSessionState(sessionId, logger)
            } catch (err) {
                topLevelThrow = err
            }

            Map.prototype.values = originalMapValues

            t.diagnostic(`top-level throw caught=${topLevelThrow ?? "<none>"}`)
            assert.equal(topLevelThrow, null, "loadSessionState must not throw")
            assert.notEqual(loaded, null, "loaded state must not be null on fail-soft")

            // Warning recorded against the injected logger by migrateLoadedState.
            const migrateWarn = warns.find((w) => /dcp\.gc\.migrate failed/i.test(w.message))
            t.diagnostic(
                `warns recorded=${warns.length} migrate-warn-present=${Boolean(migrateWarn)}`,
            )
            assert.ok(migrateWarn, "expected logger.warn('dcp.gc.migrate failed', ...)")
            assert.equal(
                migrateWarn?.data?.sessionId,
                sessionId,
                "warn payload should carry sessionId",
            )
            assert.match(
                String(migrateWarn?.data?.error ?? ""),
                /synthetic compact throw/,
                "warn payload should propagate compact error message",
            )

            const blocks = (loaded?.prune.messages?.blocksById ?? {}) as Record<string, unknown>
            const blockCount = Object.keys(blocks).length
            t.diagnostic(`blocks-preserved-in-memory=${blockCount}`)
            assert.equal(blockCount, 66, `expected 66 legacy blocks preserved, got ${blockCount}`)

            assert.equal(
                loaded?.prune.snapshot?.version,
                undefined,
                "snapshot.version must remain undefined when migration fails",
            )

            // No migration backup file should exist because compact threw before copyFile.
            const backups = await listMigrationBackups(sessionId)
            assert.deepEqual(backups, [], "no .migrate.bak.<ISO> expected on fail-soft")

            const postStat = await fs.stat(sessionFilePath(sessionId))
            assert.ok(
                postStat.size > 800_000,
                `legacy file should remain unchanged on disk, got ${postStat.size}`,
            )
        } finally {
            Map.prototype.values = originalMapValues
            restoreGcEnv(previousGc)
            await cleanupSession(sessionId)
        }
    },
)

test(
    "4. OPENCODE_DCP_GC=0 blocks migration: file unchanged, snapshot.version remains undefined",
    { timeout: 30_000 },
    async (t) => {
        const sessionId = `ses_migrate_load_4_${process.pid}_${Date.now()}`
        const previousGc = process.env.OPENCODE_DCP_GC
        process.env.OPENCODE_DCP_GC = "0"
        await cleanupSession(sessionId)

        try {
            await copyLegacyBaseline(sessionId)
            const preStat = await fs.stat(sessionFilePath(sessionId))
            t.diagnostic(`pre-load size=${preStat.size} mtimeMs=${preStat.mtimeMs}`)

            const loaded = await loadSessionState(sessionId, new Logger(false))
            assert.notEqual(loaded, null, "loadSessionState should still return the legacy state")

            const postStat = await fs.stat(sessionFilePath(sessionId))
            t.diagnostic(`post-load size=${postStat.size} mtimeMs=${postStat.mtimeMs}`)
            assert.equal(
                postStat.size,
                preStat.size,
                "kill-switch must leave file size unchanged",
            )
            assert.equal(
                postStat.mtimeMs,
                preStat.mtimeMs,
                "kill-switch must leave file mtime unchanged",
            )
            assert.equal(
                loaded?.prune.snapshot?.version,
                undefined,
                "snapshot.version must remain undefined under OPENCODE_DCP_GC=0",
            )
            assert.deepEqual(
                await listMigrationBackups(sessionId),
                [],
                "no migration backups expected under kill-switch",
            )
        } finally {
            restoreGcEnv(previousGc)
            await cleanupSession(sessionId)
        }
    },
)

test(
    "5. migrate.bak preserves pre-migration content: 66 blocks recoverable from backup",
    { timeout: 30_000 },
    async (t) => {
        const sessionId = `ses_migrate_load_5_${process.pid}_${Date.now()}`
        const previousGc = process.env.OPENCODE_DCP_GC
        delete process.env.OPENCODE_DCP_GC
        await cleanupSession(sessionId)

        try {
            await copyLegacyBaseline(sessionId)

            const loaded = await loadSessionState(sessionId, new Logger(false))
            assert.notEqual(loaded, null)
            assert.equal(loaded?.prune.snapshot?.version, 1, "migration should have succeeded")

            const backups = await listMigrationBackups(sessionId)
            assert.equal(backups.length, 1, "expected exactly one .migrate.bak.<ISO>")

            const backupPath = join(storageDir, backups[0])
            const backupRaw = await fs.readFile(backupPath, "utf-8")
            const backupParsed = JSON.parse(backupRaw) as {
                prune?: {
                    snapshot?: { version?: number }
                    messages?: { blocksById?: Record<string, unknown> }
                }
            }

            const backupBlocks = backupParsed?.prune?.messages?.blocksById ?? {}
            const blockCount = Object.keys(backupBlocks).length
            t.diagnostic(
                `migrate.bak path=${backups[0]} blocks=${blockCount} pre-snapshot.version=${backupParsed?.prune?.snapshot?.version}`,
            )
            assert.equal(
                blockCount,
                66,
                `expected 66 pre-migration blocks captured in backup, got ${blockCount}`,
            )
            assert.equal(
                backupParsed?.prune?.snapshot?.version,
                undefined,
                "backup should capture the legacy pre-migration snapshot (no version field)",
            )

            const baselineStat = await fs.stat(legacyBaselinePath)
            const backupStat = await fs.stat(backupPath)
            assert.equal(
                backupStat.size,
                baselineStat.size,
                "migrate.bak should be a byte-exact copy of the pre-migration file",
            )
        } finally {
            restoreGcEnv(previousGc)
            await cleanupSession(sessionId)
        }
    },
)

test(
    "6. old .migrate.bak.<ISO> reaped after 7 days; new bak created on migration",
    { timeout: 30_000 },
    async (t) => {
        const sessionId = `ses_migrate_load_6_${process.pid}_${Date.now()}`
        const previousGc = process.env.OPENCODE_DCP_GC
        delete process.env.OPENCODE_DCP_GC
        await cleanupSession(sessionId)

        try {
            await copyLegacyBaseline(sessionId)

            const staleName = `${sessionId}.json.migrate.bak.2026-01-01T00:00:00Z`
            const stalePath = join(storageDir, staleName)
            await fs.writeFile(stalePath, "stale-content", "utf-8")
            const staleTime = new Date(Date.now() - 8 * 24 * 3600 * 1000)
            await fs.utimes(stalePath, staleTime, staleTime)
            t.diagnostic(`seeded stale bak=${staleName} mtime=${staleTime.toISOString()}`)

            assert.equal(existsSync(stalePath), true, "stale bak should exist pre-load")

            const loaded = await loadSessionState(sessionId, new Logger(false))
            assert.notEqual(loaded, null)
            assert.equal(loaded?.prune.snapshot?.version, 1, "migration should have run")

            // Stale backup must be deleted by cleanupStaleMigrationBackups (>7d TTL).
            assert.equal(
                existsSync(stalePath),
                false,
                "8-day-old .migrate.bak should be reaped on load",
            )

            const backups = await listMigrationBackups(sessionId)
            t.diagnostic(`post-load backups=${JSON.stringify(backups)}`)
            assert.equal(backups.length, 1, "exactly one fresh .migrate.bak expected")
            assert.match(
                backups[0],
                MIGRATE_BAK_ISO_RE,
                "fresh migration backup should use current ISO timestamp",
            )
            assert.notEqual(
                backups[0],
                staleName,
                "fresh backup must differ from the reaped stale backup",
            )
        } finally {
            restoreGcEnv(previousGc)
            await cleanupSession(sessionId)
        }
    },
)
