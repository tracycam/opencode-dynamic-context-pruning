import assert from "node:assert/strict"
import { existsSync, mkdirSync } from "node:fs"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { ToolContext } from "../lib/compress/types"
import type { PluginConfig } from "../lib/config"
import type { PromptStore } from "../lib/prompts/store"
import type { SessionState, WithParts } from "../lib/state"

const testDataHome = join(
    tmpdir(),
    `opencode-dcp-concurrent-vacuum-compress-tests-${process.pid}`,
)
const testConfigHome = join(
    tmpdir(),
    `opencode-dcp-concurrent-vacuum-compress-config-tests-${process.pid}`,
)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome
delete process.env.OPENCODE_DCP_GC

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

const [
    { Logger },
    stateModule,
    stateUtilsModule,
    lockModule,
    vacuumModule,
    compressRangeModule,
    hooksModule,
] = await Promise.all([
    import("../lib/logger"),
    import("../lib/state"),
    import("../lib/state/utils"),
    import("../lib/state/lock"),
    import("../lib/commands/vacuum"),
    import("../lib/compress/range"),
    import("../lib/hooks"),
])

const { createSessionState, loadSessionState, saveSessionState } = stateModule
const { loadPruneMessagesState } = stateUtilsModule
const { withSessionLock } = lockModule
const { vacuumCommand } = vacuumModule
const { createCompressRangeTool } = compressRangeModule
const { createChatMessageTransformHandler } = hooksModule

const storageDir = join(testDataHome, "opencode", "storage", "plugin", "dcp")

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function deferred<T = void>(): {
    promise: Promise<T>
    resolve: (value: T | PromiseLike<T>) => void
    reject: (reason?: unknown) => void
} {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((promiseResolve, promiseReject) => {
        resolve = promiseResolve
        reject = promiseReject
    })
    return { promise, resolve, reject }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    const signal = AbortSignal.timeout(ms)
    let cleanup: (() => void) | undefined
    const timeout = new Promise<never>((_, reject) => {
        const onAbort = () => reject(new Error(`${label} timed out after ${ms}ms`))
        signal.addEventListener("abort", onAbort, { once: true })
        cleanup = () => signal.removeEventListener("abort", onAbort)
    })

    try {
        return await Promise.race([promise, timeout])
    } finally {
        cleanup?.()
    }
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

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        autoUpdate: false,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: false,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            mode: "range",
            permission: "allow",
            showCompression: false,
            summaryBuffer: true,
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
            deduplication: {
                enabled: false,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: false,
                turns: 4,
                protectedTools: [],
            },
        },
    }
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return {
        id,
        messageID,
        sessionID,
        type: "text" as const,
        text,
    }
}

function buildMessages(sessionID: string, suffix = ""): WithParts[] {
    return [
        {
            info: {
                id: `msg-user-1${suffix}`,
                role: "user",
                sessionID,
                agent: "assistant",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [
                textPart(
                    `msg-user-1${suffix}`,
                    sessionID,
                    `part-user-1${suffix}`,
                    "Investigate lock serialization for vacuum and compression.",
                ),
            ],
        },
        {
            info: {
                id: `msg-assistant-1${suffix}`,
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                textPart(
                    `msg-assistant-1${suffix}`,
                    sessionID,
                    `part-assistant-1${suffix}`,
                    "Mapped withSessionLock usage across vacuum, compress, and save paths.",
                ),
            ],
        },
        {
            info: {
                id: `msg-user-2${suffix}`,
                role: "user",
                sessionID,
                agent: "assistant",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 3 },
            } as WithParts["info"],
            parts: [
                textPart(
                    `msg-user-2${suffix}`,
                    sessionID,
                    `part-user-2${suffix}`,
                    "Please keep the persisted state consistent while operations race.",
                ),
            ],
        },
    ]
}

function createClient(messages: WithParts[]) {
    const prompts: unknown[] = []
    return {
        prompts,
        client: {
            session: {
                messages: async () => ({ data: messages }),
                get: async () => ({ data: { parentID: null } }),
                prompt: async (input: unknown) => {
                    prompts.push(input)
                    return { data: null }
                },
            },
        },
    }
}

function createPrompts() {
    return {
        reload() {},
        getRuntimePrompts() {
            return {
                system: "",
                compressRange: "",
                compressMessage: "",
                contextLimitNudge: "",
                turnNudge: "",
                iterationNudge: "",
                manualExtension: "",
                subagentExtension: "",
            }
        },
    }
}

async function seedSession(sessionId: string): Promise<SessionState> {
    await cleanupSession(sessionId)
    const state = createSessionState()
    state.sessionId = sessionId
    await saveSessionState(state, new Logger(false))
    return state
}

async function runVacuum(sessionId: string, state: SessionState, messages: WithParts[]) {
    const { client } = createClient(messages)
    return vacuumCommand({
        client,
        state,
        logger: new Logger(false),
        sessionId,
        messages,
    })
}

