# Target Session Post-Vacuum Baseline — T31

Session: `ses_1d3a77f50ffeaS1NcyP2XlA9lB`
Vacuum run: isolated scratch at `XDG_DATA_HOME=/tmp/dcp-t31` (production untouched)

| Metric | T0b (pre-GC) | T31 (post-vacuum) |
|---|---|---|
| total_bytes | 869,676 | 83,679 |
| total_blocks | 66 | 1 |
| active_blocks | 1 | 1 |
| deactivatedByUser_count | 0 | 0 |
| indexed_raw_messages | 270 | 270 |
| b66 storedSummary SHA-256 | `38e0b9de817f645c4bec37c0d4a3e58baecccb040f5718dc069a72c7385a0bed` | `38e0b9de817f645c4bec37c0d4a3e58baecccb040f5718dc069a72c7385a0bed` |
| SHA match | - | **YES** |

## Acceptance Criteria

- [x] Post-vacuum bytes ≤ 100,000 → **83,679** ✓
- [x] Active b66 render SHA-256 matches T0b → **bit-identical** ✓
- [x] `byMessageId` covers only b66's anchor range → **270 entries, all referencing blockId 66** ✓
- [x] `blocksById` length = 1 (only b66 survives) ✓

## Vacuum Report (raw)

```json
{
  "pre": {
    "blocks": 66,
    "bytes": 869676
  },
  "post": {
    "blocks": 1,
    "bytes": 83679
  },
  "blocks_removed": 65,
  "bytes_saved": 785997,
  "snapshot_version": 1
}
```

## Notes

- `byMessageId` retains 270 entries post-vacuum because all 270 message entries reference the surviving active block b66. The GC `shouldDropEntry` logic only drops entries where all `allBlockIds` are dead — since every entry points to b66 (live), none are dropped. This is correct behavior.
- `b66.startId = "b64"`, `b66.endId = "b65"` (references to prior compressed blocks, now GC'd from `blocksById` but preserved as string IDs in b66's metadata).
- `b66.anchorMessageId = "msg_e2c5880c5001vmHfnBhldXLs8A"` — first message in the anchor range.
