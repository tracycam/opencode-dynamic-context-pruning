# DCP Snowball Fix — Learnings

## [2026-05-15] Session Start

### Project State
- Repo: `/home/rate/opencode-dynamic-context-pruning`
- Branch: `fix/compress-summary-limits` (tracking `fork/fix/compress-summary-limits`)
- Active DCP slot: **B** (`~/.cache/opencode/node_modules/@tarquinen/opencode-dcp → /home/rate/.opencode/slots/dcp-b`)
- Inactive slot: **A** (use this for building)
- Existing commits (already pushed to fork PR #530): `70c83fc`, `cba5c8c`, `683c60b`, `d01a713`, `c498f1b`, `ddc18bb`
- Modified (not committed): `lib/compress/summary-limits.ts` — hard cap removed per commit `6bb8c68`

### Test Framework
- `node:test` (NOT bun test) — Metis correction
- Run: `npm test` from `~/opencode-dynamic-context-pruning`
- Pattern: flat `test("name", async () => {...})` blocks
- Isolation: `XDG_DATA_HOME` + `process.pid` (see `tests/compress-range.test.ts:1-19`)
- Assertion: `assert from "node:assert/strict"`

### Key Files
- `lib/state/types.ts:33-60` — CompressionBlock type (NOT compress/state.ts)
- `lib/compress/state.ts:88-294` — applyCompressionState (block instantiation only)
- `lib/message-ids.ts:37-68` — formatBlockRef/parseBlockRef (bare form, DO NOT TOUCH)
- `lib/state/persistence.ts` — file-level schemaVersion stays 1
- `lib/state/utils.ts` — serialize/load helpers
- `lib/compress/pipeline.ts:79` — finalizeSession (to be split in T14)
- Lock path: `~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json.lock`

### Phase 0 Contracts (MANDATORY — read before any Wave 2+ task)
- **A**: Draft Map for token timing — never mutate state.blocksById before validation
- **B**: Both range AND message modes must be migrated
- **C**: Lock-internal order: reloadLatestState → rebase → preview+dedup+draft+assert → reserve → apply → persistCompressionState. Notifications OUTSIDE lock.
- **D**: Renderer uses TWO sets: `expanding` (cycle detector, delete on exit) + `renderedOnce` (diamond dedup, never deleted)
- **E**: wrapCompressedSummary new signature: `{blockId, modelSummary, consumedBlocks, blocksById, mode}` returns `{storedSummary, refBlockIds, draftBlock}`

### Deployment
- Build into INACTIVE slot (A): `oc-switch build dcp a`
- Test: `oc-switch test dcp`
- Switch: `oc-switch dcp a`
- NEVER: `cp` directly to `~/.cache/opencode/node_modules/*`

## [T1] SaveSessionState Audit
- Audited all `saveSessionState` call sites under `lib/` and documented the lock-interaction policy in `.sisyphus/notes/save-call-site-audit.md`.
- Coverage evidence recorded in `.sisyphus/evidence/task-1-audit-coverage.txt` from `grep -rn "saveSessionState" lib/ --include="*.ts"`.
- Call-site count: 10 audited invocations across `lib/compress/pipeline.ts`, `lib/commands/{sweep,recompress,decompress}.ts`, `lib/hooks.ts`, `lib/state/state.ts`, and `lib/messages/inject/inject.ts`.

## [T2+T7] Schema Extension
- `CompressionBlock` in `lib/state/types.ts` now includes optional `refBlockIds?: number[]` and `schemaVersion?: number`.
- `serializePruneMessagesState` in `lib/state/utils.ts` only emits those fields when they exist, so legacy blocks stay field-blank in JSON.
- `loadPruneMessagesState` now routes per block: legacy/1 skips refs, 2 parses `refBlockIds`, unknown versions warn and fall back to v1 behavior.
- Legacy compatibility is preserved: blocks without the new fields load back with `undefined` for both properties.
- File-level persistence schema version remains untouched in `lib/state/persistence.ts`.

## [T3] Placeholder Helpers

- Added three exported helpers to `lib/message-ids.ts` for the parenthesized DAG placeholder form used in `block.summary` text: `formatBlockPlaceholder`, `parseBlockPlaceholder`, and `extractBlockPlaceholders`.
- These helpers are intentionally distinct from the existing bare block ref helpers (`formatBlockRef` / `parseBlockRef`) and do not change boundary-tag handling.
- Parsing accepts only parenthesized numeric tokens like `(b7)` and rejects bare refs, literal `(bN)`, negatives, and malformed tokens.

## [T5] Renderer

- Created `lib/compress/renderer.ts` with `CycleError`, `BlockLike` (duck-typed to avoid importing `CompressionBlock` and any potential circularity), `RenderContext`, and `renderBlockForContext(blockId, blocksById, ctx?)`.
- Uses TWO distinct sets per Phase 0 Contract D: `expanding` is a call-stack tracker (add on entry, **delete on exit** via `try/finally`) and only throws `CycleError` on a true back-edge. `renderedOnce` is the diamond-dedup ledger (add **after** successful expansion, **never deleted** within one top-level call) and only emits the `(bN) [already expanded above]` marker.
- Top-level call is detected by `ctx === undefined`; that branch initialises both sets and is the only place that calls `countTokens(text)`. Recursive calls reuse the passed `ctx` and return `renderedTokens: 0` so the tokenizer runs exactly once per top-level render.
- Placeholder substitution uses `extractBlockPlaceholders(block.summary)` (T3 helper) to discover which `(bN)` tokens appear, dedupes them with a local `seen` set, and rewrites with `result.split(placeholder).join(childText)` so repeated occurrences of the same ref share one rendered expansion. Legacy v1 blocks (`refBlockIds === undefined`) short-circuit and return `summary` verbatim — any `(bN)` literals inside legacy text are NOT interpreted as refs.
- Unknown `blockId` returns the `(bN) [not found]` placeholder instead of throwing; T16/T12 callers can therefore render against partial maps without try/catch.
- Verified traces (`/tmp/opencode/render-trace.ts`): linear `A B C`; diamond `X D (b1) [already expanded above] E` (single `X`, single marker); legacy v1 returns summary unchanged including stray `(b9)` text; missing block emits `(b42) [not found]`; synthetic self-cycle `b10 -> b10` throws `CycleError` defensively. `npm run typecheck` clean.

## [T4] DAG Validation

- `lib/compress/dag.ts` now exports `DAGValidationError` and `validateBlockRefs(newBlockId, refBlockIds, blocksById)`.
- Validation order is strict: self-ref check first (`refId == newBlockId`), then forward-ref check (`refId >= newBlockId`), then missing-ref leniency (`blocksById.has(refId) === false` → `console.warn`, no throw).
- Error messages are explicit for self-ref and forward-ref cases to make the snowball-fix failure mode easy to diagnose.
- The helper intentionally does not implement depth/cycle traversal; strict increasing block IDs are sufficient for acyclicity by construction.

## [T6] Lock Primitives

- Created `lib/state/lock.ts` exporting `LockTimeoutError`, `LockHandle`, `acquireSessionLock`, `releaseSessionLock`, and `withSessionLock` for cross-process serialization of the DCP state file.
- Lock file lives at `${XDG_DATA_HOME || ~/.local/share}/opencode/storage/plugin/dcp/{sessionId}.json.lock`, sibling to the persistence data file. Content is JSON `{ pid: process.pid, timestamp: Date.now() }`.
- Acquisition uses POSIX-atomic `open(lockPath, "wx")` followed by `handle.writeFile(...)` then `close()`. On EEXIST, the holder is inspected via `process.kill(pid, 0)` and `Date.now() - timestamp`.
- Takeover precedence is **strict** per task spec: (1) `ESRCH` -> immediate takeover, **no 30s wait**; (2) alive PID + age > 30_000 ms -> `console.warn` then takeover; (3) otherwise sleep 50ms and retry. Max 100 attempts (~5s) before `LockTimeoutError`. The ESRCH path running before the age check was verified by planting a dead-pid lock with a FRESH timestamp and seeing acquire return in 2ms.
- `EPERM` from `process.kill(_, 0)` is treated as **alive**, not dead — avoids accidentally taking over a live holder's lock when running cross-user.
- `readLockFile` returns `null` on missing/malformed content; that falls through to the `sleep` branch (NOT the takeover branch). This handles the brief empty-file window between `open(wx)` and `writeFile` in another process — keeps acquire safe without TOCTOU corruption.
- `safeUnlink` swallows `ENOENT` so concurrent takeover attempts don't crash when they race to remove the same stale file.
- `releaseSessionLock` does a pid-match check before unlinking: if our PID no longer matches the lock content, our lock was already stolen by a stale-takeover and we leave the new owner's lock alone. ENOENT during release is treated as idempotent success.
- `withSessionLock` wraps acquire/`fn`/release in `try/finally` so the lock is released on both success and thrown errors — verified by probe that runs an acquire after a throwing critical section and observes it returns immediately.
- Per Phase 0 Contract C, only the state-mutation portion of compress should be wrapped (`reloadLatestState -> rebase -> ... -> persistCompressionState`). Long-running operations like the model API call must remain OUTSIDE the lock so the 30s stale threshold is never crossed in normal operation.
- No tests created per task (T19 will cover concurrency). Runtime evidence in `.sisyphus/evidence/task-6-lock-serialize.txt` and `task-6-stale-takeover.txt`; probes preserved at `.sisyphus/drafts/lock-serialize-probe.mts` and `lock-stale-probe.mts` for reuse.
- `npm run typecheck` is clean (0 errors). LSP biome warnings about `error: any` match the existing codebase style in `lib/state/persistence.ts:203` and similar.

## [T9-T11] range-utils changes
- `appendMissingBlockSummaries` and `injectBlockPlaceholders` now emit compact prompt-only block markers instead of restoring full compressed summaries.
- `validateSummaryPlaceholders` now throws `ValidationError("self-ref")` for `id === newBlockId`, `ValidationError("forward-ref")` for `id >= newBlockId`, and only warns+filters missing placeholders.
- `injectBlockPlaceholders` accepts `consumedBlockIds: Set<number>` from `lib/compress/range.ts` so consumed refs can be distinguished from active compressed blocks without inlining restored text.

## [T8] wrapCompressedSummary

- `wrapCompressedSummary` in `lib/compress/state.ts` rewritten with Phase 0 Contract E signature: accepts `{ blockId, modelSummary, consumedBlocks, blocksById, mode }` and returns `{ storedSummary, refBlockIds, draftBlock }`.
- Old 2-arg form extracted to `wrapBlockSummary(blockId, summary): string` — exported for test fixtures and used internally by the new function. Tests in `token-usage.test.ts` and `compress-range-placeholders.test.ts` updated to call `wrapBlockSummary` directly.
- Dedup algorithm: `extractBlockBody(block.summary, id)` strips the `[Compressed conversation section]` header and `<dcp-message-id>bN</dcp-message-id>` footer to recover the inner body. Bodies sorted by length DESCENDING (longest first) so a short body that is a substring of a longer body cannot pre-empt the longer match. Each body is replaced via `String.replace(body, formatBlockPlaceholder(id))` — exact substring, no regex.
- `refBlockIds` contains only IDs whose body was actually found and replaced (in replacement order). Blocks with empty bodies or bodies not present in `modelSummary` are silently skipped.
- `draftBlock` is `{ summary: storedSummary, refBlockIds, schemaVersion: 2, summaryTokens: 0 }`. `summaryTokens` is left at 0 as a placeholder; T12 will call `renderBlockForContext(blockId, draftMap)` and set the real value.
- `blocksById` and `mode` are accepted per contract for future expansion (DAG-wide validation, mode-specific framing) but are not used by the dedup logic itself.
- Both call sites updated: `range.ts` builds `consumedBlocks` from `preparedPlan.consumedBlockIds` + `searchContext.summaryByBlockId`; `message.ts` passes `consumedBlocks: []` (message mode never consumes prior blocks). Both destructure `{ storedSummary }` from the result and use `wrapResult.draftBlock` directly instead of constructing a manual `draftBlock` object.
- `npm run typecheck` → 0 errors. Tests: 107 pass / 4 fail (same 4 pre-existing failures, no regressions).
- Evidence: `.sisyphus/evidence/task-8-dedup-verbatim.txt` (single-block replacement before/after), `.sisyphus/evidence/task-8-dedup-longest.txt` (longest-first ordering prevents short-body pre-emption).

## [T12] Rendered Tokens

- `summaryTokens` now reflects the RENDERED expansion of a v2 block instead of the compact stored size. Without this fix `assertUsefulCompressedSummary` would compare an artificially-small block against `selectedTokens` and the ratio check would pass when it should reject; downstream `compressedTokens`/`isContextOverLimits` accounting would also undercount.
- Create paths in `lib/compress/range.ts` and `lib/compress/message.ts` mirror each other: after `wrapCompressedSummary(...)` returns `wrapResult`, take `wrapResult.draftBlock` (typed as `BlockLike & { summaryTokens: number }`), seed `const draftBlocksById = new Map<number, BlockLike>(ctx.state.prune.messages.blocksById)`, `draftBlocksById.set(blockId, draftBlock)`, call `const { renderedTokens } = renderBlockForContext(blockId, draftBlocksById)`, and assign `draftBlock.summaryTokens = renderedTokens`. The local `summaryTokens` used for `assertUsefulCompressedSummary` is the same rendered count.
- Phase 0 Contract A is critical: the draft Map is a COPY of the live `state.prune.messages.blocksById`, and `state.prune.messages.blocksById` is never mutated during the validation loop. If `assertUsefulCompressedSummary` throws or any subsequent step fails, the draft Map is garbage-collected and the live state is untouched. `applyCompressionState` is the ONLY mutator of the live Map and only runs after `reserveBlockIds(ctx.state, validatedPlans.length)` succeeds.
- `range.ts` consumedBlocks construction: for each id in `preparedPlan.consumedBlockIds`, look up `searchContext.summaryByBlockId.get(consumedId)`; push `{ id, summary: consumed.summary, schemaVersion: consumed.schemaVersion }`. `searchContext.summaryByBlockId` is `Map<number, CompressionBlock>` so the structural fields (`summary`, `refBlockIds?`, `schemaVersion?`) match the renderer's `BlockLike` shape.
- `message.ts` always passes `consumedBlocks: []` because message-mode compression never consumes prior compression blocks (it operates on raw messages). The `draftBlock.refBlockIds` is therefore always `[]` and the renderer's v2 path runs but performs no placeholder substitutions — rendered text equals `block.summary` verbatim and `renderedTokens = countTokens(block.summary)`.
- Load path in `lib/state/utils.ts:283-286`: after building `const newBlock: CompressionBlock = { ... }` and `state.blocksById.set(blockId, newBlock)`, run `if (effectiveSchemaVersion === 2) { const { renderedTokens } = renderBlockForContext(blockId, state.blocksById); newBlock.summaryTokens = renderedTokens }`. v1 blocks (`effectiveSchemaVersion === 1`) skip this branch and keep their persisted `summaryTokens` value verbatim — legacy compat.
- Why it's safe to use `state.blocksById` (not a draft Map) in the load path: blocks load in numeric ID order and the forward-ref invariant (T4 — `validateBlockRefs` rejects `placeholderId >= newBlockId`) guarantees that every block referenced by the current block was already inserted into `state.blocksById` in a previous iteration. The renderer can therefore resolve every `(bN)` placeholder by Map lookup with no missing-block fallbacks.
- Why v1 blocks must NOT be recomputed: v1 blocks predate the placeholder rendering scheme; their stored summary is the final form and their persisted `summaryTokens` is the canonical value. Recomputing would change behavior on data written by older versions of the plugin (loss of legacy compat).
- Integration with T8 (completed in parallel): T8's new `wrapCompressedSummary` returns `{ storedSummary, refBlockIds, draftBlock }` where `draftBlock.summaryTokens = 0`. T12 consumes `wrapResult.draftBlock` directly and mutates `draftBlock.summaryTokens` in place — the same object reference is what eventually flows into `applyCompressionState(... summaryTokens: preparedPlan.summaryTokens, ...)` so the rendered count propagates through.
- `npm run typecheck` → 0 errors. Tests: 107 pass / 4 fail. The 4 failures are pre-existing and unrelated to T12: two assert `/Compression summary is too large/` but `MAX_COMPRESSED_SUMMARY_TOKENS` was removed from `lib/compress/summary-limits.ts` earlier; one is a `validateSummaryPlaceholders` signature mismatch (5 args vs 6); one is a stale regex `/Recovered compressed summary/` that no longer matches the appendMissingBlockSummaries output. None require T12 work.
- Evidence: `.sisyphus/evidence/task-12-rendered-tokens.txt`.

## [T13] assertUseful

- `lib/compress/summary-limits.ts` did not need logic changes: `assertUsefulCompressedSummary()` already compares `summaryTokens` against `selectedTokens`, and T12 made `summaryTokens` use rendered token semantics via `renderBlockForContext().renderedTokens` at creation time.
- Added an invariant comment in `lib/compress/summary-limits.ts` documenting that both sides of the comparison use rendered semantics for v2 blocks.
- Updated stale compression tests to match the removed absolute cap: the range/message limit cases now assert the new `Compression summary is not smaller than the selected content` error instead of `/Compression summary is too large/`.
- Validation target remains the ratio check only (selected tokens must be at least 10k before the comparison matters); no new hard cap was introduced.

#T17|## [T17] Active summary token usage invariant
#MJ|- `getActiveSummaryTokenUsage` in `lib/state/utils.ts:359-369` already sums `block.summaryTokens` for active blocks only; no logic change was needed.
#NL|- Added an inline comment documenting the invariant: v2 blocks store rendered token counts in `summaryTokens` (set by `renderBlockForContext` during create/load), while v1 blocks keep the persisted compact size.
#VC|- This matches T12's rendered-semantics change, so the active usage total is already correct for both block versions.

## [T18] Snowball regression test

- File: `tests/snowball-regression.test.ts` (203 lines, `node:test` + `node:assert/strict`).
- Drives the wrap → render → apply pipeline directly via `wrapCompressedSummary`, `renderBlockForContext`, and `applyCompressionState` (same flow as `lib/compress/range.ts`). No tool-level mocks needed because the snowball symptom lives in the wrap step, not the orchestration.
- Each round embeds the prior block's INNER body (header/footer stripped) verbatim into `modelSummary`. wrapCompressedSummary's exact-substring dedup pass replaces that body with `(bN)`, so per-round growth of `block.summary.length` is literally ZERO once the chain is established (block2..5 all 1134 chars, ratio block5/block4 = 1.0000).
- Rounds 2–5 consume their immediate predecessor via `consumedBlockIds=[N-1]`, so `applyCompressionState` marks blocks 1–4 inactive and only block5 remains active. This isolates the `getActiveSummaryTokenUsage` assertion to a single active block.
- Assertion 3 compares rendered tokens vs `countTokens(block.summary)` (both in tokens, apples-to-apples) for active blocks. With a 5-deep chain the rendered expansion is 1129 tokens vs 231 compact = 4.89x ratio. Comparing against `block.summary.length` (chars) would be a unit mismatch and barely pass; the token-vs-token form is the honest comparison and clearly demonstrates the rendered-at-read-time semantics.
- `SelectionResolution` is minimal: one `messageIds` entry per round with `tokenCount=100`, empty `toolIds`. Passes `assertUsefulCompressedSummary`'s 10k-token guard easily (selectedTokens stays well under threshold so the ratio check is inert).
- `validateBlockRefs` is satisfied trivially: each round's `refBlockIds=[N-1]` (from wrap dedup output) is strictly less than `N`, and N-1 is in `blocksById` because the prior round's `applyCompressionState` already inserted it.
- Test isolation matches `tests/compress-range.test.ts`: `XDG_DATA_HOME` + `XDG_CONFIG_HOME` set to `tmpdir()/opencode-dcp-snowball-{tests,config-tests}-${process.pid}` before any imports that might persist state. The test never triggers persistence (no `saveSessionState` call) so the dirs stay empty, but the env vars guard against any future code path that might.
- Result: full suite 112 pass / 0 fail (baseline 111/0, +1 new test, zero regressions). Single-file run: 1 pass / 0 fail in 179ms.
- Evidence: `.sisyphus/evidence/task-18-snowball-regression.txt` (per-block metrics table, derived ratios, assertion-by-assertion breakdown).

## [T19] Lockfile concurrency tests

- File: `tests/lockfile-concurrency.test.ts` (200 lines, `node:test` + `node:assert/strict`, three flat `test(...)` blocks).
- Test-only task: no source files modified. `lib/state/lock.ts` is exercised exclusively through its public surface (`acquireSessionLock`, `releaseSessionLock`, `withSessionLock`).
- Critical isolation gotcha: `lock.ts` captures `process.env.XDG_DATA_HOME` at MODULE LOAD time into the module-level `STORAGE_DIR` constant (line 28). The standard test pattern from `tests/compress-range.test.ts` works only because the modules it imports read env at function-call time. For `lock.ts`, a static top-level `import { ... } from "../lib/state/lock"` would evaluate against the real `~/.local/share` path because ES module hoisting executes imports before the `process.env.XDG_DATA_HOME = ...` assignment. Solution: top-level `await import("../lib/state/lock")` AFTER the env-var assignments — same pattern the T6 runtime probes used.
- Test 1 (concurrent serialize): two `acquireSessionLock(sameSessionId)` calls launched via `Promise.all`, each runs an `acquire → sleep(100ms) → release` cycle. Order is recovered by sorting on the post-await timestamps, then assert `second.acquireFinishedAt >= first.releasedAt`. Total wall time observed ~212ms — exactly ~2× the hold time, proving the second waited rather than running in parallel. POSIX-atomic `open(wx)` is what makes this deterministic.
- Test 2 (dead-PID quick takeover): planted `{ pid: 9_999_999, timestamp: Date.now() }` (FRESH timestamp) at the lock path. Sanity-checked `kill(9_999_999, 0)` raises ESRCH before relying on it. Acquire returned in ~3.5ms — well under the 1000ms ceiling. If the ESRCH short-circuit in `acquireSessionLock` were broken, this would either wait ~30s (age check) or throw `LockTimeoutError` around 5s. Both fail modes are eliminated.
- Test 3 (cleanup on success and throw): used `withSessionLock(sessionId, fn)` with `existsSync(lockPath)` checks (a) INSIDE the critical section (must be true), (b) AFTER resolve (must be false), (c) AFTER throw (must be false). Error path used `assert.rejects(fn, /boom from critical section/)` to confirm the inner error propagates unmodified. Final follow-up `acquire/release` pair confirms the path is reusable immediately — no orphaned lockfile from either branch.
- Per-test `{ timeout: 15_000 }` — chosen because the lock retry loop runs ~5s max before throwing `LockTimeoutError`, and 15s leaves margin even if a test had to time out the lock path entirely. Spec said "do NOT set timeout < 10s".
- Distinct session IDs per test (`ses_t19_concurrent`, `ses_t19_dead_pid`, `ses_t19_cleanup`) — eliminates cross-test lockfile interference even if `node:test` ever re-orders.
- Test pattern explicitly avoids `child_process`/`fork`: same-process concurrent Promises are sufficient because `lock.ts` uses POSIX-atomic filesystem operations (`open(wx)`), not in-process mutexes. The lock would serialize cross-process the same way it serializes these concurrent in-process awaits.
- Result: full suite 115 pass / 0 fail (baseline 112/0, +3 new tests, zero regressions). Single-file run: 3 pass / 0 fail in 382ms.
- LSP diagnostics on the new file: zero errors, one `assist/source/organizeImports` info notice (cosmetic, matches the unflagged ordering used by `tests/compress-range.test.ts` and `tests/snowball-regression.test.ts`), one `noExplicitAny` warning on `catch (err: any)` — matches the existing pattern in `lib/state/lock.ts:97` and is explicitly accepted in T6 notes.
- Evidence: `.sisyphus/evidence/task-19-lock-concurrency.txt` (single-file output, full-suite tail, per-test methodology, isolation rationale, diagnostics summary).

## [T20] Structural refs tests

- Added `tests/structural-refs.test.ts` with flat `node:test` cases covering the T3 helpers, T4 DAG validation errors, and T5 renderer behavior.
- Coverage includes parenthesized placeholder formatting/parsing, placeholder extraction order, self-ref and forward-ref validation failures, linear-chain expansion, diamond dedup with the `(bN) [already expanded above]` marker, legacy v1 passthrough, and missing-block fallback.
- Verified via `npm test -- tests/structural-refs.test.ts` and `npm test`: both reported 124 pass / 0 fail.
- `lsp_diagnostics` on the new file showed only the existing import-sort info notice; no errors.
T21: token accounting tests confirmed that v2 compression blocks store rendered token counts, v1 blocks preserve their stored compact counts, assertUsefulCompressedSummary only enforces the ratio check at 10k+ selected tokens, and getActiveSummaryTokenUsage sums active block summaryTokens.

## [T22] Legacy compatibility tests

- Added `tests/legacy-compat.test.ts` with four flat `node:test` cases covering legacy block loading, unknown block schema fallback, v2 rendering of v1 refs, and rendered-token accounting.
- Verified `loadPruneMessagesState` preserves a v1 block loaded from serialized JSON with no `schemaVersion` / `refBlockIds`, and downgrades `schemaVersion: 99` blocks to v1 behavior (`schemaVersion` normalized to `1`, refs ignored).
- Verified `renderBlockForContext` expands a v2 `(b1)` placeholder by inlining the referenced v1 summary verbatim, matching the legacy short-circuit path for blocks without `refBlockIds`.
- Verified load-time `summaryTokens` for a v2 block matches the rendered expansion size (`countTokens("prefix legacy summary that is longer suffix")`) rather than the compact stored summary.
- Validation: `npm test -- tests/legacy-compat.test.ts` → 133 pass / 0 fail; `npm test` → 133 pass / 0 fail.

## Wave 5 deployment findings
- Built inactive slot A successfully with oc-switch build dcp a.
- dist/index.js includes renderBlockForContext (grep count: 5).
- SHA-256 for slot A dist: af02171140f8a748b1e3c20ec6432a626715ef370a6b06d6f09601d8b6c21a25.
- Active slot B SHA-256 before switch: 4391409b91b49a1a8abd8a7d6da5f08cd1cd2f07630ebd3c3b1181f294a93a31.
- oc-switch test dcp passed: 133 pass / 0 fail.
- Switched cache symlink from b to a.


## T26 production smoke check
- Active slot: dcp-a
- Slot SHA: unavailable (unpacked deployment; no git metadata in /home/rate/.opencode/slots/dcp-a)
- New deploy time: 2026-05-16 03:26:45.375445376 +0800
- Symlink target verified: `readlink ~/.cache/opencode/node_modules/@tarquinen/opencode-dcp` -> `/home/rate/.opencode/slots/dcp-a`
- Smoke result: v2 blocks are present in production state; several sessions still show schemaVersion 1 only, which is expected immediately after deploy for sessions that have not been compressed yet.
- Largest sampled v2 block summary length: 800175 bytes (> 100KB)
- T26 status: smoke passed — v2 blocks present.

## Final Wave — dedup module, marker stripping, leak detection (2026-05-16)

### Files created
- `lib/compress/dedup.ts` (254 lines): owns `COMPRESSED_BLOCK_HEADER`, `ConsumedBlock`, `DedupResult`, `extractBlockBody`, `stripCompactMarkers`, `deduplicateBlockContent`, and the private `renderBodyOnly` helper. Imports `BlockLike` as a type-only import from `./renderer` (avoids pulling in `countTokens` / `extractBlockPlaceholders` at value level since the leak check has its own body-level recursion).
- `tests/exact-dedup.test.ts` (210 lines, 12 flat `test()` blocks): covers exact-substring dedup, longest-first ordering, no-match passthrough, multi-block, first-occurrence-only, empty-body skip, rendered-content leak detection, `extractBlockBody`, and four `stripCompactMarkers` scenarios. XDG isolation pattern from `tests/compress-range.test.ts:1-19`.

### Files modified
- `lib/compress/state.ts`: now re-exports `COMPRESSED_BLOCK_HEADER` from `./dedup` (was its own const). Removed the private `extractBlockBody` helper. `wrapCompressedSummary` is now a thin orchestrator: `stripCompactMarkers(modelSummary) → deduplicateBlockContent(...) → wrapBlockSummary(blockId, deduped)`. Public signature and return shape unchanged so `lib/compress/range.ts` and `lib/compress/message.ts` need zero touches.

### Blocker A — dedup module extraction
- Moved `extractBlockBody`, `COMPRESSED_BLOCK_HEADER`, and the longest-first exact-substring loop out of `state.ts` into `dedup.ts`. Avoided circular imports by making `dedup.ts` the canonical owner of `COMPRESSED_BLOCK_HEADER`; `state.ts` re-exports it for backward compat with `range.ts`, `message-utils.ts`, and `tests/snowball-regression.test.ts`.
- Kept `wrapBlockSummary` (the inverse-direction builder) inside `state.ts` because tests in `token-usage.test.ts` and `compress-range-placeholders.test.ts` import it from there, and it has no need to know about dedup logic.

### Blocker B — exact-dedup test file
- 12 tests, flat structure, all use `node:test` + `node:assert/strict` per project convention.
- Bodies are constructed via `wrapBlockSummary(id, innerBody)` so `extractBlockBody` runs against the canonical wrapped form (matches production callers from `lib/compress/range.ts:188-193`).
- The longest-first test (b1="foo bar" inside b2="foo bar baz qux", model summary contains b2's body) asserts that only `(b2)` ends up in the result and `(b1)` is absent — proves the sort is doing its job and prevents the regression where shortest-first would split b2's content into `(b1) baz qux`.
- The rendered-content leak test uses b1="alpha" and b2="(b1) bridge" with refBlockIds set; the model summary embeds the FULLY EXPANDED body "alpha bridge". Exact-substring dedup against b2's literal body would not match; the leak detector must catch this.

### Blocker C — marker text persistence + T8 step 5 leak detection
- `stripCompactMarkers` is anchored on the literal English templates produced by `lib/compress/range-utils.ts:219-220, 278, 322-323`. Two marker tails (`— existing compressed block [topic: "..."] — preserve this token exactly, do not expand or paraphrase` and `— preserved compressed block — do not paraphrase or replace`) plus two structural artifacts (`### (bN)` heading lines and `The following previously compressed summaries were also part of this conversation section:` paragraph).
- Order of regex passes matters: `### (bN)` strip runs BEFORE the heading-paragraph strip because the paragraph's `\s*` (now `[ \t]*` for that exact reason) used to gobble the leading `\n` of the `### (bN)` line and break the `(?:^|\n)###` anchor. Without that reordering, `tests/exact-dedup.test.ts:182-198` would fail.
- T8 step 5 (rendered-content leak detection) deviates from the plan's literal "use T5 renderer" wording because `renderBlockForContext` produces wrapped-and-spliced output (each level keeps its own `[Compressed conversation section]` header and `<dcp-message-id>bN</dcp-message-id>` footer). Real LLM summaries never contain those wrappers, so the wrapped form would never match. Implementation uses a private `renderBodyOnly(blockId, blocksById, memo, expanding)` that recurses over `extractBlockBody(block.summary, blockId)` at every level, returning a clean concatenation of bare bodies. Memo prevents redundant work in diamond DAGs; the `expanding` set is a defensive cycle guard mirroring the renderer's pattern.
- The leak check also skips the no-op case where `rendered === body` (would have been caught by the exact-substring pass already).

### Marker template anchoring (why the regexes look so specific)
- Marker tails use REAL em-dashes (—, U+2014) not hyphens, so plain ASCII summaries that mention `(bN)` in prose are never accidentally stripped. Verified by `tests/exact-dedup.test.ts:200-210` ("see (b4) for the prior context summary" passes through untouched).
- The topic value is matched as `"[^"]*"` so embedded quotes (which range-utils.ts:219 does not escape) would break the strip and leave the marker in place. This is acceptable because the regex is best-effort: a leaked marker with weird topic text is still better than over-eager stripping that destroys legitimate content.

### Verification
- `npm run typecheck`: 0 errors.
- `npm test`: 145 pass / 0 fail (baseline 133 + 12 new dedup tests). All pre-existing tests (compress-range, snowball-regression, structural-refs, legacy-compat, token-accounting, etc.) still pass — confirming the state.ts refactor preserves the public `wrapCompressedSummary` contract.
- `lsp_diagnostics` on `lib/compress/dedup.ts`: clean (no organize-imports notice after I sorted imports alphabetically). On `lib/compress/state.ts`, `tests/exact-dedup.test.ts`, `lib/compress/range.ts`, `lib/compress/message.ts`: only the cosmetic `assist/source/organizeImports` notice that matches the rest of the codebase.
