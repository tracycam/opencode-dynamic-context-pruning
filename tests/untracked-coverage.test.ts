import assert from "node:assert/strict"
import test from "node:test"

import { computeUntrackedRanges } from "../lib/state/coverage"
import { createSessionState, type SessionState, type WithParts } from "../lib/state"
import { countAllMessageTokens } from "../lib/token-utils"

function textPart(messageID: string, sessionID: string, id: string, text: string, ignored = false) {
    return {
        id,
        messageID,
        sessionID,
        type: "text" as const,
        text,
        ...(ignored ? { ignored: true } : {}),
    }
}

function createMessage(
    sessionID: string,
    id: string,
    index: number,
    options: { role?: "user" | "assistant"; words?: number; ignored?: boolean } = {},
): WithParts {
    const role = options.role ?? (index % 2 === 0 ? "assistant" : "user")
    return {
        info: {
            id,
            role,
            sessionID,
            agent: "assistant",
            model: { providerID: "test", modelID: "coverage-model" },
            time: { created: index },
        } as WithParts["info"],
        parts: [
            textPart(
                id,
                sessionID,
                `part-${index}`,
                Array.from({ length: options.words ?? index }, () => `word${index}`).join(" "),
                options.ignored,
            ),
        ],
    }
}

function buildMessages(sessionID: string, count: number): WithParts[] {
    return Array.from({ length: count }, (_, index) =>
        createMessage(sessionID, `msg-${index + 1}`, index + 1),
    )
}

function assignRef(state: SessionState, message: WithParts, refIndex: number): void {
    const ref = `m${String(refIndex).padStart(4, "0")}`
    state.messageIds.byRawId.set(message.info.id, ref)
    state.messageIds.byRef.set(ref, message.info.id)
}

function trackMessage(
    state: SessionState,
    message: WithParts,
    refIndex: number,
    activeBlockIds?: number[],
): void {
    assignRef(state, message, refIndex)
    if (activeBlockIds !== undefined) {
        state.prune.messages.byMessageId.set(message.info.id, {
            tokenCount: 100,
            allBlockIds: activeBlockIds,
            activeBlockIds,
        })
    }
}

test("empty messages return empty ranges and zero totals", () => {
    const state = createSessionState()

    const coverage = computeUntrackedRanges(state, [])

    assert.deepEqual(coverage, {
        ranges: [],
        totalUntrackedCount: 0,
        totalUntrackedTokens: 0,
    })
})

test("all tracked messages return empty ranges", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_all_tracked", 3)
    messages.forEach((message, index) => {
        trackMessage(state, message, index + 1, [index + 1])
    })

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(coverage.ranges, [])
    assert.equal(coverage.totalUntrackedCount, 0)
    assert.equal(coverage.totalUntrackedTokens, 0)
})

test("all untracked messages return one range with correct totals", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_all_untracked", 3)
    messages.forEach((message, index) => {
        assignRef(state, message, index + 1)
    })

    const coverage = computeUntrackedRanges(state, messages)
    const expectedTokens = messages.reduce((total, message) => total + countAllMessageTokens(message), 0)

    assert.deepEqual(coverage.ranges, [
        { startId: "msg-1", endId: "msg-3", messageCount: 3, approxTokens: expectedTokens },
    ])
    assert.equal(coverage.totalUntrackedCount, 3)
    assert.equal(coverage.totalUntrackedTokens, expectedTokens)
})

test("tracked-untracked-tracked-untracked messages produce two ranges", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_two_ranges", 4)
    const msg1 = messages[0] as WithParts
    const msg2 = messages[1] as WithParts
    const msg3 = messages[2] as WithParts
    const msg4 = messages[3] as WithParts
    trackMessage(state, msg1, 1, [1])
    trackMessage(state, msg2, 2)
    trackMessage(state, msg3, 3, [2])
    trackMessage(state, msg4, 4)

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(
        coverage.ranges.map(({ startId, endId, messageCount }) => ({ startId, endId, messageCount })),
        [
            { startId: "msg-2", endId: "msg-2", messageCount: 1 },
            { startId: "msg-4", endId: "msg-4", messageCount: 1 },
        ],
    )
})

test("messages absent from byRawId are skipped without splitting an untracked run", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_missing_ref", 3)
    const msg1 = messages[0] as WithParts
    const msg3 = messages[2] as WithParts
    trackMessage(state, msg1, 1)
    trackMessage(state, msg3, 3)

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(
        coverage.ranges.map(({ startId, endId, messageCount }) => ({ startId, endId, messageCount })),
        [{ startId: "msg-1", endId: "msg-3", messageCount: 2 }],
    )
})

test("ignored user messages are skipped without splitting an untracked run", () => {
    const state = createSessionState()
    const messages = [
        createMessage("ses_ignored_user", "msg-1", 1, { role: "user" }),
        createMessage("ses_ignored_user", "msg-2", 2, { role: "user", ignored: true }),
        createMessage("ses_ignored_user", "msg-3", 3, { role: "assistant" }),
    ]
    messages.forEach((message, index) => {
        trackMessage(state, message, index + 1)
    })

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(
        coverage.ranges.map(({ startId, endId, messageCount }) => ({ startId, endId, messageCount })),
        [{ startId: "msg-1", endId: "msg-3", messageCount: 2 }],
    )
})

