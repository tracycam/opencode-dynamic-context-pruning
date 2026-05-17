#!/usr/bin/env node
/**
 * scripts/dryrun-migrate.mjs
 * ---------------------------------------------------------------------------
 * Dry-run T10 on-load auto-migrate against a sandboxed copy of production
 * session state. Honors XDG_DATA_HOME for fixture isolation: the script
 * refuses to touch the real ~/.local/share location.
 *
 * Per-session metrics (TSV columns, tab-separated):
 *   1. session_id
 *   2. pre_bytes              (file size before loadSessionState)
 *   3. post_bytes             (file size after loadSessionState)
 *   4. pre_blocks/post_blocks (count of blocksById entries before/after)
 *   5. throw_or_ok            ("throw" if loadSessionState threw, else "ok")
 *   6. render_diff_or_ok      ("diff" if any active block's stored summary
 *                              or rendered text changed, else "ok")
 *
 * Aggregate summary line appended at the end of the TSV with totals,
 * shrink-or-equal count, p50/p95/p99 of post/pre size ratio, and bytes saved.
 *
 * Worst-case companion report is written to a sibling file with the longest
 * single-session migration latency.
 *
 * Usage:
 *   # Sample 100 random production sessions into the sandbox
 *   mkdir -p /tmp/dcp-dryrun/opencode/storage/plugin/dcp
 *   ls ~/.local/share/opencode/storage/plugin/dcp/ses_*.json |
 *     shuf | head -100 |
 *     xargs -I{} cp {} /tmp/dcp-dryrun/opencode/storage/plugin/dcp/
 *
 *   # Run the dry-run
 *   XDG_DATA_HOME=/tmp/dcp-dryrun node scripts/dryrun-migrate.mjs
 *
 * Optional environment variables:
 *   DRY_RUN_TSV_OUTPUT        Override TSV output path
 *                             (default: .sisyphus/evidence/task-30-dryrun-100.tsv)
 *   DRY_RUN_WORST_CASE_OUTPUT Override worst-case report path
 *                             (default: .sisyphus/evidence/task-30-worst-case.txt)
 *
 * Exit codes:
 *   0  All acceptance gates pass (0 throws, 0 render diffs, >=95% shrink-or-equal)
 *   1  One or more gates failed
 *   2  Fatal precondition error (missing dir / wrong env)
 */

import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    statSync,
    writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { register } from "tsx/esm/api"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(SCRIPT_DIR, "..")

// ---------------------------------------------------------------------------
// Environment guards
// ---------------------------------------------------------------------------

const xdgRaw = process.env.XDG_DATA_HOME
if (!xdgRaw || xdgRaw.trim() === "") {
    console.error(
        "ERROR: XDG_DATA_HOME must be set (e.g. /tmp/dcp-dryrun) before running this script.",
    )
    console.error(
        "Refusing to default to ~/.local/share so we never mutate production session files.",
    )
    process.exit(2)
}

const xdg = resolve(xdgRaw)
const realProd = resolve(join(homedir(), ".local", "share"))
if (xdg === realProd) {
    console.error(
        `ERROR: XDG_DATA_HOME (${xdg}) resolves to the production location (${realProd}). Use a sandbox directory like /tmp/dcp-dryrun.`,
    )
    process.exit(2)
}

// The kill-switch must NOT be set: we want the actual on-load migration to run.
if (process.env.OPENCODE_DCP_GC !== undefined) {
    console.error(
        `Note: clearing OPENCODE_DCP_GC=${process.env.OPENCODE_DCP_GC} so migration runs unconditionally.`,
    )
    delete process.env.OPENCODE_DCP_GC
}

const STORAGE_DIR = join(xdg, "opencode", "storage", "plugin", "dcp")
if (!existsSync(STORAGE_DIR)) {
    console.error(`ERROR: storage directory not found: ${STORAGE_DIR}`)
    console.error("Hint: copy production session fixtures with:")
    console.error(`  mkdir -p ${STORAGE_DIR}`)
    console.error(
        `  ls ~/.local/share/opencode/storage/plugin/dcp/ses_*.json | shuf | head -100 | xargs -I{} cp {} ${STORAGE_DIR}/`,
    )
    process.exit(2)
}

const DEFAULT_TSV_PATH = join(
    PROJECT_ROOT,
    ".sisyphus",
    "evidence",
    "task-30-dryrun-100.tsv",
)
const DEFAULT_WORST_PATH = join(
    PROJECT_ROOT,
    ".sisyphus",
    "evidence",
    "task-30-worst-case.txt",
)
const TSV_PATH = process.env.DRY_RUN_TSV_OUTPUT
    ? resolve(process.env.DRY_RUN_TSV_OUTPUT)
    : DEFAULT_TSV_PATH
