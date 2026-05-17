import assert from "node:assert/strict"
import { existsSync, mkdirSync } from "node:fs"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test, { after } from "node:test"

import type { CompressionBlock, SessionState, WithParts } from "../lib/state"
import type { PluginConfig } from "../lib/config"

const testDataHome = join(tmpdir(), `dcp-vacuum-test-${process.pid}`)
const testConfigHome = join(tmpdir(), `dcp-vacuum-config-test-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

const projectRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)))
const storageDir = join(testDataHome, "opencode", "storage", "plugin", "dcp")
const baselinePath = join(
    projectRoot,
    ".sisyphus",
    "evidence",
    "baseline",
    "ses_1d3a77f50ffeaS1NcyP2XlA9lB.json",
)

const { Logger } = await import("../lib/logger")
const { vacuumCommand } = await import("../lib/commands/vacuum")
const { createSessionState, saveSessionState } = await import("../lib/state")
const { createCompressRangeTool } = await import("../lib/compress/range")

after(async () => {
    await fs.rm(testDataHome, { recursive: true, force: true })
    await fs.rm(testConfigHome, { recursive: true, force: true })
})

function sessionFilePath(sessionId: string): string {
    return join(storageDir, `${sessionId}.json`)
}

function vacuumBackupPrefix(sessionId: string): string {
    return `${sessionId}.json.vacuum.bak.`
}

async function listVacuumBackups(sessionId: string): Promise<string[]> {
    if (!existsSync(storageDir)) return []
    const prefix = vacuumBackupPrefix(sessionId)
    const files = await fs.readdir(storageDir)
    return files.filter((file) => file.startsWith(prefix))
}

async function cleanupSession(sessionId: string): Promise<void> {
    if (!existsSync(storageDir)) return
    const files = await fs.readdir(storageDir)
    await Promise.all(
        files
            .filter((file) => file.startsWith(`${sessionId}.json`))
            .map((file) => fs.rm(join(storageDir, file), { force: true })),
    )
}

async function copyBaseline(sessionId: string): Promise<void> {
    await fs.mkdir(storageDir, { recursive: true })
    await fs.copyFile(baselinePath, sessionFilePath(sessionId))
}

function buildClient() {
    return {
        session: {
            prompt: async () => {},
            messages: async () => ({ data: [] }),
            get: async () => ({ data: { parentID: null } }),
        },
    }
}

function buildCompactSessionState(sessionId: string): SessionState {
    const state = createSessionState()
    state.sessionId = sessionId

    const block: CompressionBlock = {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 100,
        summaryTokens: 10,
        durationMs: 0,
        mode: "range",
        topic: "compact-seed",
        batchTopic: "compact-seed",
        startId: "m0001",
        endId: "m0001",
        anchorMessageId: "msg-seed",
        compressMessageId: "msg-seed-compress",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["msg-seed"],
        directToolIds: [],
        effectiveMessageIds: ["msg-seed"],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "compact summary",
    }
    state.prune.messages.blocksById.set(1, block)
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeByAnchorMessageId.set("msg-seed", 1)
    state.prune.messages.byMessageId.set("msg-seed", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.nextBlockId = 2
    state.prune.messages.nextRunId = 2

    return state
}

test("vacuum drops bloated blocks from the legacy baseline", async (t) => {
    const sessionId = `ses_vacuum_baseline_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    try {
        await copyBaseline(sessionId)

        const state = createSessionState()
        state.sessionId = sessionId

        const preSize = (await fs.stat(sessionFilePath(sessionId))).size
        const preBackups = await listVacuumBackups(sessionId)

        const report = await vacuumCommand({
            client: buildClient(),
            state,
            logger: new Logger(false),
            sessionId,
            messages: [],
        })

        assert.ok(report, "vacuum should return a report for the baseline session")
        assert.equal(report?.pre.blocks, 66, "baseline must start with 66 blocks")
        assert.equal(report?.post.blocks, 1, "vacuum should compact down to 1 active root")
        assert.equal(report?.snapshot_version, 1)

        const postSize = (await fs.stat(sessionFilePath(sessionId))).size
        assert.ok(postSize <= 100_000, `expected post bytes <=100KB, got ${postSize}`)
        assert.ok(postSize < preSize, `vacuum should shrink the file (${preSize}->${postSize})`)

        const postBackups = await listVacuumBackups(sessionId)
        assert.equal(
            postBackups.length,
            preBackups.length + 1,
            `vacuum should produce exactly one new .vacuum.bak.<ISO> (had ${preBackups.length}, now ${postBackups.length})`,
        )

        const freshBackup = postBackups.find((name) => !preBackups.includes(name))
        assert.ok(freshBackup, "must produce a new .vacuum.bak.<ISO> file")
        assert.match(
            freshBackup ?? "",
            /\.vacuum\.bak\.\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
            "vacuum backup suffix must be an ISO timestamp",
        )

        const backupSize = (await fs.stat(join(storageDir, freshBackup!))).size
        assert.equal(
            backupSize,
            preSize,
            "vacuum.bak should be a verbatim copy of the pre-vacuum target",
        )

        t.diagnostic(
            `pre.blocks=${report?.pre.blocks} pre.bytes=${preSize} post.blocks=${report?.post.blocks} post.bytes=${postSize} freshBackup=${freshBackup}`,
        )
    } finally {
        await cleanupSession(sessionId)
    }
})

