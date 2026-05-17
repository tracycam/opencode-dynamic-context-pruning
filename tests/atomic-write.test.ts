import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import * as fs from "node:fs/promises"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const testDataHome = join(tmpdir(), `opencode-dcp-atomic-write-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-atomic-write-config-tests-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

const require = createRequire(import.meta.url)
const projectRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)))
const storageDir = join(testDataHome, "opencode", "storage", "plugin", "dcp")

const { Logger } = await import("../lib/logger")
const { createSessionState, loadSessionState, saveSessionState } = await import("../lib/state")

function sessionFilePath(sessionId: string): string {
    return join(storageDir, `${sessionId}.json`)
}

function backupFilePath(sessionId: string): string {
    return `${sessionFilePath(sessionId)}.bak`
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

async function listTemporaryFiles(sessionId: string): Promise<string[]> {
    if (!existsSync(storageDir)) {
        return []
    }

    const prefix = `${sessionId}.json.tmp.`
    const files = await fs.readdir(storageDir)
    return files.filter((file) => file.startsWith(prefix))
}

async function runPartialWriteCrash(sessionId: string, killDelayMs: number): Promise<NodeJS.Signals | null> {
    const targetPath = sessionFilePath(sessionId)
    const script = `
        import { createRequire, syncBuiltinESMExports } from "node:module";
        const require = createRequire(import.meta.url);
        const fsPromises = require("node:fs/promises");
        const originalWriteFile = fsPromises.writeFile.bind(fsPromises);
        const targetPath = ${JSON.stringify(targetPath)};

        fsPromises.writeFile = async function writeFile(path, data, options) {
            const pathText = String(path);
            if (pathText.startsWith(targetPath + ".tmp.") && typeof data === "string") {
                const handle = await fsPromises.open(path, "w");
                let sentPartial = false;
                try {
                    for (let offset = 0; offset < data.length; offset += 32768) {
                        await handle.writeFile(data.slice(offset, offset + 32768), options);
                        if (!sentPartial) {
                            sentPartial = true;
                            process.send?.("partial");
                        }
                        await new Promise((resolve) => setTimeout(resolve, 5));
                    }
                } finally {
                    await handle.close();
                }
                return;
            }

            return originalWriteFile(path, data, options);
        };
        syncBuiltinESMExports();

        const { Logger } = await import(${JSON.stringify(join(projectRoot, "lib", "logger.ts"))});
        const { createSessionState, saveSessionState } = await import(${JSON.stringify(join(projectRoot, "lib", "state", "index.ts"))});
        const state = createSessionState();
        state.sessionId = ${JSON.stringify(sessionId)};
        state.stats.totalPruneTokens = 2;
        state.prune.tools.set("version", 2);
        for (let index = 0; index < 60000; index++) {
            state.prune.tools.set(
                "tool-2-" + String(index).padStart(6, "0") + "-" + "x".repeat(80),
                2,
            );
        }
        await saveSessionState(state, new Logger(false));
        process.send?.("saved");
    `

    return await new Promise<NodeJS.Signals | null>((resolve, reject) => {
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
            reject(new Error(`child partial write timed out: ${output.join("")}`))
        }, 15_000)

        child.stdout?.on("data", (chunk) => output.push(String(chunk)))
        child.stderr?.on("data", (chunk) => output.push(String(chunk)))
        child.on("message", (message) => {
            if (message === "partial") {
                setTimeout(() => child.kill("SIGKILL"), killDelayMs)
            }
        })
        child.on("error", (error) => {
            clearTimeout(timeout)
            reject(error)
        })
        child.on("close", (_code, signal) => {
            clearTimeout(timeout)
            resolve(signal)
        })
    })
}

test("successful save updates target and rolls .bak to previous content", async (t) => {
    const sessionId = `ses_atomic_success_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    try {
        await saveSessionState(makeState(sessionId, 1), new Logger(false))
        assert.equal(await readPersistedVersion(sessionId), 1)

        await saveSessionState(makeState(sessionId, 2), new Logger(false))
        const backupVersion = await readBackupVersion(sessionId)
        const targetVersion = await readPersistedVersion(sessionId)

        t.diagnostic(`after V1 -> V2 save, target=V${targetVersion}, bak=V${backupVersion}`)
        assert.equal(backupVersion, 1)
        assert.equal(targetVersion, 2)
    } finally {
        await cleanupSession(sessionId)
    }
})

