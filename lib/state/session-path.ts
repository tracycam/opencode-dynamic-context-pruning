import { homedir } from "node:os"
import { join } from "node:path"

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/

export const STORAGE_DIR = join(
    process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
    "opencode",
    "storage",
    "plugin",
    "dcp",
)

export function validateSessionId(sessionId: string): string {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
        throw new Error("Invalid DCP session ID")
    }

    return sessionId
}

export function getSessionFilePath(sessionId: string): string {
    return join(STORAGE_DIR, `${validateSessionId(sessionId)}.json`)
}

export function getSessionLockPath(sessionId: string): string {
    return join(STORAGE_DIR, `${validateSessionId(sessionId)}.json.lock`)
}
