# Architectural Decisions — dcp-state-snapshot-gc

## [2026-05-17] Session ses_1cf221ddeffeqLQaqQrX7Qke6w — Setup

### D1: Squash vs DAG for block-rollup
**Decision**: Squash (refBlockIds=[]) for block-rollup mode
**Rationale**: Populating refBlockIds=consumedBlockIds would keep consumed children forever, reproducing unbounded-growth. Squash + raw-message-restore on decompress is the only design that satisfies the 1.5× snowball bound at T20.
**Source**: Oracle + ultrabrain consensus + Momus round 3 OKAY

### D2: byMessageId rebuild semantics
**Decision**: Rebuild from kept blocks; preserve tokenCount when entry survives; drop entry ONLY when allBlockIds AND activeBlockIds both empty AND tokenCount=0 AND summarySavingsTokens=0
**Source**: Oracle finding; Contract β

### D3: Migration strategy
**Decision**: Inline-blocking on-load + explicit /dcp vacuum + serialize-time GC (3 paths, same helper)
**Kill-switch**: OPENCODE_DCP_GC=0 disables all three
**Fail-soft**: throw in compact → keep legacy state, log warning, no crash
**Source**: Metis directives

### D4: Budget enforcement
**Decision**: Log+continue in production; throw under OPENCODE_DCP_BUDGET_STRICT=1 (tests only)
**Budgets**: 128KiB stored block, 1MiB state, 512 max blocks, 0.80 rollup ratio, 2KiB body leak
**Source**: Oracle budget defaults

### D5: Snowball-fix F1-F4 absorption
**Decision**: YES — absorbed into this plan's Final Wave. Snowball-fix F1-F4 annotated as SUPERSEDED.
**Source**: Metis strong recommendation; Momus OKAY after fix

### D6: prune.snapshot.version marker
**Decision**: New field `prune.snapshot.version: 1`; NOT overloading top-level schemaVersion (stays at 1)
**Forward-compat**: snowball-fix readers can load state.json written by this plan
**Source**: Oracle + Metis directives
