/**
 * Runtime probe for task 6 evidence:
 *   - Dead PID detected via ESRCH -> immediate takeover (NO 30s wait).
 *   - Alive PID + stale (>30s old timestamp) -> console.warn + takeover.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const tmp = await mkdtemp(join(tmpdir(), "dcp-lock-stale-"))
process.env.XDG_DATA_HOME = tmp

const { acquireSessionLock, releaseSessionLock } = await import("../../lib/state/lock.ts")

const storageDir = join(tmp, "opencode", "storage", "plugin", "dcp")
await mkdir(storageDir, { recursive: true })

const start = Date.now()
const log = (...p: unknown[]) =>
    console.log(`[+${(Date.now() - start).toString().padStart(5, " ")}ms]`, ...p)

// ---- Case 1: dead PID -> immediate takeover ----
log("--- Case 1: dead PID (ESRCH) immediate takeover ---")
const deadSession = "ses_dead_pid"
const deadLockPath = join(storageDir, `${deadSession}.json.lock`)

// PID 999999 is virtually guaranteed to not exist (Linux default max is 32768; some 4M).
// Pick a very high number; verify it's dead.
const deadPid = 9_999_999
try {
    process.kill(deadPid, 0)
    console.log("UNEXPECTED: PID", deadPid, "is alive; pick another for the test")
    process.exit(2)
} catch (err: any) {
    if (err?.code !== "ESRCH") {
        console.log("UNEXPECTED kill(", deadPid, ", 0) error:", err?.code)
        process.exit(2)
    }
}

// Plant a "stuck" lock for that dead pid, with a FRESH timestamp.
// If takeover logic relied on age (>30s), this would force a wait. ESRCH must beat age.
await writeFile(
    deadLockPath,
    JSON.stringify({ pid: deadPid, timestamp: Date.now() }),
    "utf-8",
)
log("planted lock pid=", deadPid, "timestamp=now (fresh)")

const t1 = Date.now()
const h1 = await acquireSessionLock(deadSession)
const dur1 = Date.now() - t1
log(`acquired in ${dur1} ms (expected <500ms because ESRCH bypasses 30s wait)`)
console.log(
    dur1 < 1000
        ? "PASS: dead PID acquired immediately (no 30s wait)"
        : "FAIL: dead PID acquire took too long; ESRCH path broken",
)
await releaseSessionLock(h1)

// ---- Case 2: alive PID + stale timestamp -> warn + takeover ----
log("--- Case 2: alive PID + stale (>30s) takeover ---")
const staleSession = "ses_stale_lock"
const staleLockPath = join(storageDir, `${staleSession}.json.lock`)

// Use our own PID (definitely alive).
const oldTimestamp = Date.now() - 60_000 // 60 seconds in the past
await writeFile(
    staleLockPath,
    JSON.stringify({ pid: process.pid, timestamp: oldTimestamp }),
    "utf-8",
)
log("planted lock pid=", process.pid, "(alive, self) timestamp= -60s")

const warns: string[] = []
const originalWarn = console.warn
console.warn = (...args: unknown[]) => {
    warns.push(args.map((a) => String(a)).join(" "))
}

const t2 = Date.now()
const h2 = await acquireSessionLock(staleSession)
const dur2 = Date.now() - t2

console.warn = originalWarn

log(`acquired in ${dur2} ms`)
log("captured warnings:", warns)
console.log(
    dur2 < 1000
        ? "PASS: stale acquire returned quickly via stale-takeover path"
        : "FAIL: stale takeover took too long",
)
console.log(
    warns.some((w) => w.includes("Stale lock detected") && w.includes(staleSession))
        ? "PASS: console.warn was emitted for stale lock"
        : "FAIL: no stale-lock warning emitted",
)
await releaseSessionLock(h2)

await rm(tmp, { recursive: true, force: true })
