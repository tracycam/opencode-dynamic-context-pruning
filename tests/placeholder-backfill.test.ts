import assert from "node:assert/strict"
import test from "node:test"
import { parseStructuralRefs } from "../lib/compress/placeholder-parser"
import { wrapBlockSummary, wrapCompressedSummary } from "../lib/compress/state"

function parseKnownStructuralRefs(summary: string, blockIds = [3, 7]): number[] {
    return parseStructuralRefs(
        summary,
        new Map(blockIds.map((id) => [id, { id }])),
        new Map<number, unknown>(),
    )
}

function consumedBlock(id: number, body: string) {
    return { id, summary: wrapBlockSummary(id, body), schemaVersion: 2 }
}

test("structural standalone refs are extracted", () => {
    assert.deepEqual(parseKnownStructuralRefs("(b3) and (b7)"), [3, 7])
})

test("prose placeholder mentions are rejected", () => {
    assert.deepEqual(parseKnownStructuralRefs("the algorithm in (b3) was refactored"), [])
})

test("fenced code placeholders are rejected", () => {
    assert.deepEqual(parseKnownStructuralRefs("```\n(b3)\n```"), [])
})

test("inline backtick placeholders are rejected", () => {
    assert.deepEqual(parseKnownStructuralRefs("`(b3)`"), [])
})

test("multiple adjacent structural refs are extracted", () => {
    assert.deepEqual(parseKnownStructuralRefs("(b3) (b7)"), [3, 7])
})

test("structural refs are deduplicated", () => {
    assert.deepEqual(parseKnownStructuralRefs("(b3) and also (b3)"), [3])
})

test("range backfill filters refs missing from consumed and stored blocks", () => {
    const consumedBlocks = [consumedBlock(3, "known block")]
    const blocksById = new Map([[3, { summary: consumedBlocks[0].summary, refBlockIds: [] }]])

    const wrapped = wrapCompressedSummary({
        blockId: 4,
        modelSummary: "(b999)",
        consumedBlocks,
        blocksById,
        mode: "range",
    })

    assert.ok(!wrapped.refBlockIds.includes(999))
})

test("comma-grouped refs follow the current structural grammar", () => {
    assert.deepEqual(parseKnownStructuralRefs("(b3, b7)"), [])
})