const WORST_PATH = process.env.DRY_RUN_WORST_CASE_OUTPUT
    ? resolve(process.env.DRY_RUN_WORST_CASE_OUTPUT)
    : DEFAULT_WORST_PATH

mkdirSync(dirname(TSV_PATH), { recursive: true })
mkdirSync(dirname(WORST_PATH), { recursive: true })

// ---------------------------------------------------------------------------
// Register tsx hooks BEFORE importing TS source modules so persistence.ts,
// utils.ts, and renderer.ts can be loaded directly without a build step.
// All three plus logger.ts share one module graph, ensuring STORAGE_DIR
// inside persistence.ts and lock.ts reads our isolated XDG_DATA_HOME.
// ---------------------------------------------------------------------------

register()

const persistenceMod = await import(
    resolve(PROJECT_ROOT, "lib/state/persistence.ts")
)
const utilsMod = await import(resolve(PROJECT_ROOT, "lib/state/utils.ts"))
const rendererMod = await import(
    resolve(PROJECT_ROOT, "lib/compress/renderer.ts")
)
const loggerMod = await import(resolve(PROJECT_ROOT, "lib/logger.ts"))

const { loadSessionState } = persistenceMod
const { loadPruneMessagesState } = utilsMod
const { renderBlockForContext } = rendererMod
const { Logger } = loggerMod

// ---------------------------------------------------------------------------
// Discover session files. Only canonical "ses_<id>.json" files are considered
// (no .bak, .migrate.bak.<ISO>, .lock, or .tmp.* siblings produced by atomic
// writes). The order is sorted by filename for reproducibility within a fixed
// fixture set; randomization happens upstream via `shuf` when seeding the dir.
// ---------------------------------------------------------------------------

const sessionFiles = readdirSync(STORAGE_DIR)
    .filter((f) => /^ses_[^.]+\.json$/.test(f))
    .sort()

if (sessionFiles.length === 0) {
    console.error(`ERROR: no session files in ${STORAGE_DIR}`)
    process.exit(2)
}

console.error(
    `[dryrun-migrate] scanning ${sessionFiles.length} session(s) in ${STORAGE_DIR}`,
)

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function safeRender(blockId, blocksByIdMap) {
    try {
        return renderBlockForContext(blockId, blocksByIdMap).text
    } catch (err) {
        return `__render_error__:${err?.message ?? String(err)}`
    }
}

function safeStatSize(filePath) {
    try {
        return statSync(filePath).size
    } catch {
        return 0
    }
}

function percentile(sortedAsc, p) {
    if (sortedAsc.length === 0) return Number.NaN
    if (p <= 0) return sortedAsc[0]
    if (p >= 100) return sortedAsc[sortedAsc.length - 1]
    const rank = (p / 100) * (sortedAsc.length - 1)
    const lo = Math.floor(rank)
    const hi = Math.ceil(rank)
    if (lo === hi) return sortedAsc[lo]
    const frac = rank - lo
    return sortedAsc[lo] * (1 - frac) + sortedAsc[hi] * frac
}

function fmtRatio(n) {
    return Number.isFinite(n) ? n.toFixed(4) : "n/a"
}

// ---------------------------------------------------------------------------
// Process each session
// ---------------------------------------------------------------------------

const logger = new Logger(false)
const rows = []
const stats = {
    total: 0,
    throws: 0,
    renderDiffs: 0,
    shrinkOrEqual: 0,
    shrink: 0,
    sameBytes: 0,
    grow: 0,
    preBytesTotal: 0,
    postBytesTotal: 0,
    ratios: [],
    v0Migrated: 0,
    v1NoOp: 0,
    slowest: {
        sessionId: null,
        latencyMs: 0,
        preBytes: 0,
        postBytes: 0,
        preBlocks: 0,
        postBlocks: 0,
        preSnapshotVersion: null,
        postSnapshotVersion: null,
        throwStatus: "ok",
        renderDiff: "ok",
    },
}