test("vacuum on an already-compact 1-block session leaves the block count stable", async (t) => {
    const sessionId = `ses_vacuum_compact_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    try {
        const seedState = buildCompactSessionState(sessionId)
        await saveSessionState(seedState, new Logger(false))

        const preSize = (await fs.stat(sessionFilePath(sessionId))).size

        const state = createSessionState()
        state.sessionId = sessionId

        const report = await vacuumCommand({
            client: buildClient(),
            state,
            logger: new Logger(false),
            sessionId,
            messages: [],
        })

        assert.ok(report, "vacuum should return a report on a compact session too")
        assert.equal(report?.pre.blocks, 1)
        assert.equal(report?.post.blocks, 1, "compact session must remain at 1 block")
        assert.equal(report?.blocks_removed, 0)
        assert.equal(report?.snapshot_version, 1)

        const postRaw = await fs.readFile(sessionFilePath(sessionId), "utf-8")
        const postParsed = JSON.parse(postRaw) as {
            prune?: {
                snapshot?: { version?: number }
                messages?: { blocksById?: Record<string, unknown> }
            }
        }
        assert.equal(postParsed.prune?.snapshot?.version, 1)
        assert.equal(
            Object.keys(postParsed.prune?.messages?.blocksById ?? {}).length,
            1,
            "compact session must persist exactly one block",
        )

        const postSize = (await fs.stat(sessionFilePath(sessionId))).size
        t.diagnostic(`pre.bytes=${preSize} post.bytes=${postSize} blocks_removed=${report?.blocks_removed}`)
    } finally {
        await cleanupSession(sessionId)
    }
})

test(
    "Promise.all([vacuum, compress]) — both complete via lock serialization",
    { timeout: 30_000 },
    async (t) => {
        const sessionId = `ses_vacuum_compress_concurrent_${process.pid}_${Date.now()}`
        await cleanupSession(sessionId)

        try {
            const seedState = buildCompactSessionState(sessionId)
            await saveSessionState(seedState, new Logger(false))

            const textPart = (messageID: string, id: string, text: string) => ({
                id,
                messageID,
                sessionID: sessionId,
                type: "text" as const,
                text,
            })

            const rawMessages: WithParts[] = [
                {
                    info: {
                        id: "msg-user-1",
                        role: "user",
                        sessionID: sessionId,
                        agent: "build",
                        model: { providerID: "anthropic", modelID: "claude-test" },
                        time: { created: 1 },
                    } as WithParts["info"],
                    parts: [textPart("msg-user-1", "part-1", "Investigate the bug.")],
                },
                {
                    info: {
                        id: "msg-assistant-1",
                        role: "assistant",
                        sessionID: sessionId,
                        agent: "build",
                        time: { created: 2 },
                    } as WithParts["info"],
                    parts: [
                        textPart("msg-assistant-1", "part-2", "Captured the root cause."),
                    ],
                },
            ]

            const config: PluginConfig = {
                enabled: true,
                debug: false,
                pruneNotification: "off",
                pruneNotificationType: "chat",
                commands: { enabled: true, protectedTools: [] },
                manualMode: { enabled: false, automaticStrategies: true },
                turnProtection: { enabled: false, turns: 4 },
                experimental: { allowSubAgents: false, customPrompts: false },
                protectedFilePatterns: [],
                compress: {
                    mode: "range",
                    permission: "allow",
                    showCompression: false,
                    maxContextLimit: 150000,
                    minContextLimit: 50000,
                    nudgeFrequency: 5,
                    iterationNudgeThreshold: 15,
                    nudgeForce: "soft",
                    protectedTools: [],
                    protectTags: false,
                    protectUserMessages: false,
                },
                strategies: {
                    deduplication: { enabled: true, protectedTools: [] },
                    purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
                },
            }

            const compressState = createSessionState()
            compressState.sessionId = sessionId

            const tool = createCompressRangeTool({
                client: {
                    session: {
                        messages: async () => ({ data: rawMessages }),
                        get: async () => ({ data: { parentID: null } }),
                        prompt: async () => {},
                    },
                },
                state: compressState,
                logger: new Logger(false),
                config,
                prompts: {
                    reload() {},
                    getRuntimePrompts() {
                        return { compressRange: "", compressMessage: "" }
                    },
                },
            } as any)

            const vacuumState = createSessionState()
            vacuumState.sessionId = sessionId

            const [vacuumReport, compressResult] = await Promise.all([
                vacuumCommand({
                    client: buildClient(),
                    state: vacuumState,
                    logger: new Logger(false),
                    sessionId,
                    messages: [],
                }),
                tool.execute(
                    {
                        topic: "Concurrent compress",
                        content: [
                            {
                                startId: "m0001",
                                endId: "m0002",
                                summary: "Captured the concurrent exchange.",
                            },
                        ],
                    },
                    {
                        ask: async () => {},
                        metadata: () => {},
                        sessionID: sessionId,
                        messageID: "msg-compress",
                    },
                ),
            ])

            assert.ok(vacuumReport, "vacuum should produce a report when kill-switch is off")
            assert.equal(vacuumReport?.snapshot_version, 1)
            assert.equal(typeof compressResult, "string")
            assert.match(
                String(compressResult),
                /Compressed \d+ messages into \[Compressed conversation section\]\./,
                "compress should report success",
            )

            const finalRaw = await fs.readFile(sessionFilePath(sessionId), "utf-8")
            const finalParsed = JSON.parse(finalRaw) as {
                prune?: {
                    snapshot?: { version?: number }
                    messages?: { blocksById?: Record<string, unknown> }
                }
            }
            const finalBlockCount = Object.keys(
                finalParsed.prune?.messages?.blocksById ?? {},
            ).length
            assert.ok(
                finalBlockCount >= 1,
                `final state should retain at least 1 block, got ${finalBlockCount}`,
            )
            assert.equal(
                finalParsed.prune?.snapshot?.version,
                1,
                "snapshot version must be 1 after vacuum has run",
            )

            const lockPath = join(storageDir, `${sessionId}.json.lock`)
            assert.equal(existsSync(lockPath), false, "session lock must be released")

            t.diagnostic(
                `vacuumReport.blocks_removed=${vacuumReport?.blocks_removed} compress="${compressResult}" final.blocks=${finalBlockCount}`,
            )
        } finally {
            await cleanupSession(sessionId)
        }
    },
)

test("OPENCODE_DCP_GC=0 makes vacuum a strict no-op", async (t) => {
    const sessionId = `ses_vacuum_killswitch_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    const previousGc = process.env.OPENCODE_DCP_GC
    process.env.OPENCODE_DCP_GC = "0"

    const captured: string[] = []
    const client = {
        session: {
            prompt: async (request: any) => {
                const body = request?.body
                if (Array.isArray(body?.parts)) {
                    for (const part of body.parts) {
                        if (typeof part?.text === "string") captured.push(part.text)
                    }
                }
            },
        },
    }

    try {
        await copyBaseline(sessionId)
        const filePath = sessionFilePath(sessionId)
        const preBuffer = await fs.readFile(filePath)
        const preBackups = await listVacuumBackups(sessionId)

        const state = createSessionState()
        state.sessionId = sessionId

        const report = await vacuumCommand({
            client,
            state,
            logger: new Logger(false),
            sessionId,
            messages: [],
        })

        assert.equal(report, null, "kill-switch must short-circuit before producing a report")

        const postBuffer = await fs.readFile(filePath)
        assert.equal(
            postBuffer.byteLength,
            preBuffer.byteLength,
            "file size must be unchanged when GC is disabled",
        )
        assert.ok(
            postBuffer.equals(preBuffer),
            "file bytes must be unchanged when GC is disabled",
        )

        const postBackups = await listVacuumBackups(sessionId)
        assert.deepEqual(
            postBackups,
            preBackups,
            "kill-switch must not produce a vacuum.bak",
        )

        assert.equal(captured.length, 1, "kill-switch should emit one chat notification")
        assert.match(
            captured[0] || "",
            /GC disabled by kill-switch/,
            "kill-switch chat message must mention the kill-switch",
        )

        t.diagnostic(
            `kill-switch left bytes=${preBuffer.byteLength} backups=${postBackups.length}; chat="${captured[0]}"`,
        )
    } finally {
        if (previousGc === undefined) delete process.env.OPENCODE_DCP_GC
        else process.env.OPENCODE_DCP_GC = previousGc
        await cleanupSession(sessionId)
    }
})

