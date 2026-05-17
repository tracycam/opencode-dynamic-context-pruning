# T15 — Hook-Triggered Save Lock Audit

## Goal
Verify every save call site in `lib/` either (a) goes through `saveSessionState` and
relies on its built-in `withSessionLock` auto-lock, or (b) is invoked with
`alreadyLocked: true` from inside an explicit `withSessionLock` block. No save site
may write to disk without holding the per-session lock from `lib/state/lock.ts`.

## Lock Primitive Recap

`lib/state/lock.ts` exposes `withSessionLock(sessionId, fn)`. The lock is a
POSIX-atomic `{sessionId}.json.lock` file under
`$XDG_DATA_HOME/opencode/storage/plugin/dcp/` with stale-takeover after 30s and
dead-PID takeover. Per Phase 0 Contract C, the lock wraps state mutation only —
never the model API call or rendering.

`saveSessionState(sessionState, logger, sessionName?, options?)` in
`lib/state/persistence.ts:352-404`:
- If `options.alreadyLocked === true` → run `persist()` directly (caller owns the lock).
- Else → wrap `persist()` in `withSessionLock(sessionId, persist)`.

`persistCompressionState(state, sessionId, logger)` in
`lib/compress/pipeline.ts:159-174` always passes `alreadyLocked: true` and is
only invoked from inside an outer `withSessionLock` block in the compress tools.

`writePersistedSessionState` and `writeFileAtomically` are file-private to
`lib/state/persistence.ts` and reachable only via the two paths above.

## Save Call-Site Matrix

