import assert from "node:assert/strict"
import test from "node:test"
import { deduplicateBlockContent } from "../lib/compress/dedup"
import { parseStructuralRefs } from "../lib/compress/placeholder-parser"
import { wrapBlockSummary, wrapCompressedSummary } from "../lib/compress/state"

function consumedBlock(id: number, body: string) {
    return { id, summary: wrapBlockSummary(id, body), schemaVersion: 2 }
}

test("range-mode structural backfill recovers consumed placeholders after dedup misses", () => {
    const consumedBlocks = [consumedBlock(3, "alpha body"), consumedBlock(7, "beta body")]
    const blocksById = new Map(
        consumedBlocks.map((block) => [
            block.id,
            { summary: block.summary, refBlockIds: [], schemaVersion: 2 },
        ]),
    )
    const summary = "(b3)\n(b7)"

    const dedupOnly = deduplicateBlockContent(summary, consumedBlocks, blocksById)
    const wrapped = wrapCompressedSummary({
        blockId: 8,
        modelSummary: summary,
        consumedBlocks,
        blocksById,
        mode: "range",
    })

    assert.deepEqual(dedupOnly.refBlockIds, [])
    assert.deepEqual(wrapped.refBlockIds, [3, 7])
})

test("message mode does not backfill structural placeholders", () => {
    const blocksById = new Map([[3, { summary: wrapBlockSummary(3, "stored"), refBlockIds: [] }]])

    const wrapped = wrapCompressedSummary({
        blockId: 8,
        modelSummary: "(b3)",
        consumedBlocks: [],
        blocksById,
        mode: "message",
    })

    assert.deepEqual(wrapped.refBlockIds, [])
})

test("range-mode backfill ignores active blocks that were not consumed", () => {
    const blocksById = new Map([[3, { summary: wrapBlockSummary(3, "stored"), refBlockIds: [] }]])

    const wrapped = wrapCompressedSummary({
        blockId: 8,
        modelSummary: "(b3)",
        consumedBlocks: [],
        blocksById,
        mode: "range",
    })

    assert.deepEqual(wrapped.refBlockIds, [])
})

test("structural parser rejects prose, fenced code, and inline code", () => {
    const consumedBlocks = new Map([[3, { id: 3 }]])
    const blocksById = new Map<number, unknown>()

    assert.deepEqual(parseStructuralRefs("the algorithm in (b3) was refactored", consumedBlocks, blocksById), [])
    assert.deepEqual(parseStructuralRefs("```ts\n(b3)\n```", consumedBlocks, blocksById), [])
    assert.deepEqual(parseStructuralRefs("inline `(b3)` only", consumedBlocks, blocksById), [])
})

test("structural parser preserves order, dedupes, and handles large block ids", () => {
    const consumedBlocks = new Map([[1000, { id: 1000 }], [7, { id: 7 }]])
    const blocksById = new Map<number, unknown>()

    assert.deepEqual(parseStructuralRefs("see (b1000) and (b7) and (b1000)", consumedBlocks, blocksById), [1000, 7])
})

test("structural parser handles long connector chains iteratively", () => {
    const refs = Array.from({ length: 300 }, (_, index) => index + 1)
    const consumedBlocks = new Map(refs.map((id) => [id, { id }]))
    const summary = refs.map((id) => `(b${id})`).join(" and ")

    assert.deepEqual(parseStructuralRefs(summary, consumedBlocks, new Map()), refs)
})