async function runCompress(sessionId: string, messages: WithParts[]) {
    const state = createSessionState()
    const { client } = createClient(messages)
    const tool = createCompressRangeTool({
        client,
        state,
        logger: new Logger(false),
        config: buildConfig(),
        prompts: createPrompts() as unknown as PromptStore,
    } as ToolContext)

    return tool.execute(
        {
            topic: "Lock Race",
            content: [
                {
                    startId: "m0001",
                    endId: "m0002",
                    summary: "Captured the initial request and lock-path findings.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID: sessionId,
            messageID: `msg-compress-${sessionId}`,
            callID: `call-compress-${sessionId}`,
        },
    )
}

async function loadMessageState(sessionId: string) {
    const persisted = await loadSessionState(sessionId, new Logger(false), { migrate: false })
    assert.notEqual(persisted, null, "persisted session state should exist")
    assert.equal(persisted?.prune.snapshot?.version, 1)
    return loadPruneMessagesState(persisted?.prune.messages)
}

function assertConsistentBlocks(messagesState: ReturnType<typeof loadPruneMessagesState>) {
    assert.ok(
        messagesState.activeBlockIds.size <= messagesState.blocksById.size,
        "active block index cannot exceed stored block count",
    )
    for (const blockId of messagesState.activeBlockIds) {
        const block = messagesState.blocksById.get(blockId)
        assert.equal(block?.active, true, `active block ${blockId} should exist and be active`)
    }
    assert.ok(
        messagesState.nextBlockId > messagesState.blocksById.size,
        "nextBlockId should advance past stored block IDs",
    )
}

test("sequential vacuum then compress both succeed", { timeout: 10_000 }, async () => {
    const sessionId = `ses_t27_sequential_${process.pid}_${Date.now()}`
    const messages = buildMessages(sessionId)
    const state = await seedSession(sessionId)

    try {
        const vacuumReport = await withTimeout(
            runVacuum(sessionId, state, messages),
            10_000,
            "sequential vacuum",
        )
        const compressResult = await withTimeout(
            runCompress(sessionId, messages),
            10_000,
            "sequential compress",
        )
        const messageState = await loadMessageState(sessionId)

        assert.equal(vacuumReport?.snapshot_version, 1)
        assert.equal(compressResult, "Compressed 2 messages into [Compressed conversation section].")
        assert.ok(messageState.blocksById.size > 0, "compress should create a block after vacuum")
        assertConsistentBlocks(messageState)
    } finally {
        await cleanupSession(sessionId)
    }
})

test("concurrent vacuum and compress serialize and both succeed", { timeout: 10_000 }, async () => {
    const sessionId = `ses_t27_concurrent_${process.pid}_${Date.now()}`
    const messages = buildMessages(sessionId)
    const state = await seedSession(sessionId)

    try {
        const [vacuumReport, compressResult] = await withTimeout(
            Promise.all([
                runVacuum(sessionId, state, messages),
                runCompress(sessionId, messages),
            ]),
            10_000,
            "concurrent vacuum/compress",
        )
        const firstLoad = await loadMessageState(sessionId)
        const firstBlockCount = firstLoad.blocksById.size
        const secondLoad = await loadMessageState(sessionId)

        assert.equal(vacuumReport?.snapshot_version, 1)
        assert.equal(compressResult, "Compressed 2 messages into [Compressed conversation section].")
        assert.equal(firstBlockCount, 1, "exactly one compress block should survive the race")
        assert.equal(
            secondLoad.blocksById.size,
            firstBlockCount,
            "block count should be stable across reloads after concurrent writes",
        )
        assertConsistentBlocks(secondLoad)
    } finally {
        await cleanupSession(sessionId)
    }
})

test("compress holding the lock makes vacuum wait without deadlocking", { timeout: 10_000 }, async () => {
    const sessionId = `ses_t27_compress_hold_${process.pid}_${Date.now()}`
    const messages = buildMessages(sessionId)
    const state = await seedSession(sessionId)
    const compressEntered = deferred()
    let compressReleased = false
    let vacuumFinished = false

    try {
        const compressHolder = withSessionLock(sessionId, async () => {
            compressEntered.resolve()
            await sleep(100)
            compressReleased = true
        })
        await compressEntered.promise

        const vacuum = runVacuum(sessionId, state, messages).then((report) => {
            vacuumFinished = true
            return report
        })

        await sleep(25)
        assert.equal(compressReleased, false, "compress simulation should still hold the lock")
        assert.equal(vacuumFinished, false, "vacuum should wait while compress holds the lock")

        const [, vacuumReport] = await withTimeout(
            Promise.all([compressHolder, vacuum]),
            5_000,
            "vacuum waiting for compress lock",
        )

        assert.equal(vacuumReport?.snapshot_version, 1)
        assert.equal(vacuumFinished, true)
    } finally {
        await cleanupSession(sessionId)
    }
})

test("hook-triggered save during vacuum waits for the session lock", { timeout: 10_000 }, async () => {
    const sessionId = `ses_t27_hook_save_${process.pid}_${Date.now()}`
    const state = await seedSession(sessionId)
    const messages = buildMessages(sessionId, "-hook")
    const vacuumEntered = deferred()
    let vacuumReleased = false
    let hookFinished = false

    try {
        const vacuumHolder = withSessionLock(sessionId, async () => {
            vacuumEntered.resolve()
            await sleep(100)
            vacuumReleased = true
        })
        await vacuumEntered.promise

        const { client } = createClient(messages)
        const handler = createChatMessageTransformHandler(
            client,
            state,
            new Logger(false),
            buildConfig(),
            createPrompts() as unknown as PromptStore,
            { global: undefined, agents: {} },
        )
        const hookSave = handler({}, { messages }).then(() => {
            hookFinished = true
        })

        await sleep(25)
        assert.equal(vacuumReleased, false, "vacuum simulation should still hold the lock")
        assert.equal(hookFinished, false, "hook save should wait while vacuum holds the lock")

        await withTimeout(
            Promise.all([vacuumHolder, hookSave]),
            5_000,
            "hook save waiting for vacuum lock",
        )

        const persisted = await loadSessionState(sessionId, new Logger(false), { migrate: false })
        assert.equal(hookFinished, true)
        assert.equal(persisted?.messageIds?.byRawId["msg-user-1-hook"], "m0001")
    } finally {
        await cleanupSession(sessionId)
    }
})