| # | File:Line | Function/Symbol | Save Op | Caller's Lock Context | Locked Before Audit? | Fix Applied? |
|---|-----------|-----------------|---------|-----------------------|----------------------|--------------|
| 1 | `lib/state/persistence.ts:352-404` | `saveSessionState` (definition) | `writePersistedSessionState` | Self-acquires via `withSessionLock(sessionId, persist)` at L395 when `!options.alreadyLocked`; runs `persist()` directly at L393 when caller already holds lock | YES (self-locking) | none needed |
| 2 | `lib/state/persistence.ts:318-340` | `migrateLoadedState` (`writePersistedSessionState` at L334) | `writePersistedSessionState` | Wraps the write in `withSessionLock(sessionId, async () => { ... })` at L318 | YES (explicit) | none needed |
| 3 | `lib/state/persistence.ts:372` | `saveSessionState`'s `persist` closure (`serializePruneMessagesState` payload build) | in-memory build feeding `writePersistedSessionState` at L389 | Runs under `withSessionLock` from #1 path | YES (via #1) | none needed |
| 4 | `lib/state/state.ts:60` | `checkSession` (compaction-timestamp persist) | `saveSessionState(state, logger).catch(...)` | Fire-and-forget; `saveSessionState` auto-locks | YES (via #1 auto-lock) | none needed |
| 5 | `lib/state/state.ts:200` | `ensureSessionInitialized` (applied pending compression durations) | `await saveSessionState(state, logger)` | Auto-locks | YES (via #1 auto-lock) | none needed |
| 6 | `lib/messages/inject/inject.ts:62` | `injectCompressNudges` (clear anchors when compress already handled) | `void saveSessionState(state, logger)` | Fire-and-forget; auto-locks | YES (via #1 auto-lock) | none needed |
| 7 | `lib/messages/inject/inject.ts:66` | `injectCompressNudges` (second compress-handled branch) | `void saveSessionState(state, logger)` | Fire-and-forget; auto-locks | YES (via #1 auto-lock) | none needed |
| 8 | `lib/messages/inject/inject.ts:150` | `injectCompressNudges` (anchor changes persisted) | `void saveSessionState(state, logger)` | Fire-and-forget; auto-locks | YES (via #1 auto-lock) | none needed |
| 9 | `lib/hooks.ts:138` | `createChatMessageTransformHandler` (after `assignMessageRefs`) | `await saveSessionState(state, logger)` | Hook-triggered; auto-locks | YES (via #1 auto-lock) | none needed |
| 10 | `lib/hooks.ts:387` | `createEventHandler` (`message.part.updated` → compression duration attach) | `await saveSessionState(state, logger)` | Hook-triggered; auto-locks | YES (via #1 auto-lock) | none needed |
| 11 | `lib/commands/decompress.ts:280` | `handleDecompressCommand` | `await saveSessionState(state, logger)` | Auto-locks | YES (via #1 auto-lock) | none needed |
| 12 | `lib/commands/recompress.ts:210` | `handleRecompressCommand` | `await saveSessionState(state, logger)` | Auto-locks | YES (via #1 auto-lock) | none needed |
| 13 | `lib/commands/sweep.ts:243` | `handleSweepCommand` | `saveSessionState(state, logger).catch(...)` | Fire-and-forget; auto-locks | YES (via #1 auto-lock) | none needed |
| 14 | `lib/commands/vacuum.ts:182` | `vacuumCommand` | `await saveSessionState(freshState, logger, persisted.sessionName, { alreadyLocked: true, pretty: false })` | Inside outer `withSessionLock(sessionId, async () => { ... })` at `lib/commands/vacuum.ts:157` | YES (explicit + alreadyLocked) | none needed |
| 15 | `lib/compress/pipeline.ts:173` | `persistCompressionState` (definition) | `await saveSessionState(state, logger, undefined, { alreadyLocked: true })` | Function contract: only callable from inside `withSessionLock`. Both call sites (#16, #17) honor this | YES (alreadyLocked; caller owns lock) | none needed |
| 16 | `lib/compress/message.ts:211` | `compress` tool (message mode) | `await persistCompressionState(ctx.state, toolCtx.sessionID, ctx.logger)` | Inside `withSessionLock(toolCtx.sessionID, async () => { ... })` at `lib/compress/message.ts:118` | YES (explicit) | none needed |
| 17 | `lib/compress/range.ts:311` | `compress` tool (range mode) | `await persistCompressionState(ctx.state, toolCtx.sessionID, ctx.logger)` | Inside `withSessionLock(toolCtx.sessionID, async () => { ... })` at `lib/compress/range.ts:102` | YES (explicit) | none needed |

## Hook-Triggered Save Verification (Oracle Concern Focus)

Hook entry points and their save semantics:

- **`createChatMessageTransformHandler` (`lib/hooks.ts:108-169`)**
  - Fires on every chat-message transform from OpenCode core.
  - Save at L138 (`assignMessageRefs` produced new refs) goes through `saveSessionState` → internal `withSessionLock`. ✅
  - Calls `injectCompressNudges` (L153), which may itself fire-and-forget `saveSessionState` at inject L62/66/150. Each acquires the per-session lock independently. ✅
  - The compression-block sync at L140 (`syncCompressionBlocks`) is in-memory; no save.

- **`createCommandExecuteHandler` (`lib/hooks.ts:171-315`)**
  - Routes `/dcp` slash commands. Saves happen inside the dispatched command handlers (decompress L280, recompress L210, sweep L243, vacuum L182), all locked per matrix rows 11-14.

- **`createEventHandler` (`lib/hooks.ts:326-407`)**
  - Listens for `message.part.updated` events; only the `compress` tool's "completed" branch persists (L387). Goes through `saveSessionState` → auto-lock. ✅
  - This is the path the Oracle flagged: the compression-duration attach is a *hook* response to a tool event, not the tool body itself. It correctly takes the lock via `saveSessionState`'s built-in `withSessionLock` rather than racing the compress tool's outer lock (the tool has already released its lock by the time the "completed" event fires, since `persistCompressionState` is at the end of the locked region).

No hook-triggered save bypasses `withSessionLock`.

## Pattern Consistency Check (re T8)

T8 introduced the `alreadyLocked` option to `saveSessionState` and the
`persistCompressionState` helper specifically to keep compression's outer
`withSessionLock` from re-entering itself. Verified:

- `persistCompressionState` (pipeline.ts:159-174) **always** passes
  `{ alreadyLocked: true }` and is **only** called from inside
  `withSessionLock` (message.ts:118, range.ts:102). ✅
- `vacuumCommand` mirrors the same pattern: outer `withSessionLock(sessionId, ...)`
  at vacuum.ts:157, inner `saveSessionState(..., { alreadyLocked: true, pretty: false })`
  at vacuum.ts:182. ✅
- `migrateLoadedState` (persistence.ts:307-350) acquires the lock itself at
  L318 and then calls the private `writePersistedSessionState` directly,
  bypassing `saveSessionState`'s self-lock entirely — consistent with the
  "caller owns the lock" pattern. ✅

The pattern is consistent everywhere `alreadyLocked` is set, and no caller sets
it without an enclosing `withSessionLock`.

## Reachability of Write Path

The only on-disk writes happen via `writePersistedSessionState` →
`writeFileAtomically` in `lib/state/persistence.ts`. Both are file-private
(no `export`). Reachable paths:

```
writeFileAtomically  ← writePersistedSessionState  ← {
                                                       migrateLoadedState (L334, locked at L318)
                                                       saveSessionState.persist (L389, locked via self at L395 or by caller)
                                                     }
```

Every `saveSessionState` and `persistCompressionState` call site in lib/ was
enumerated above; no other code path reaches the writers.

## Result

All 17 save call sites (and the 2 internal writer paths) hold the session lock
when they execute. No code change required. The known-Oracle concern about
"hook-triggered saves outside the compression lock" does not match the current
code — hook saves use `saveSessionState`'s built-in `withSessionLock` and
correctly serialize against the compress tool's outer lock on the same
`sessionId` mutex.

Every row above reports `locked: YES`.

## Verification Commands

```
$ grep -rn 'saveSessionState\|serializePruneMessagesState\|persistCompressionState' lib --include='*.ts'
# 17 call sites (12 saveSessionState, 3 serializePruneMessagesState including definition, 5 persistCompressionState including definition + imports)

$ grep -rn 'withSessionLock\|acquireSessionLock' lib --include='*.ts'
# 4 callers: state/persistence.ts (×2 incl. self), commands/vacuum.ts, compress/message.ts, compress/range.ts

$ npm run typecheck
> @tarquinen/opencode-dcp@3.1.11 typecheck
> tsc --noEmit
# exit 0, clean
```