test("vacuum reaps .vacuum.bak files older than 30 days", async (t) => {
    const sessionId = `ses_vacuum_bak_ttl_${process.pid}_${Date.now()}`
    await cleanupSession(sessionId)

    try {
        const seedState = buildCompactSessionState(sessionId)
        await saveSessionState(seedState, new Logger(false))

        const staleBackupName = `${sessionId}.json.vacuum.bak.2024-01-01T00:00:00.000Z`
        const staleBackupPath = join(storageDir, staleBackupName)
        await fs.writeFile(staleBackupPath, "stale backup content", "utf-8")

        const staleTime = new Date(Date.now() - 31 * 24 * 3600 * 1000)
        await fs.utimes(staleBackupPath, staleTime, staleTime)
        assert.equal(existsSync(staleBackupPath), true, "stale bak fixture must exist before vacuum")

        const state = createSessionState()
        state.sessionId = sessionId

        const report = await vacuumCommand({
            client: buildClient(),
            state,
            logger: new Logger(false),
            sessionId,
            messages: [],
        })

        assert.ok(report, "vacuum should still produce a report when reaping bak")

        assert.equal(
            existsSync(staleBackupPath),
            false,
            ".vacuum.bak older than 30 days must be reaped on next vacuum",
        )

        const remainingBackups = await listVacuumBackups(sessionId)
        assert.equal(
            remainingBackups.length,
            1,
            `only the fresh vacuum.bak should remain, got ${remainingBackups.length}: ${remainingBackups.join(", ")}`,
        )
        assert.notEqual(
            remainingBackups[0],
            staleBackupName,
            "the stale backup name must not be the remaining backup",
        )

        t.diagnostic(`reaped stale .vacuum.bak; remaining: ${remainingBackups.join(", ")}`)
    } finally {
        await cleanupSession(sessionId)
    }
})
