import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const testDataHome = join(tmpdir(), `opencode-dcp-persistence-atomic-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-persistence-atomic-config-tests-${process.pid}`)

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

const { Logger } = await import("../lib/logger")
const { createSessionState, getSessionFilePath, loadSessionState, saveSessionState } = await import(
    "../lib/state"
)
const { acquireSessionLock } = await import("../lib/state/lock")

function sessionFilePath(sessionId: string): string {
    return join(storageDir, `${sessionId}.json`)
}

function backupFilePath(sessionId: string): string {
    return `${sessionFilePath(sessionId)}.bak`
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

function makeState(sessionId: string, version: number, toolCount = 0) {
    const state = createSessionState()
    state.sessionId = sessionId
    state.stats.totalPruneTokens = version
    state.prune.tools.set("version", version)

    for (let index = 0; index < toolCount; index++) {
        state.prune.tools.set(
            `tool-${version}-${index.toString().padStart(6, "0")}-${"x".repeat(80)}`,
            version,
        )
    }

    return state
}

async function readPersistedVersion(sessionId: string): Promise<number> {
    const raw = await fs.readFile(sessionFilePath(sessionId), "utf-8")
    const parsed = JSON.parse(raw) as { prune?: { tools?: Record<string, number> } }
    const version = parsed.prune?.tools?.version
    assert.equal(typeof version, "number")
    return version
}

async function readBackupVersion(sessionId: string): Promise<number> {
    const raw = await fs.readFile(backupFilePath(sessionId), "utf-8")
    const parsed = JSON.parse(raw) as { prune?: { tools?: Record<string, number> } }
    const version = parsed.prune?.tools?.version
    assert.equal(typeof version, "number")
    return version
}

async function readSnapshotVersion(sessionId: string): Promise<number | undefined> {
    const raw = await fs.readFile(sessionFilePath(sessionId), "utf-8")
    const parsed = JSON.parse(raw) as { prune?: { snapshot?: { version?: number } } }
    return parsed.prune?.snapshot?.version
}

async function copyLegacyBaseline(sessionId: string): Promise<void> {
    await fs.mkdir(storageDir, { recursive: true })
    await fs.copyFile(legacyBaselinePath, sessionFilePath(sessionId))
}

async function runInterruptedSave(sessionId: string): Promise<void> {
    const script = `
        const { Logger } = await import(${JSON.stringify(join(projectRoot, "lib", "logger.ts"))});
        const { createSessionState, saveSessionState } = await import(${JSON.stringify(join(projectRoot, "lib", "state", "index.ts"))});
        const state = createSessionState();
        state.sessionId = ${JSON.stringify(sessionId)};
        state.stats.totalPruneTokens = 1;
        state.prune.tools.set("version", 1);
        for (let index = 0; index < 40000; index++) {
            state.prune.tools.set(
                "tool-1-" + String(index).padStart(6, "0") + "-" + "x".repeat(80),
                1,
            );
        }
        process.send?.("saving");
        await saveSessionState(state, new Logger(false));
        process.send?.("saved");
    `

    await new Promise<void>((resolve, reject) => {
        const child = spawn(
            process.execPath,
            ["--import", "tsx", "--input-type=module", "-e", script],
            {
                cwd: projectRoot,
                env: {
                    ...process.env,
                    XDG_DATA_HOME: testDataHome,
                    XDG_CONFIG_HOME: testConfigHome,
                },
                stdio: ["ignore", "pipe", "pipe", "ipc"],
            },
        )
        const output: string[] = []
        const timeout = setTimeout(() => {
            child.kill("SIGKILL")
            reject(new Error(`child save timed out: ${output.join("")}`))
        }, 15_000)

        child.stdout?.on("data", (chunk) => output.push(String(chunk)))
        child.stderr?.on("data", (chunk) => output.push(String(chunk)))
        child.on("message", (message) => {
            if (message === "saving") {
                setTimeout(() => child.kill("SIGKILL"), 1)
            }
        })
        child.on("error", (error) => {
            clearTimeout(timeout)
            reject(error)
        })
        child.on("close", () => {
            clearTimeout(timeout)
            resolve()
        })
    })
}

test("interrupted save leaves target as V0 or V1, never partial JSON", { timeout: 60_000 }, async (t) => {
    const sessionId = `ses_atomic_crash_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    try {
        const observedVersions = new Set<number>()
        for (let attempt = 0; attempt < 5; attempt++) {
            await saveSessionState(makeState(sessionId, 0), new Logger(false))
            await runInterruptedSave(sessionId)

            const version = await readPersistedVersion(sessionId)
            observedVersions.add(version)
            t.diagnostic(`attempt ${attempt + 1}: target remained parseable JSON at V${version}`)
            assert.ok(version === 0 || version === 1, `target version must be V0 or V1, got V${version}`)
        }

        assert.ok(observedVersions.size >= 1)
    } finally {
        await cleanupSession(sessionId)
    }
})

test("three saves roll .bak forward to the second save", async (t) => {
    const sessionId = `ses_bak_rollover_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    try {
        await saveSessionState(makeState(sessionId, 1), new Logger(false))
        await saveSessionState(makeState(sessionId, 2), new Logger(false))
        await saveSessionState(makeState(sessionId, 3), new Logger(false))

        const targetVersion = await readPersistedVersion(sessionId)
        const backupVersion = await readBackupVersion(sessionId)
        t.diagnostic(`after saves V1 -> V2 -> V3, target=V${targetVersion}, bak=V${backupVersion}`)

        assert.equal(targetVersion, 3)
        assert.equal(backupVersion, 2)
    } finally {
        await cleanupSession(sessionId)
    }
})

test("loadSessionState deletes only the current session's stale .bak", async (t) => {
    const sessionId = `ses_bak_ttl_${process.pid}_${Date.now()}`
    const otherSessionId = `${sessionId}_other`
    await cleanupSession(sessionId)
    await cleanupSession(otherSessionId)

    try {
        await saveSessionState(makeState(sessionId, 1), new Logger(false))
        await fs.writeFile(backupFilePath(sessionId), "old backup", "utf-8")
        await fs.writeFile(backupFilePath(otherSessionId), "old unrelated backup", "utf-8")

        const staleTime = new Date(Date.now() - 8 * 24 * 3600 * 1000)
        await fs.utimes(backupFilePath(sessionId), staleTime, staleTime)
        await fs.utimes(backupFilePath(otherSessionId), staleTime, staleTime)

        assert.notEqual(await loadSessionState(sessionId, new Logger(false)), null)

        t.diagnostic("8-day-old current-session .bak deleted; unrelated session .bak retained")
        assert.equal(existsSync(backupFilePath(sessionId)), false)
        assert.equal(existsSync(backupFilePath(otherSessionId)), true)
    } finally {
        await cleanupSession(sessionId)
        await cleanupSession(otherSessionId)
    }
})

test("session state and lock paths reject path traversal session IDs", async () => {
    assert.throws(() => getSessionFilePath("../outside"), /Invalid DCP session ID/)
    await assert.rejects(() => acquireSessionLock("../outside"), /Invalid DCP session ID/)
})

test("loadSessionState migrates a legacy prune snapshot inline", async (t) => {
    const sessionId = `ses_migrate_legacy_${process.pid}_${Date.now()}`
    const previousGc = process.env.OPENCODE_DCP_GC
    delete process.env.OPENCODE_DCP_GC
    await cleanupSession(sessionId)

    try {
        await copyLegacyBaseline(sessionId)

        const loaded = await loadSessionState(sessionId, new Logger(false))
        const migratedSize = (await fs.stat(sessionFilePath(sessionId))).size
        const migrationBackups = await listMigrationBackups(sessionId)

        t.diagnostic(
            `legacy baseline migrated to ${migratedSize} bytes with ${migrationBackups.length} migration backup`,
        )
        assert.equal(loaded?.prune.snapshot?.version, 1)
        assert.equal(await readSnapshotVersion(sessionId), 1)
        assert.ok(migratedSize <= 100_000, `migrated session should be <=100KB, got ${migratedSize}`)
        assert.equal(migrationBackups.length, 1)
    } finally {
        if (previousGc === undefined) {
            delete process.env.OPENCODE_DCP_GC
        } else {
            process.env.OPENCODE_DCP_GC = previousGc
        }
        await cleanupSession(sessionId)
    }
})

test("loadSessionState does not rewrite an already migrated snapshot", async (t) => {
    const sessionId = `ses_migrate_idempotent_${process.pid}_${Date.now()}`
    const previousGc = process.env.OPENCODE_DCP_GC
    delete process.env.OPENCODE_DCP_GC
    await cleanupSession(sessionId)

    try {
        await copyLegacyBaseline(sessionId)
        assert.notEqual(await loadSessionState(sessionId, new Logger(false)), null)

        const firstStat = await fs.stat(sessionFilePath(sessionId))
        assert.notEqual(await loadSessionState(sessionId, new Logger(false)), null)
        const secondStat = await fs.stat(sessionFilePath(sessionId))

        t.diagnostic(`second migrated load preserved mtimeMs=${secondStat.mtimeMs}`)
        assert.equal(await readSnapshotVersion(sessionId), 1)
        assert.equal(secondStat.mtimeMs, firstStat.mtimeMs)
    } finally {
        if (previousGc === undefined) {
            delete process.env.OPENCODE_DCP_GC
        } else {
            process.env.OPENCODE_DCP_GC = previousGc
        }
        await cleanupSession(sessionId)
    }
})

test("loadSessionState fail-softs when migration compact throws", async (t) => {
    const sessionId = `ses_migrate_failsoft_${process.pid}_${Date.now()}`
    const previousGc = process.env.OPENCODE_DCP_GC
    const originalMapValues = Map.prototype.values
    delete process.env.OPENCODE_DCP_GC
    await cleanupSession(sessionId)

    try {
        await copyLegacyBaseline(sessionId)
        Map.prototype.values = function values() {
            throw new Error("synthetic compact throw")
        }

        const loaded = await loadSessionState(sessionId, new Logger(false))

        t.diagnostic("synthetic compact throw returned loaded state without writing migration")
        assert.notEqual(loaded, null)
        assert.equal(loaded?.prune.snapshot?.version, undefined)
        assert.equal(await readSnapshotVersion(sessionId), undefined)
        assert.deepEqual(await listMigrationBackups(sessionId), [])
    } finally {
        Map.prototype.values = originalMapValues
        if (previousGc === undefined) {
            delete process.env.OPENCODE_DCP_GC
        } else {
            process.env.OPENCODE_DCP_GC = previousGc
        }
        await cleanupSession(sessionId)
    }
})

test("loadSessionState kill switch skips legacy migration", async (t) => {
    const sessionId = `ses_migrate_killswitch_${process.pid}_${Date.now()}`
    const previousGc = process.env.OPENCODE_DCP_GC
    process.env.OPENCODE_DCP_GC = "0"
    await cleanupSession(sessionId)

    try {
        await copyLegacyBaseline(sessionId)

        const loaded = await loadSessionState(sessionId, new Logger(false))

        t.diagnostic("OPENCODE_DCP_GC=0 left legacy snapshot untouched")
        assert.notEqual(loaded, null)
        assert.equal(loaded?.prune.snapshot?.version, undefined)
        assert.equal(await readSnapshotVersion(sessionId), undefined)
        assert.deepEqual(await listMigrationBackups(sessionId), [])
    } finally {
        if (previousGc === undefined) {
            delete process.env.OPENCODE_DCP_GC
        } else {
            process.env.OPENCODE_DCP_GC = previousGc
        }
        await cleanupSession(sessionId)
    }
})

test("loadSessionState deletes only stale current-session migrate backups", async (t) => {
    const sessionId = `ses_migrate_bak_ttl_${process.pid}_${Date.now()}`
    const otherSessionId = `${sessionId}_other`
    await cleanupSession(sessionId)
    await cleanupSession(otherSessionId)

    try {
        await saveSessionState(makeState(sessionId, 1), new Logger(false))
        await fs.writeFile(join(storageDir, `${migrationBackupPrefix(sessionId)}old`), "old backup", "utf-8")
        await fs.writeFile(
            join(storageDir, `${migrationBackupPrefix(otherSessionId)}old`),
            "old unrelated backup",
            "utf-8",
        )

        const staleTime = new Date(Date.now() - 8 * 24 * 3600 * 1000)
        await fs.utimes(join(storageDir, `${migrationBackupPrefix(sessionId)}old`), staleTime, staleTime)
        await fs.utimes(join(storageDir, `${migrationBackupPrefix(otherSessionId)}old`), staleTime, staleTime)

        assert.notEqual(await loadSessionState(sessionId, new Logger(false)), null)

        t.diagnostic("8-day-old current-session migrate backup deleted; unrelated migrate backup retained")
        assert.deepEqual(await listMigrationBackups(sessionId), [])
        assert.deepEqual(await listMigrationBackups(otherSessionId), [`${migrationBackupPrefix(otherSessionId)}old`])
    } finally {
        await cleanupSession(sessionId)
        await cleanupSession(otherSessionId)
    }
})
