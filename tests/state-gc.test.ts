import assert from "node:assert/strict"
import test from "node:test"

import { compactPruneMessagesState } from "../lib/state/gc"
import type {
    CompressionBlock,
    PrunedMessageEntry,
    PruneMessagesState,
} from "../lib/state/types"

function makeBlock(overrides: Partial<CompressionBlock> & { blockId: number }): CompressionBlock {
    return {
        blockId: overrides.blockId,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 100,
        summaryTokens: 10,
        durationMs: 0,
        mode: "range",
        topic: `block-${overrides.blockId}`,
        startId: `m${overrides.blockId}`,
        endId: `m${overrides.blockId}`,
        anchorMessageId: `anchor-${overrides.blockId}`,
        compressMessageId: `compress-${overrides.blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: 1,
        summary: `summary ${overrides.blockId}`,
        ...overrides,
    }
}

function makeState(blocks: CompressionBlock[] = []): PruneMessagesState {
    const blocksById = new Map<number, CompressionBlock>()
    const activeBlockIds = new Set<number>()
    for (const block of blocks) {
        blocksById.set(block.blockId, block)
        if (block.active) {
            activeBlockIds.add(block.blockId)
        }
    }
    const maxId = blocks.length > 0 ? Math.max(...blocks.map((b) => b.blockId)) : 0
    return {
        byMessageId: new Map<string, PrunedMessageEntry>(),
        blocksById,
        activeBlockIds,
        activeByAnchorMessageId: new Map<string, number>(),
        nextBlockId: maxId + 1,
        nextRunId: 1,
    }
}

function stableStringify(state: PruneMessagesState): string {
    const replacer = (block: CompressionBlock) => ({
        ...block,
        refBlockIds: block.refBlockIds === undefined ? undefined : [...block.refBlockIds],
        includedBlockIds: [...block.includedBlockIds],
        consumedBlockIds: [...block.consumedBlockIds],
        parentBlockIds: [...block.parentBlockIds],
        directMessageIds: [...block.directMessageIds],
        directToolIds: [...block.directToolIds],
        effectiveMessageIds: [...block.effectiveMessageIds],
        effectiveToolIds: [...block.effectiveToolIds],
    })
    const serialized = {
        byMessageId: Array.from(state.byMessageId.entries()).sort(([a], [b]) =>
            a.localeCompare(b),
        ),
        blocksById: Array.from(state.blocksById.entries())
            .sort(([a], [b]) => a - b)
            .map(([id, block]) => [id, replacer(block)] as const),
        activeBlockIds: [...state.activeBlockIds].sort((a, b) => a - b),
        activeByAnchorMessageId: Array.from(state.activeByAnchorMessageId.entries()).sort(
            ([a], [b]) => a.localeCompare(b),
        ),
        nextBlockId: state.nextBlockId,
        nextRunId: state.nextRunId,
    }
    return JSON.stringify(serialized)
}

test("compactPruneMessagesState on empty state is a no-op equivalent", () => {
    const state = makeState([])
    const compacted = compactPruneMessagesState(state)

    assert.equal(compacted.blocksById.size, 0)
    assert.equal(compacted.activeBlockIds.size, 0)
    assert.equal(compacted.byMessageId.size, 0)
    assert.equal(compacted.activeByAnchorMessageId.size, 0)
    assert.equal(compacted.nextBlockId, state.nextBlockId)
    assert.equal(compacted.nextRunId, state.nextRunId)
    assert.notStrictEqual(compacted, state)
    assert.notStrictEqual(compacted.blocksById, state.blocksById)
    assert.notStrictEqual(compacted.activeBlockIds, state.activeBlockIds)
})

test("compactPruneMessagesState retains a single active block with no refs", () => {
    const b1 = makeBlock({ blockId: 1, active: true, refBlockIds: [] })
    const state = makeState([b1])

    const compacted = compactPruneMessagesState(state)

    assert.deepEqual([...compacted.blocksById.keys()], [1])
    assert.deepEqual([...compacted.activeBlockIds], [1])
    assert.notStrictEqual(compacted.blocksById.get(1), b1)
    assert.equal(compacted.blocksById.get(1)?.summary, "summary 1")
})

test("compactPruneMessagesState preserves inactive children reachable via refBlockIds", () => {
    const b1 = makeBlock({ blockId: 1, active: false, refBlockIds: [] })
    const b2 = makeBlock({ blockId: 2, active: true, refBlockIds: [1] })
    const state = makeState([b1, b2])

    const compacted = compactPruneMessagesState(state)

    assert.deepEqual([...compacted.blocksById.keys()].sort((a, b) => a - b), [1, 2])
    assert.deepEqual([...compacted.activeBlockIds], [2])
    assert.equal(compacted.blocksById.get(1)?.active, false)
    assert.deepEqual(compacted.blocksById.get(2)?.refBlockIds, [1])
})

test("compactPruneMessagesState drops inactive blocks not referenced from any root", () => {
    const b1 = makeBlock({ blockId: 1, active: false, refBlockIds: [] })
    const b2 = makeBlock({ blockId: 2, active: true, refBlockIds: [] })
    const state = makeState([b1, b2])

    const compacted = compactPruneMessagesState(state)

    assert.deepEqual([...compacted.blocksById.keys()], [2])
    assert.deepEqual([...compacted.activeBlockIds], [2])
    assert.equal(compacted.blocksById.has(1), false)
})

test("compactPruneMessagesState keeps deactivatedByUser blocks as GC roots", () => {
    const b1 = makeBlock({
        blockId: 1,
        active: false,
        deactivatedByUser: true,
        refBlockIds: [],
    })
    const b2 = makeBlock({ blockId: 2, active: true, refBlockIds: [] })
    const state = makeState([b1, b2])

    const compacted = compactPruneMessagesState(state)

    assert.deepEqual([...compacted.blocksById.keys()].sort((a, b) => a - b), [1, 2])
    assert.deepEqual([...compacted.activeBlockIds], [2])
    assert.equal(compacted.blocksById.get(1)?.deactivatedByUser, true)
    assert.equal(compacted.blocksById.get(1)?.active, false)
})

test("compactPruneMessagesState retains a deep 5-level refBlockIds DAG", () => {
    const blocks = [
        makeBlock({ blockId: 1, active: false, refBlockIds: [] }),
        makeBlock({ blockId: 2, active: false, refBlockIds: [1] }),
        makeBlock({ blockId: 3, active: false, refBlockIds: [2] }),
        makeBlock({ blockId: 4, active: false, refBlockIds: [3] }),
        makeBlock({ blockId: 5, active: true, refBlockIds: [4] }),
    ]
    const state = makeState(blocks)

    const compacted = compactPruneMessagesState(state)

    assert.deepEqual(
        [...compacted.blocksById.keys()].sort((a, b) => a - b),
        [1, 2, 3, 4, 5],
    )
    assert.deepEqual([...compacted.activeBlockIds], [5])
    for (let id = 2; id <= 5; id++) {
        assert.deepEqual(compacted.blocksById.get(id)?.refBlockIds, [id - 1])
    }
})

test("compactPruneMessagesState keeps N=10 squash rollups bounded to <=2 blocks", () => {
    let state = makeState([makeBlock({ blockId: 1, active: true, refBlockIds: [] })])

    for (let next = 2; next <= 11; next++) {
        const prev = state.blocksById.get(next - 1)
        assert.ok(prev, `expected block ${next - 1} to exist before rollup`)
        const consumed: CompressionBlock = {
            ...prev,
            active: false,
            deactivatedByBlockId: next,
            deactivatedAt: next,
        }
        const rollup = makeBlock({
            blockId: next,
            active: true,
            refBlockIds: [],
            consumedBlockIds: [next - 1],
        })
        const blocksById = new Map(state.blocksById)
        blocksById.set(prev.blockId, consumed)
        blocksById.set(next, rollup)
        const activeBlockIds = new Set<number>([next])
        state = {
            byMessageId: state.byMessageId,
            blocksById,
            activeBlockIds,
            activeByAnchorMessageId: state.activeByAnchorMessageId,
            nextBlockId: next + 1,
            nextRunId: state.nextRunId,
        }
        state = compactPruneMessagesState(state)
        assert.ok(
            state.blocksById.size <= 2,
            `after rollup to b${next}, blocksById.size=${state.blocksById.size}`,
        )
    }

    assert.ok(state.blocksById.size <= 2)
    assert.deepEqual([...state.activeBlockIds], [11])
})

test("compactPruneMessagesState is idempotent: compact(compact(s)) deep-equals compact(s)", () => {
    const blocks = [
        makeBlock({ blockId: 1, active: false, refBlockIds: [] }),
        makeBlock({ blockId: 2, active: false, refBlockIds: [1] }),
        makeBlock({
            blockId: 3,
            active: false,
            deactivatedByUser: true,
            refBlockIds: [],
        }),
        makeBlock({ blockId: 4, active: true, refBlockIds: [2] }),
        makeBlock({ blockId: 99, active: false, refBlockIds: [] }),
    ]
    const state = makeState(blocks)
    state.byMessageId.set("msg-a", {
        tokenCount: 50,
        allBlockIds: [1, 2, 4, 99],
        activeBlockIds: [4],
    })
    state.activeByAnchorMessageId.set("anchor-4", 4)

    const once = compactPruneMessagesState(state)
    const twice = compactPruneMessagesState(once)

    assert.equal(stableStringify(once), stableStringify(twice))
    assert.deepEqual(
        [...twice.blocksById.keys()].sort((a, b) => a - b),
        [1, 2, 3, 4],
    )
})

test("compactPruneMessagesState is pure: input state is unchanged after compact", () => {
    const blocks = [
        makeBlock({ blockId: 1, active: false, refBlockIds: [] }),
        makeBlock({ blockId: 2, active: true, refBlockIds: [1] }),
        makeBlock({ blockId: 3, active: false, refBlockIds: [] }),
    ]
    const state = makeState(blocks)
    state.byMessageId.set("msg-a", {
        tokenCount: 42,
        allBlockIds: [1, 2, 3],
        activeBlockIds: [2],
    })
    state.activeByAnchorMessageId.set("anchor-2", 2)

    const before = stableStringify(state)
    const blocksByIdRef = state.blocksById
    const activeBlockIdsRef = state.activeBlockIds
    const block1Ref = state.blocksById.get(1)

    compactPruneMessagesState(state)

    const after = stableStringify(state)
    assert.equal(before, after)
    assert.strictEqual(state.blocksById, blocksByIdRef)
    assert.strictEqual(state.activeBlockIds, activeBlockIdsRef)
    assert.strictEqual(state.blocksById.get(1), block1Ref)
})

test("compactPruneMessagesState rebuilds byMessageId: tokens preserved, dropped when dead, activeBlockIds intersected", () => {
    const blocks = [
        makeBlock({ blockId: 1, active: false, refBlockIds: [] }),
        makeBlock({ blockId: 2, active: true, refBlockIds: [1] }),
        makeBlock({ blockId: 9, active: false, refBlockIds: [] }),
    ]
    const state = makeState(blocks)
    // kept-live: references live blocks; tokenCount preserved, activeBlockIds = live ∩ active = {2}
    state.byMessageId.set("msg-live", {
        tokenCount: 77,
        allBlockIds: [1, 2, 9],
        activeBlockIds: [2],
    })
    // kept-zero-tokens-live: tokenCount=0 but still references live block; kept because allBlockIds non-empty
    state.byMessageId.set("msg-zero-live", {
        tokenCount: 0,
        allBlockIds: [2],
        activeBlockIds: [2],
    })
    // kept-nonzero-dead: references only dead block, tokenCount>0 → entry survives with empty arrays
    state.byMessageId.set("msg-nonzero-dead", {
        tokenCount: 13,
        allBlockIds: [9],
        activeBlockIds: [],
    })
    // dropped: references only dead block AND tokenCount=0
    state.byMessageId.set("msg-dropped", {
        tokenCount: 0,
        allBlockIds: [9],
        activeBlockIds: [],
    })

    const compacted = compactPruneMessagesState(state)

    const live = compacted.byMessageId.get("msg-live")
    assert.ok(live)
    assert.equal(live.tokenCount, 77)
    assert.deepEqual([...live.allBlockIds].sort((a, b) => a - b), [1, 2])
    assert.deepEqual(live.activeBlockIds, [2])

    const zeroLive = compacted.byMessageId.get("msg-zero-live")
    assert.ok(zeroLive)
    assert.equal(zeroLive.tokenCount, 0)
    assert.deepEqual(zeroLive.allBlockIds, [2])
    assert.deepEqual(zeroLive.activeBlockIds, [2])

    const nonzeroDead = compacted.byMessageId.get("msg-nonzero-dead")
    assert.ok(nonzeroDead)
    assert.equal(nonzeroDead.tokenCount, 13)
    assert.deepEqual(nonzeroDead.allBlockIds, [])
    assert.deepEqual(nonzeroDead.activeBlockIds, [])

    assert.equal(compacted.byMessageId.has("msg-dropped"), false)
})