for (const fname of sessionFiles) {
    const sessionId = fname.replace(/\.json$/, "")
    const filePath = join(STORAGE_DIR, fname)

    let preBytes = 0
    let postBytes = 0
    let preBlocks = 0
    let postBlocks = 0
    let latencyMs = 0
    let throwStatus = "ok"
    let renderDiff = "ok"
    let preSnapshotVersion = null
    let postSnapshotVersion = null

    try {
        preBytes = safeStatSize(filePath)

        // Snapshot pre-state. We parse the JSON directly (instead of going
        // through loadSessionState) because we need the active-block summary
        // strings + rendered text BEFORE the auto-migrate rewrites the file.
        const preRaw = readFileSync(filePath, "utf8")
        const prePersisted = JSON.parse(preRaw)
        preSnapshotVersion = prePersisted?.prune?.snapshot?.version ?? null

        const preMessagesRecord = prePersisted?.prune?.messages
        const preBlocksObj =
            preMessagesRecord && typeof preMessagesRecord === "object"
                ? preMessagesRecord.blocksById
                : null
        preBlocks =
            preBlocksObj && typeof preBlocksObj === "object"
                ? Object.keys(preBlocksObj).length
                : 0

        const preState = loadPruneMessagesState(preMessagesRecord)
        const preActiveIds = [...preState.activeBlockIds].sort((a, b) => a - b)
        const preActiveSummaries = preActiveIds.map((id) => ({
            id,
            summary: preState.blocksById.get(id)?.summary ?? null,
        }))
        const preActiveRenders = preActiveIds.map((id) => ({
            id,
            text: safeRender(id, preState.blocksById),
        }))

        // Trigger T10 on-load auto-migrate. This is the production code path:
        // dedup nudge anchors, then (if snapshot.version < 1) compact via gc.ts
        // and rewrite the file atomically with snapshot.version = 1.
        const t0 = process.hrtime.bigint()
        const post = await loadSessionState(sessionId, logger)
        const t1 = process.hrtime.bigint()
        latencyMs = Number(t1 - t0) / 1e6

        if (!post) {
            throw new Error("loadSessionState returned null (invalid session file)")
        }
        postSnapshotVersion = post?.prune?.snapshot?.version ?? null

        postBytes = safeStatSize(filePath)

        const postMessagesRecord = post?.prune?.messages
        const postBlocksObj =
            postMessagesRecord && typeof postMessagesRecord === "object"
                ? postMessagesRecord.blocksById
                : null
        postBlocks =
            postBlocksObj && typeof postBlocksObj === "object"
                ? Object.keys(postBlocksObj).length
                : 0

        // Verify active-block content survived the migration verbatim.
        // We rebuild the in-memory state from the returned persisted form so
        // we exercise the exact load path the production code uses next time
        // a session is opened. For each pre-state active block id we compare:
        //   (a) the raw stored summary (JSON.stringify equality), and
        //   (b) the rendered text (renderBlockForContext output).
        // (b) is the stricter check for v2 DAG blocks: it expands placeholder
        // (bN) refs against blocksById and catches any compaction bug that
        // would drop a transitively-reachable child.
        const postState = loadPruneMessagesState(postMessagesRecord)
        let differs = false
        let firstDiffDetail = null
        for (const { id, summary } of preActiveSummaries) {
            const postSummary = postState.blocksById.get(id)?.summary ?? null
            if (JSON.stringify(postSummary) !== JSON.stringify(summary)) {
                differs = true
                firstDiffDetail = `summary-mismatch block=${id}`
                break
            }
        }
        if (!differs) {
            for (const { id, text } of preActiveRenders) {
                const postText = safeRender(id, postState.blocksById)
                if (postText !== text) {
                    differs = true
                    firstDiffDetail = `render-mismatch block=${id}`
                    break
                }
            }
        }
        renderDiff = differs ? "diff" : "ok"
        if (differs) {
            console.error(`[render-diff] ${sessionId}: ${firstDiffDetail}`)
        }

        if (preSnapshotVersion !== 1) {
            stats.v0Migrated++
        } else {
            stats.v1NoOp++
        }
    } catch (err) {
        throwStatus = "throw"
        renderDiff = "n/a"
        console.error(
            `[throw] ${sessionId}: ${err?.stack ?? err?.message ?? String(err)}`,
        )
        // Best effort: even if migration threw, record postBytes if the file
        // still exists, so the TSV row reflects on-disk reality.
        postBytes = safeStatSize(filePath)
    }

    stats.total++
    stats.preBytesTotal += preBytes
    stats.postBytesTotal += postBytes
    if (throwStatus === "throw") stats.throws++
    if (renderDiff === "diff") stats.renderDiffs++
    if (postBytes <= preBytes) stats.shrinkOrEqual++
    if (postBytes < preBytes) stats.shrink++
    if (postBytes === preBytes) stats.sameBytes++
    if (postBytes > preBytes) stats.grow++
    stats.ratios.push(preBytes > 0 ? postBytes / preBytes : 1)

    if (latencyMs > stats.slowest.latencyMs) {
        stats.slowest = {
            sessionId,
            latencyMs,
            preBytes,
            postBytes,
            preBlocks,
            postBlocks,
            preSnapshotVersion,
            postSnapshotVersion,
            throwStatus,
            renderDiff,
        }
    }

    rows.push(
        [
            sessionId,
            String(preBytes),
            String(postBytes),
            `${preBlocks}/${postBlocks}`,
            throwStatus,
            renderDiff,
        ].join("\t"),
    )
}

