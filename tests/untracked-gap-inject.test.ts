import assert from "node:assert/strict"
import test from "node:test"

import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { injectCompressNudges } from "../lib/messages/inject/inject"
import { CONTEXT_LIMIT_NUDGE } from "../lib/prompts/context-limit-nudge"
import { ITERATION_NUDGE } from "../lib/prompts/iteration-nudge"
import type { RuntimePrompts } from "../lib/prompts/store"
import { TURN_NUDGE } from "../lib/prompts/turn-nudge"
import { createSessionState, loadSessionState, type SessionState, type WithParts } from "../lib/state"
import { LARGE_UNTRACKED_TOKEN_THRESHOLD } from "../lib/state/coverage"

function buildConfig(): PluginConfig {
    return {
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
            summaryBuffer: true,
            maxContextLimit: 1_000_000,
            minContextLimit: 1,
            nudgeFrequency: 1,
            iterationNudgeThreshold: 2,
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
}

function prompts(): RuntimePrompts {
    return {
        system: "",
        compressRange: "",
        compressMessage: "",
        contextLimitNudge: CONTEXT_LIMIT_NUDGE,
        turnNudge: TURN_NUDGE,
        iterationNudge: ITERATION_NUDGE,
        manualExtension: "",
        subagentExtension: "",
    }
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return { id, messageID, sessionID, type: "text" as const, text }
}

function compressToolPart(messageID: string, sessionID: string) {
    return {
        id: `${messageID}-compress-part`,
        messageID,
        sessionID,
        type: "tool" as const,
        tool: "compress",
        callID: `${messageID}-compress-call`,
        state: { status: "completed" as const, input: {}, output: "compressed" },
    }
}

function repeatedWord(word: string, count: number): string {
    return Array.from({ length: count }, () => word).join(" ")
}

function createMessage(
    sessionID: string,
    id: string,
    role: "user" | "assistant",
    created: number,
    words: number,
    withCompress = false,
): WithParts {
    const parts: WithParts["parts"] = [
        textPart(id, sessionID, `${id}-text`, repeatedWord(`word${created}`, words)),
    ]
    if (withCompress) {
        parts.push(compressToolPart(id, sessionID) as WithParts["parts"][number])
    }

    return {
        info: {
            id,
            role,
            sessionID,
            agent: "assistant",
            model: { providerID: "test", modelID: "gap-inject-model" },
            time: { created },
            tokens: role === "assistant" ? { input: words, output: 1 } : undefined,
        } as WithParts["info"],
        parts,
    }
}

function seedCoverageRefs(state: SessionState, messages: WithParts[]): void {
    messages.forEach((message, index) => {
        const ref = `m${String(index + 1).padStart(4, "0")}`
        state.messageIds.byRawId.set(message.info.id, ref)
        state.messageIds.byRef.set(ref, message.info.id)
    })
}

function seedAnchors(state: SessionState): void {
    state.nudges.contextLimitAnchors.add("msg-assistant-compress")
    state.nudges.turnNudgeAnchors.add("msg-assistant-compress")
    state.nudges.iterationNudgeAnchors.add("msg-assistant-compress")
}

function buildMessages(words: number): WithParts[] {
    const sessionID = `ses_gap_inject_${words}`
    return [
        createMessage(sessionID, "msg-user-1", "user", 1, words),
        createMessage(sessionID, "msg-assistant-compress", "assistant", 2, 10, true),
    ]
}

function buildMessagesWithoutCompress(words: number): WithParts[] {
    const sessionID = `ses_gap_inject_no_compress_${words}`
    return [
        createMessage(sessionID, "msg-user-1", "user", 1, words),
        createMessage(sessionID, "msg-assistant-compress", "assistant", 2, 10, false),
    ]
}

async function waitForSavedAnchors(sessionId: string): Promise<string[]> {
    const logger = new Logger(false)
    for (let attempt = 0; attempt < 20; attempt++) {
        const persisted = await loadSessionState(sessionId, logger)
        if (persisted?.nudges.contextLimitAnchors?.length) {
            return persisted.nudges.contextLimitAnchors
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return []
}

test("compress completed with untracked coverage at or below threshold clears anchors", () => {
    const state = createSessionState()
    const messages = buildMessages(100)
    seedCoverageRefs(state, messages)
    seedAnchors(state)

    injectCompressNudges(state, buildConfig(), new Logger(false), messages, prompts())

    assert.equal(state.nudges.contextLimitAnchors.size, 0)
    assert.equal(state.nudges.turnNudgeAnchors.size, 0)
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)
})

test("compress completed with untracked coverage above threshold preserves all anchor maps", () => {
    const state = createSessionState()
    const messages = buildMessages(90_000)
    seedCoverageRefs(state, messages)
    seedAnchors(state)

    injectCompressNudges(state, buildConfig(), new Logger(false), messages, prompts())

    assert.ok(state.nudges.contextLimitAnchors.size > 0)
    assert.ok(state.nudges.turnNudgeAnchors.size > 0)
    assert.ok(state.nudges.iterationNudgeAnchors.size > 0)
})

test("preserved anchors re-inject the untracked gap diagnostic on the next turn", () => {
    const state = createSessionState()
    const messages = buildMessages(90_000)
    seedCoverageRefs(state, messages)
    seedAnchors(state)

    injectCompressNudges(state, buildConfig(), new Logger(false), messages, prompts())

    const injectedPart = messages[1]?.parts[0] as { text?: string } | undefined
    const injectedText = String(injectedPart?.text ?? "")
    assert.ok(state.nudges.contextLimitAnchors.size > 0)
    assert.match(injectedText, /Untracked messages \(NOT yet compressed\)/)
})

test("boundary at exactly threshold clears anchors", () => {
    const state = createSessionState()
    const messages = buildMessages(100)
    seedCoverageRefs(state, messages)
    seedAnchors(state)
    state.prune.messages.byMessageId.set("msg-user-1", {
        tokenCount: LARGE_UNTRACKED_TOKEN_THRESHOLD,
        allBlockIds: [],
        activeBlockIds: [],
    })

    injectCompressNudges(state, buildConfig(), new Logger(false), messages, prompts())

    assert.equal(state.nudges.contextLimitAnchors.size, 0)
    assert.equal(state.nudges.turnNudgeAnchors.size, 0)
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)
})

test("no-compress path does not clear anchors through preservation gating", () => {
    const state = createSessionState()
    const messages = buildMessagesWithoutCompress(90_000)
    seedCoverageRefs(state, messages)
    seedAnchors(state)

    injectCompressNudges(state, buildConfig(), new Logger(false), messages, prompts())

    assert.ok(state.nudges.contextLimitAnchors.size > 0)
    assert.ok(state.nudges.turnNudgeAnchors.size > 0)
    assert.ok(state.nudges.iterationNudgeAnchors.size > 0)
})

test("anchor preservation still persists session state", async () => {
    const state = createSessionState()
    state.sessionId = `ses_gap_inject_preserve_save_${Date.now()}_${Math.random().toString(16).slice(2)}`
    const messages = buildMessages(90_000)
    seedCoverageRefs(state, messages)
    seedAnchors(state)

    injectCompressNudges(state, buildConfig(), new Logger(false), messages, prompts())

    const savedContextAnchors = await waitForSavedAnchors(state.sessionId)
    assert.ok(savedContextAnchors.includes("msg-assistant-compress"))
})

test("threshold comparison clears below-or-equal gaps and preserves above-threshold gaps", () => {
    const belowState = createSessionState()
    const belowMessages = buildMessages(100)
    seedCoverageRefs(belowState, belowMessages)
    seedAnchors(belowState)

    injectCompressNudges(belowState, buildConfig(), new Logger(false), belowMessages, prompts())

    const aboveState = createSessionState()
    const aboveMessages = buildMessages(90_000)
    seedCoverageRefs(aboveState, aboveMessages)
    seedAnchors(aboveState)

    injectCompressNudges(aboveState, buildConfig(), new Logger(false), aboveMessages, prompts())

    assert.equal(belowState.nudges.contextLimitAnchors.size, 0)
    assert.ok(aboveState.nudges.contextLimitAnchors.size > 0)
})
