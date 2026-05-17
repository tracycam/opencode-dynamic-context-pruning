# Target Session Baseline — T0b
Date: 2026-05-17
Session: ses_1d3a77f50ffeaS1NcyP2XlA9lB

## File Info
- Path: ~/.local/share/opencode/storage/plugin/dcp/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json
- Bytes: 869676 (du -b output: `869676	/home/rate/.local/share/opencode/storage/plugin/dcp/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json`)
- Copy: `.sisyphus/evidence/baseline/ses_1d3a77f50ffeaS1NcyP2XlA9lB.json` (byte-for-byte verified with `cmp`)

## Diagnostic Results
| Query | Expected | Actual |
|---|---|---|
| total_blocks | 66 | 66 |
| active_blocks | 1 | 1 |
| blocks_with_nonempty_refBlockIds | 0 | 0 |
| deactivatedByUser_count | 0 | 0 |
| rollup_chain_blocks | 9 | 9 |
| indexed_raw_messages | ~549 | 270 |

## Top-10 Largest Blocks
```json
[
  { "id": "19", "size": 37828 },
  { "id": "66", "size": 33105 },
  { "id": "62", "size": 32718 },
  { "id": "64", "size": 32128 },
  { "id": "47", "size": 29960 },
  { "id": "60", "size": 29286 },
  { "id": "52", "size": 26797 },
  { "id": "57", "size": 25757 },
  { "id": "44", "size": 23636 },
  { "id": "1",  "size": 22132 }
]
```

## Fleet Sample (5 random sessions)
| Session | blocks_with_nonempty_refBlockIds |
|---|---|
| ses_message_compress_partial_1778930438994 | 0 |
| ses_range_individual_decompress_1778870579943 | 0 |
| ses_message_compress_duration_1778918687235 | 0 |
| ses_1e0770a97ffeP5rPRFcP4L4rlw | 0 |
| ses_message_compress_limit_fail_1778873518561 | 0 |

## jq Commands Used
1. `jq '.prune.messages.blocksById | length'` → total_blocks = **66**
2. `jq '[.prune.messages.blocksById | to_entries[] | select(.value.active==true)] | length'` → active_blocks = **1**
3. `jq '[.prune.messages.blocksById | to_entries[] | select(.value.refBlockIds and (.value.refBlockIds|length>0))] | length'` → blocks_with_nonempty_refBlockIds = **0**
4. `jq '[.prune.messages.blocksById | to_entries[] | select(.value.deactivatedByUser==true)] | length'` → deactivatedByUser_count = **0**
5. `jq '.prune.messages.blocksById | to_entries | sort_by(.value | tostring | length) | reverse | .[0:10] | map({id: .key, size: (.value | tostring | length)})'` → top-10 largest blocks (see above)
6. `jq '.prune.messages.byMessageId | length'` → indexed_raw_messages = **270**
7. `jq '[.prune.messages.blocksById | to_entries[] | select(.value.compressedTokens==0 and .value.consumedBlockIds and (.value.consumedBlockIds|length>0))] | length'` → rollup_chain_blocks = **9**
8. `du -b <file>` → total_bytes = **869676**