// ---------------------------------------------------------------------------
// Aggregate metrics
// ---------------------------------------------------------------------------

const sortedRatios = [...stats.ratios].sort((a, b) => a - b)
const p50 = percentile(sortedRatios, 50)
const p95 = percentile(sortedRatios, 95)
const p99 = percentile(sortedRatios, 99)
const bytesSaved = stats.preBytesTotal - stats.postBytesTotal
const avgRatio =
    stats.ratios.length > 0
        ? stats.ratios.reduce((a, b) => a + b, 0) / stats.ratios.length
        : Number.NaN

const summaryLine =
    `# summary` +
    ` total=${stats.total}` +
    ` throws=${stats.throws}` +
    ` render_diffs=${stats.renderDiffs}` +
    ` shrink_or_equal=${stats.shrinkOrEqual}` +
    ` shrink=${stats.shrink}` +
    ` same_bytes=${stats.sameBytes}` +
    ` grow=${stats.grow}` +
    ` v0_migrated=${stats.v0Migrated}` +
    ` v1_noop=${stats.v1NoOp}` +
    ` pre_bytes_total=${stats.preBytesTotal}` +
    ` post_bytes_total=${stats.postBytesTotal}` +
    ` bytes_saved=${bytesSaved}` +
    ` avg_ratio=${fmtRatio(avgRatio)}` +
    ` p50_ratio=${fmtRatio(p50)}` +
    ` p95_ratio=${fmtRatio(p95)}` +
    ` p99_ratio=${fmtRatio(p99)}`

const HEADER = [
    "session_id",
    "pre_bytes",
    "post_bytes",
    "pre_blocks/post_blocks",
    "throw_or_ok",
    "render_diff_or_ok",
].join("\t")

const tsvContent = [HEADER, ...rows, summaryLine].join("\n") + "\n"
writeFileSync(TSV_PATH, tsvContent)
console.error(`[dryrun-migrate] wrote ${TSV_PATH} (${rows.length} rows)`)

// ---------------------------------------------------------------------------
// Worst-case companion report
// ---------------------------------------------------------------------------

const LATENCY_GATE_MS = 1500
const worstReport = [
    "# Task 30 — dry-run worst-case session (longest single-session migration latency)",
    "",
    `xdg_data_home=${xdg}`,
    `storage_dir=${STORAGE_DIR}`,
    `sample_size=${stats.total}`,
    "",
    `session_id=${stats.slowest.sessionId ?? "<none>"}`,
    `latency_ms=${stats.slowest.latencyMs.toFixed(3)}`,
    `pre_bytes=${stats.slowest.preBytes}`,
    `post_bytes=${stats.slowest.postBytes}`,
    `pre_blocks=${stats.slowest.preBlocks}`,
    `post_blocks=${stats.slowest.postBlocks}`,
    `pre_snapshot_version=${stats.slowest.preSnapshotVersion ?? "<none>"}`,
    `post_snapshot_version=${stats.slowest.postSnapshotVersion ?? "<none>"}`,
    `throw_or_ok=${stats.slowest.throwStatus}`,
    `render_diff_or_ok=${stats.slowest.renderDiff}`,
    "",
    `# acceptance: latency <= ${LATENCY_GATE_MS} ms`,
    `gate_latency_ok=${stats.slowest.latencyMs <= LATENCY_GATE_MS ? "true" : "false"}`,
    "",
].join("\n")
writeFileSync(WORST_PATH, worstReport)
console.error(`[dryrun-migrate] wrote ${WORST_PATH}`)

// ---------------------------------------------------------------------------
// Stdout report (parseable by acceptance harnesses)
// ---------------------------------------------------------------------------

console.log(summaryLine)
console.log(`# acceptance throws==0: ${stats.throws === 0 ? "PASS" : "FAIL"}`)
console.log(
    `# acceptance render_diffs==0: ${stats.renderDiffs === 0 ? "PASS" : "FAIL"}`,
)
console.log(
    `# acceptance shrink_or_equal>=95: ${stats.shrinkOrEqual >= 95 ? "PASS" : "FAIL"} (${stats.shrinkOrEqual}/${stats.total})`,
)
console.log(
    `# slowest=${stats.slowest.sessionId} latency_ms=${stats.slowest.latencyMs.toFixed(3)} gate_latency_ok=${stats.slowest.latencyMs <= LATENCY_GATE_MS ? "true" : "false"}`,
)
console.log(`# tsv=${TSV_PATH}`)
console.log(`# worst=${WORST_PATH}`)

const allGatesPass =
    stats.throws === 0 &&
    stats.renderDiffs === 0 &&
    stats.shrinkOrEqual >= Math.ceil(stats.total * 0.95)
process.exit(allGatesPass ? 0 : 1)