test("mid-write crash leaves target parseable as original or complete JSON", { timeout: 90_000 }, async (t) => {
    const sessionId = `ses_atomic_mid_write_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    try {
        let killedChildren = 0
        for (let attempt = 0; attempt < 5; attempt++) {
            await saveSessionState(makeState(sessionId, 1), new Logger(false))

            const killDelayMs = Math.floor(Math.random() * 12)
            const signal = await runPartialWriteCrash(sessionId, killDelayMs)
            if (signal === "SIGKILL") {
                killedChildren++
            }

            const raw = await fs.readFile(sessionFilePath(sessionId), "utf-8")
            const parsed = JSON.parse(raw) as { prune?: { tools?: Record<string, number> } }
            const version = parsed.prune?.tools?.version

            t.diagnostic(`attempt ${attempt + 1}: killDelay=${killDelayMs}ms signal=${signal ?? "none"} target=V${version}`)
            assert.ok(version === 1 || version === 2, `target version must be V1 or V2, got ${version}`)
        }

        assert.equal(killedChildren, 5)
    } finally {
        await cleanupSession(sessionId)
    }
})

test("disk-full write removes tmp, preserves target, and rethrows ENOSPC", async () => {
    const sessionId = `ses_atomic_enospc_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises")
    const originalWriteFile = fsPromises.writeFile.bind(fsPromises)

    try {
        await saveSessionState(makeState(sessionId, 1), new Logger(false))
        const originalTarget = await fs.readFile(sessionFilePath(sessionId), "utf-8")

        fsPromises.writeFile = (async (path, data, options) => {
            const pathText = String(path)
            if (pathText.startsWith(`${sessionFilePath(sessionId)}.tmp.`)) {
                await originalWriteFile(path, '{"partial":', options as BufferEncoding)
                const error = new Error("synthetic disk full") as NodeJS.ErrnoException
                error.code = "ENOSPC"
                throw error
            }

            return originalWriteFile(path, data, options as BufferEncoding)
        }) as typeof fsPromises.writeFile
        syncBuiltinESMExports()

        await assert.rejects(
            saveSessionState(makeState(sessionId, 2), new Logger(false)),
            (error: unknown) => {
                assert.equal((error as NodeJS.ErrnoException).code, "ENOSPC")
                return true
            },
        )

        assert.deepEqual(await listTemporaryFiles(sessionId), [])
        assert.equal(await fs.readFile(sessionFilePath(sessionId), "utf-8"), originalTarget)
    } finally {
        fsPromises.writeFile = originalWriteFile as typeof fsPromises.writeFile
        syncBuiltinESMExports()
        await cleanupSession(sessionId)
    }
})

test("loadSessionState reaps aged .bak without changing target", async () => {
    const sessionId = `ses_atomic_bak_ttl_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    try {
        await saveSessionState(makeState(sessionId, 1), new Logger(false))
        const originalTarget = await fs.readFile(sessionFilePath(sessionId), "utf-8")
        await fs.writeFile(backupFilePath(sessionId), "old backup", "utf-8")

        const staleTime = new Date(Date.now() - 8 * 24 * 3600 * 1000)
        await fs.utimes(backupFilePath(sessionId), staleTime, staleTime)

        assert.notEqual(await loadSessionState(sessionId, new Logger(false)), null)

        assert.equal(existsSync(backupFilePath(sessionId)), false)
        assert.equal(await fs.readFile(sessionFilePath(sessionId), "utf-8"), originalTarget)
    } finally {
        await cleanupSession(sessionId)
    }
})
