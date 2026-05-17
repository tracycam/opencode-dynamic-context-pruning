import { rateLimitedWarn } from "../logger"
import type { CompressionBlock } from "./types"

const SHINGLE_SIZE = 256
const SHINGLE_STEP = 128
const OP_CAP = 10_000
const LEAK_THRESHOLD_BYTES = 2_048

export interface BodyLeakResult {
    leak: boolean
    bytes: number
    skipped: boolean
}

type CompressionBlockWithBodies = CompressionBlock & {
    storedSummary?: unknown
    renderedSummary?: unknown
}

function getDraftSummary(block: CompressionBlock): string {
    const blockWithBodies = block as CompressionBlockWithBodies
    return typeof blockWithBodies.storedSummary === "string"
        ? blockWithBodies.storedSummary
        : block.summary
}

function getConsumedSummary(block: CompressionBlock): string {
    const blockWithBodies = block as CompressionBlockWithBodies

    if (typeof blockWithBodies.storedSummary === "string") {
        return blockWithBodies.storedSummary
    }

    if (typeof blockWithBodies.renderedSummary === "string") {
        return blockWithBodies.renderedSummary
    }

    return block.summary
}

export function detectBodyLeak(
    draftBlock: CompressionBlock,
    consumedBlocks: Map<number, CompressionBlock>,
): BodyLeakResult {
    const draftSummary = getDraftSummary(draftBlock)
    let bytes = 0
    let operations = 0

    for (const [blockId, block] of consumedBlocks.entries()) {
        const body = getConsumedSummary(block)

        for (let i = 0; i < body.length; i += SHINGLE_STEP) {
            const shingle = body.slice(i, i + SHINGLE_SIZE)
            if (shingle.length !== SHINGLE_SIZE) {
                continue
            }

            if (operations + 1 > OP_CAP) {
                rateLimitedWarn(
                    "body-leak-cap",
                    `dcp.body_leak.cap blockId=${blockId} ops=${operations} cap=${OP_CAP} bytes=${bytes}`,
                )
                return { leak: false, bytes, skipped: true }
            }

            operations++

            if (draftSummary.includes(shingle)) {
                bytes += shingle.length
            }
        }
    }

    return { leak: bytes > LEAK_THRESHOLD_BYTES, bytes, skipped: false }
}
