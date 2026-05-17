export type StructuralRefBlockSource =
    | ReadonlyArray<{ id: number }>
    | ReadonlyMap<number, unknown>

interface PlaceholderCandidate {
    blockId: number
    startIndex: number
    endIndex: number
}

/**
 * Parse structural `(bN)` refs from a summary without treating every prose
 * mention as a DAG edge. The scan is intentionally line-oriented so fenced
 * code and inline code spans can be ignored before placeholder candidates are
 * considered.
 */
export function parseStructuralRefs(
    summary: string,
    consumedBlocks: StructuralRefBlockSource,
    blocksById: ReadonlyMap<number, unknown>,
): number[] {
    const refs: number[] = []
    const seen = new Set<number>()
    let inFence = false

    for (const line of summary.split("\n")) {
        if (isFenceLine(line)) {
            inFence = !inFence
            continue
        }
        if (inFence) {
            continue
        }

        const structuralCandidates = parseStructuralLineCandidates(line)
        for (const candidate of structuralCandidates) {
            if (seen.has(candidate.blockId)) {
                continue
            }
            if (!hasKnownBlock(candidate.blockId, consumedBlocks, blocksById)) {
                continue
            }
            seen.add(candidate.blockId)
            refs.push(candidate.blockId)
        }
    }

    return refs
}

export function hasKnownBlock(
    blockId: number,
    consumedBlocks: StructuralRefBlockSource,
    blocksById: ReadonlyMap<number, unknown>,
): boolean {
    if (!Number.isInteger(blockId)) {
        return false
    }
    if (Array.isArray(consumedBlocks)) {
        return consumedBlocks.some((block) => block.id === blockId) || blocksById.has(blockId)
    }
    const consumedBlockMap = consumedBlocks as ReadonlyMap<number, unknown>
    return consumedBlockMap.has(blockId) || blocksById.has(blockId)
}

function parseStructuralLineCandidates(line: string): PlaceholderCandidate[] {
    const candidates: PlaceholderCandidate[] = []
    const structuralCandidates: PlaceholderCandidate[] = []
    let inInlineCode = false
    let index = 0

    while (index < line.length) {
        const current = line[index]
        if (current === "`") {
            inInlineCode = !inInlineCode
            index++
            continue
        }

        if (inInlineCode || current !== "(" || line[index + 1] !== "b") {
            index++
            continue
        }

        const digitStart = index + 2
        let digitEnd = digitStart
        while (digitEnd < line.length && isAsciiDigit(line[digitEnd])) {
            digitEnd++
        }

        if (digitEnd === digitStart || line[digitEnd] !== ")") {
            index++
            continue
        }

        const endIndex = digitEnd + 1
        if (!hasStructuralBoundaries(line, index, endIndex)) {
            index = endIndex
            continue
        }

        const blockId = Number.parseInt(line.slice(digitStart, digitEnd), 10)
        if (Number.isInteger(blockId)) {
            const candidate = { blockId, startIndex: index, endIndex }
            candidates.push(candidate)
            if (isStructuralContext(line, candidate, structuralCandidates)) {
                structuralCandidates.push(candidate)
            }
        }
        index = endIndex
    }

    return structuralCandidates
}

function hasStructuralBoundaries(line: string, startIndex: number, endIndex: number): boolean {
    const previous = startIndex === 0 ? "" : line[startIndex - 1]
    const next = endIndex >= line.length ? "" : line[endIndex]

    return isStructuralPrefix(previous) && isStructuralSuffix(next)
}

function isStructuralContext(
    line: string,
    candidate: PlaceholderCandidate,
    structuralCandidates: PlaceholderCandidate[],
): boolean {
    const before = line.slice(0, candidate.startIndex).trim()
    if (isStructuralPrefixText(before)) {
        return true
    }

    const previousStructural = structuralCandidates[structuralCandidates.length - 1]
    if (
        previousStructural &&
        isConnectorText(line.slice(previousStructural.endIndex, candidate.startIndex))
    ) {
        return true
    }

    return isReferenceCue(before) && isConnectorText(line.slice(candidate.endIndex))
}

function isStructuralPrefix(char: string): boolean {
    return char.length === 0 || isWhitespace(char) || char === "[" || char === "(" || char === "{" || char === "," || char === ";"
}

function isStructuralSuffix(char: string): boolean {
    return char.length === 0 || isWhitespace(char) || char === "]" || char === ")" || char === "," || char === "." || char === ";" || char === ":"
}

function isStructuralPrefixText(text: string): boolean {
    if (text.length === 0) {
        return true
    }
    if (text === ">" || text === "-" || text === "*" || text === "+") {
        return true
    }
    const last = text[text.length - 1]
    return last === "[" || last === "(" || last === "{" || last === "," || last === ";" || last === ":"
}

function isReferenceCue(text: string): boolean {
    const normalized = text.toLowerCase()
    return normalized === "see" || normalized === "ref" || normalized === "refs" || normalized === "reference" || normalized === "references"
}

function isConnectorText(text: string): boolean {
    let index = 0
    while (index < text.length) {
        const current = text[index]
        if (isWhitespace(current) || current === "," || current === ";" || current === ":") {
            index++
            continue
        }
        if (startsWithWord(text, index, "and")) {
            index += 3
            continue
        }
        if (startsWithWord(text, index, "or")) {
            index += 2
            continue
        }
        const placeholderEnd = scanPlaceholderToken(text, index)
        if (placeholderEnd !== -1) {
            index = placeholderEnd
            continue
        }
        return false
    }
    return true
}

function scanPlaceholderToken(text: string, index: number): number {
    if (text[index] !== "(" || text[index + 1] !== "b") {
        return -1
    }

    let cursor = index + 2
    while (cursor < text.length && isAsciiDigit(text[cursor])) {
        cursor++
    }
    if (cursor === index + 2 || text[cursor] !== ")") {
        return -1
    }
    return cursor + 1
}

function startsWithWord(text: string, index: number, word: string): boolean {
    if (text.slice(index, index + word.length).toLowerCase() !== word) {
        return false
    }
    const before = index === 0 ? "" : text[index - 1]
    const after = index + word.length >= text.length ? "" : text[index + word.length]
    return !isAsciiLetter(before) && !isAsciiLetter(after)
}

function isFenceLine(line: string): boolean {
    return line.trimStart().startsWith("```")
}

function isWhitespace(char: string): boolean {
    return char === " " || char === "\t" || char === "\r" || char === "\f" || char === "\v"
}

function isAsciiDigit(char: string): boolean {
    return char >= "0" && char <= "9"
}

function isAsciiLetter(char: string): boolean {
    const normalized = char.toLowerCase()
    return normalized >= "a" && normalized <= "z"
}
