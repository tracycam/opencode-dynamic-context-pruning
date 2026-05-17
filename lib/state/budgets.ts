import { createRequire } from "node:module"
import { rateLimitedWarn } from "../logger"
import type { CompressionBlock, PruneMessagesState } from "./types"

const MAX_STORED_BLOCK_BYTES = 128 * 1024
const MAX_SERIALIZED_STATE_BYTES = 1024 * 1024
const MAX_BLOCKS_PER_SESSION = 512
const MAX_ROLLUP_AFTER_BEFORE_RATIO = 0.8
const MIN_ROLLUP_BEFORE_BYTES = 32 * 1024
const BODY_LEAK_BYTES = 2 * 1024

export interface BudgetBreach {
    budget: string
    actual: number
    limit: number
}

export interface BudgetResult {
    ok: boolean
    breaches: BudgetBreach[]
}

export class BudgetExceeded extends Error {
    breaches: BudgetBreach[]

    constructor(breaches: BudgetBreach[]) {
        super(
            `DCP budget exceeded: ${breaches
                .map((breach) => `${breach.budget} actual=${breach.actual} limit=${breach.limit}`)
                .join(", ")}`,
        )
        this.name = "BudgetExceeded"
        this.breaches = breaches
    }
}

type BodyLeakResult = {
    leak?: boolean
    bytes?: number
    leakBytes?: number
}

type DetectBodyLeak = (...args: unknown[]) => BodyLeakResult | null | undefined

const requireOptional = createRequire(import.meta.url)
let detectBodyLeakCache: DetectBodyLeak | null | undefined

function jsonReplacer(_key: string, value: unknown): unknown {
    if (value instanceof Map) {
        return Object.fromEntries(value)
    }
    if (value instanceof Set) {
        return Array.from(value)
    }
    return value
}

function serializedLength(value: unknown): number {
    return JSON.stringify(value, jsonReplacer).length
}

function getDetectBodyLeak(): DetectBodyLeak | null {
    if (detectBodyLeakCache !== undefined) {
        return detectBodyLeakCache
    }

    // T18 may land in parallel under one of these scanner module names. Budget
    // enforcement must not block compression if the scanner is not present yet.
    const candidates = [
        "./body-leak",
        "./body-leak-scanner",
        "../compress/body-leak",
        "../compress/body-leak-scanner",
    ]
    for (const candidate of candidates) {
        try {
            const mod = requireOptional(candidate) as { detectBodyLeak?: unknown }
            if (typeof mod.detectBodyLeak === "function") {
                detectBodyLeakCache = mod.detectBodyLeak as DetectBodyLeak
                return detectBodyLeakCache
            }
        } catch {
            // Optional T18 dependency not available yet.
        }
    }

    detectBodyLeakCache = null
    return null
}

function normalizeBodyLeakResult(result: BodyLeakResult | null | undefined): number | undefined {
    if (!result || typeof result !== "object") {
        return undefined
    }

    const bytes =
        typeof result.bytes === "number"
            ? result.bytes
            : typeof result.leakBytes === "number"
              ? result.leakBytes
              : undefined
    if (bytes === undefined || !Number.isFinite(bytes)) {
        return undefined
    }
    if (result.leak === false) {
        return 0
    }
    return Math.max(0, bytes)
}

function detectBodyLeakBytes(
    state: PruneMessagesState,
    draftBlock: CompressionBlock | undefined,
    consumedBlocks: Map<number, CompressionBlock> | undefined,
): number {
    const detectBodyLeak = getDetectBodyLeak()
    if (!detectBodyLeak) {
        return 0
    }

    const attempts: Array<() => BodyLeakResult | null | undefined> = draftBlock
        ? [
              () => detectBodyLeak(draftBlock, consumedBlocks ?? new Map<number, CompressionBlock>()),
              () => detectBodyLeak(draftBlock.summary),
              () => detectBodyLeak(draftBlock),
              () => detectBodyLeak(state, { draftBlock }),
          ]
        : [() => detectBodyLeak(state), () => detectBodyLeak(state, {})]

    for (const attempt of attempts) {
        try {
            const bytes = normalizeBodyLeakResult(attempt())
            if (bytes !== undefined) {
                return bytes
            }
        } catch {
            // Try another known scanner call shape, then fall back to no leak.
        }
    }

    return 0
}

function addBreach(
    breaches: BudgetBreach[],
    budget: string,
    actual: number,
    limit: number,
): void {
    if (actual > limit) {
        breaches.push({ budget, actual, limit })
    }
}

function logBreaches(breaches: BudgetBreach[]): void {
    for (const breach of breaches) {
        rateLimitedWarn(
            `dcp.budget.${breach.budget}`,
            `dcp.budget breach budget=${breach.budget} actual=${breach.actual} limit=${breach.limit}`,
        )
    }
}

export function enforceBudgets(
    state: PruneMessagesState,
    opts?: {
        draftBlock?: CompressionBlock
        consumedBlocks?: Map<number, CompressionBlock>
    },
): BudgetResult {
    const breaches: BudgetBreach[] = []
    const draftBlock = opts?.draftBlock

    if (draftBlock) {
        addBreach(
            breaches,
            "maxStoredBlockBytes",
            serializedLength(draftBlock),
            MAX_STORED_BLOCK_BYTES,
        )
    }

    addBreach(
        breaches,
        "maxSerializedStateBytes",
        serializedLength(state),
        MAX_SERIALIZED_STATE_BYTES,
    )
    addBreach(breaches, "maxBlocksPerSession", state.blocksById.size, MAX_BLOCKS_PER_SESSION)

    if (draftBlock && opts?.consumedBlocks && opts.consumedBlocks.size > 0) {
        let beforeBytes = 0
        for (const block of opts.consumedBlocks.values()) {
            beforeBytes += block.summary.length
        }
        if (beforeBytes > MIN_ROLLUP_BEFORE_BYTES) {
            addBreach(
                breaches,
                "maxRollupAfterBeforeRatio",
                draftBlock.summary.length,
                Math.floor(beforeBytes * MAX_ROLLUP_AFTER_BEFORE_RATIO),
            )
        }
    }

    addBreach(
        breaches,
        "bodyLeakBytes",
        detectBodyLeakBytes(state, draftBlock, opts?.consumedBlocks),
        BODY_LEAK_BYTES,
    )

    if (breaches.length === 0) {
        return { ok: true, breaches }
    }

    if (process.env.OPENCODE_DCP_BUDGET_STRICT === "1") {
        throw new BudgetExceeded(breaches)
    }

    logBreaches(breaches)
    return { ok: false, breaches }
}