test("deactivated block parent with no active block ids counts as untracked", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_deactivated_parent", 1)
    const msg1 = messages[0] as WithParts
    trackMessage(state, msg1, 1, [])

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(
        coverage.ranges.map(({ startId, endId, messageCount }) => ({ startId, endId, messageCount })),
        [{ startId: "msg-1", endId: "msg-1", messageCount: 1 }],
    )
})

test("range approxTokens is the sum of countAllMessageTokens over its messages", () => {
    const state = createSessionState()
    const messages = [
        createMessage("ses_range_tokens", "msg-1", 1, { words: 30 }),
        createMessage("ses_range_tokens", "msg-2", 2, { words: 45 }),
    ]
    messages.forEach((message, index) => {
        trackMessage(state, message, index + 1)
    })

    const coverage = computeUntrackedRanges(state, messages)
    const msg1 = messages[0] as WithParts
    const msg2 = messages[1] as WithParts

    assert.equal(
        coverage.ranges[0]?.approxTokens,
        countAllMessageTokens(msg1) + countAllMessageTokens(msg2),
    )
})

test("total untracked count and tokens equal the sum across ranges", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_total_sums", 4)
    const msg1 = messages[0] as WithParts
    const msg2 = messages[1] as WithParts
    const msg3 = messages[2] as WithParts
    const msg4 = messages[3] as WithParts
    trackMessage(state, msg1, 1)
    trackMessage(state, msg2, 2, [1])
    trackMessage(state, msg3, 3)
    trackMessage(state, msg4, 4)

    const coverage = computeUntrackedRanges(state, messages)

    assert.equal(
        coverage.totalUntrackedCount,
        coverage.ranges.reduce((total, range) => total + range.messageCount, 0),
    )
    assert.equal(
        coverage.totalUntrackedTokens,
        coverage.ranges.reduce((total, range) => total + range.approxTokens, 0),
    )
})

test("ranges are returned oldest-first", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_ordering", 5)
    const msg1 = messages[0] as WithParts
    const msg2 = messages[1] as WithParts
    const msg3 = messages[2] as WithParts
    const msg4 = messages[3] as WithParts
    const msg5 = messages[4] as WithParts
    trackMessage(state, msg1, 1)
    trackMessage(state, msg2, 2, [1])
    trackMessage(state, msg3, 3)
    trackMessage(state, msg4, 4, [2])
    trackMessage(state, msg5, 5)

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(
        coverage.ranges.map((range) => range.startId),
        ["msg-1", "msg-3", "msg-5"],
    )
})

test("interleaved ignored user messages do not split an untracked run", () => {
    const state = createSessionState()
    const messages = [
        createMessage("ses_ignored_interleaved", "msg-1", 1, { role: "assistant", words: 10 }),
        createMessage("ses_ignored_interleaved", "msg-2", 2, { role: "user", ignored: true }),
        createMessage("ses_ignored_interleaved", "msg-3", 3, { role: "user", ignored: true }),
        createMessage("ses_ignored_interleaved", "msg-4", 4, { role: "assistant", words: 10 }),
    ]
    messages.forEach((message, index) => {
        trackMessage(state, message, index + 1)
    })

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(
        coverage.ranges.map(({ startId, endId, messageCount }) => ({ startId, endId, messageCount })),
        [{ startId: "msg-1", endId: "msg-4", messageCount: 2 }],
    )
})

test("deactivated rollup parent with inactive block lineage counts as untracked", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_deactivated_rollup_parent", 1)
    const message = messages[0] as WithParts
    assignRef(state, message, 1)
    state.prune.messages.byMessageId.set(message.info.id, {
        tokenCount: 100,
        allBlockIds: [1, 2, 3],
        activeBlockIds: [],
    })

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(
        coverage.ranges.map(({ startId, endId, messageCount }) => ({ startId, endId, messageCount })),
        [{ startId: "msg-1", endId: "msg-1", messageCount: 1 }],
    )
})

test("identical-token ranges keep deterministic chronological ordering", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_identical_ordering", 5)
    const msg1 = messages[0] as WithParts
    const msg2 = messages[1] as WithParts
    const msg3 = messages[2] as WithParts
    const msg4 = messages[3] as WithParts
    const msg5 = messages[4] as WithParts
    trackMessage(state, msg1, 1)
    trackMessage(state, msg2, 2, [1])
    trackMessage(state, msg3, 3)
    trackMessage(state, msg4, 4, [2])
    trackMessage(state, msg5, 5)

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(
        coverage.ranges.map((range) => range.startId),
        ["msg-1", "msg-3", "msg-5"],
    )
})

test("single-message untracked run can be flanked by tracked messages", () => {
    const state = createSessionState()
    const messages = buildMessages("ses_single_flanked", 3)
    const msg1 = messages[0] as WithParts
    const msg2 = messages[1] as WithParts
    const msg3 = messages[2] as WithParts
    trackMessage(state, msg1, 1, [1])
    trackMessage(state, msg2, 2)
    trackMessage(state, msg3, 3, [2])

    const coverage = computeUntrackedRanges(state, messages)

    assert.deepEqual(
        coverage.ranges.map(({ startId, endId, messageCount }) => ({ startId, endId, messageCount })),
        [{ startId: "msg-2", endId: "msg-2", messageCount: 1 }],
    )
})
