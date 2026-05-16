import type { SessionState } from "./types"

export interface UntrackedCoverage {
    ranges: Array<{
        startId: string
        endId: string
        messageCount: number
        approxTokens: number
    }>
    totalUntrackedCount: number
    totalUntrackedTokens: number
}

export const LARGE_UNTRACKED_TOKEN_THRESHOLD = 50_000

export function computeUntrackedRanges(
    _state: SessionState,
    _messages: unknown[],
): UntrackedCoverage {
    throw new Error("computeUntrackedRanges: not implemented yet — wired in C3")
}
