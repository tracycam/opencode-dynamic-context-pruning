# DCP Snowball Fix — Issues & Gotchas

## [2026-05-15] Session Start

### Uncommitted Changes
- `lib/compress/summary-limits.ts` has uncommitted modifications (hard cap removal). This should be folded into C2 or C3 commit.

### Bare vs Placeholder Form
- BARE form (existing): `b7` — used in metadata tags, boundary lookup. Helper: `formatBlockRef(7)`. DO NOT CHANGE.
- PLACEHOLDER form (new): `(b7)` — used inside block.summary for DAG refs. New helpers: `formatBlockPlaceholder(7)`.
- These MUST remain distinct. `validateSummaryPlaceholders` parses the placeholder form; boundary lookup uses bare form.

### Forward-Ref Invariant
- `refBlockIds[i] < currentBlockId` for ALL i prevents cycles by construction.
- T4's DAG validation throws on self-ref and forward-ref.
- The `expanding` set in renderer is purely defensive.

### schemaVersion
- FILE-level `schemaVersion` in persistence.ts stays at 1 — do NOT bump.
- PER-BLOCK `schemaVersion: 2` is what marks new-format blocks.
- Legacy blocks (no schemaVersion or schemaVersion: 1) render summary as-is.
