/**
 * Runtime probe for task 6 evidence:
 *   - Demonstrates that two concurrent acquireSessionLock calls on the same session
 *     are serialized: the second cannot return until the first releases.
 *   - Uses an isolated XDG_DATA_HOME so it never touches real DCP state.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const tmp = await mkdtemp(join(tmpdir(), "dcp-lock-probe-"))
process.env.XDG_DATA_HOME = tmp

const { acquireSessionLock, releaseSessionLock, withSessionLock } = await import(
    "../../lib/state/lock.ts"
)

const log = (...parts: unknown[]) => {
    const t = (Date.now() - start).toString().padStart(5, " ")
    console.log(`[+${t}ms]`, ...parts)
}

const start = Date.now()
const sessionId = "ses_probe_serialize"

log("acquire #1 (holder)")
const h1 = await acquireSessionLock(sessionId)
log("acquired #1; lock path =", h1.lockPath.replace(tmp, "$TMP"))

let secondAcquiredAt = 0
const secondAcquire = (async () => {
    log("acquire #2 (waiter) started")
    const h2 = await acquireSessionLock(sessionId)
    secondAcquiredAt = Date.now() - start
    log("acquired #2 after", secondAcquiredAt, "ms")
    await releaseSessionLock(h2)
    log("released #2")
})()

await new Promise((r) => setTimeout(r, 250))
log("releasing #1 now")
await releaseSessionLock(h1)
const releaseTime = Date.now() - start

await secondAcquire

log("--- result ---")
log(`#1 released at ~${releaseTime}ms; #2 returned at ~${secondAcquiredAt}ms`)
console.log(
    secondAcquiredAt >= releaseTime
        ? "PASS: second acquire waited for first to release"
        : "FAIL: second acquire returned before release",
)

// withSessionLock ensures release on error
let releasedAfterError = false
try {
    await withSessionLock(sessionId, async () => {
        log("inside withSessionLock; about to throw")
        throw new Error("intentional failure inside critical section")
    })
} catch (err: any) {
    log("caught error from withSessionLock:", err.message)
    // Should be able to acquire again immediately if release happened in finally
    const probe = await acquireSessionLock(sessionId)
    releasedAfterError = true
    await releaseSessionLock(probe)
}
console.log(
    releasedAfterError
        ? "PASS: withSessionLock released lock in finally on error"
        : "FAIL: lock was not released after error",
)

await rm(tmp, { recursive: true, force: true })
