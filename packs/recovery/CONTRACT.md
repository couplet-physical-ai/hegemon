# recovery pack: what it relies on

Copied from the design (plans/dodo-brain/HEGEMON_RECOVERY_DESIGN.md, sections 1-2). arch-bench is the authority:
`learning/arch/poc/reccand.py` (candidate rules) and `learning/arch/poc/receval.py` (the fleet CLI).

## Candidate (4 files)

- `system.md`: prompt template; only the placeholders `{table_cm:.1f}` `{lx:.0f}` `{ly:.0f}` `{rx:.0f}` `{ry:.0f}`
  `{task}` `{ball_mm:.0f}` `{tip_cm:.1f}` `{max_moves}` `{max_sim_s:.0f}`, no other braces, <= 16000 chars.
- `tools.json`: `{"<tool>": {"description": "...", "args": {"<arg>": "<description>"}}}` for exactly the 10 tools;
  argument names must exist; descriptions <= 2000 chars. Names, types, enums, required and defaults are frozen in code.
- `notes.json`: exactly `no_arm walls pregrasp no_ball other`, text <= 2000 chars each (appended to the first message
  for the family of the routine's own failure reason).
- `config.json`: exactly these keys, in bounds: max_moves 10..40 (int), max_sim_s 300..900, max_calls 20..70 (int),
  refusal_note_after 2..6 (int), refusal_radius_cm 1..8, giveup_refusals 0..2 (int), sensor_done_refusals 1..4 (int),
  jev_p_done 0.5..0.8, handback_disagree "second_look" | "veto".
- Seed: `python3 -m learning.arch.poc.reccand export DIR` (= v4 a8a60db byte for byte). `reccand check DIR` validates.
  `pack.ts` mirrors `check` (CONFIG_BOUNDS, TOOL_ARGS, PLACEHOLDERS); when reccand changes, change both.

## receval

```
python3 -m learning.arch.poc.receval run --cells CELLS.json --arm agent|base --candidate DIR --tag TAG --out OUT
        --boxes BOXES.txt --harness HARNESS.json
```

- CELLS.json: `[[condition, seed, family], ...]` (2 columns = family `passed`). BOXES.txt: `alias lanes port0` per
  line, `#` comments, re-read while running. HARNESS.json: the frozen harness shas (`exam/harness.json`).
- Resumable: rerunning the same command re-attaches. Exit 0 = the arm is complete.
- Output `OUT/TAG/scores.json`, written last and atomically (its presence = the arm is complete):

```
{"tag": "...", "arm": "agent", "candidate_sha": "...", "harness": {...}, "fake": false,
 "cells": [{"condition": "...", "seed": 0, "family": "walls", "valid": true, "invalid_reason": null,
   "success": true, "triggered": true,
   "recoveries": [{"status": "fixed|give_up|budget|error", "moves": 13, "calls": 15, "sim_s": 188.6,
                   "handback_by": "agent + Jev", "reason": "<=300 chars", "failure": "<the routine's reason>"}],
   "false_fixed": false, "harm": {"dish_mm": 0.4, "boat_mm": 0.1, "ball_off_bench": false, "over_bar": false},
   "agent_loss": false, "calls": 15, "tokens": 412345, "wall_s": 955.2, "box": "...",
   "moves_files": ["boxes/<alias>/.../recovery/01/moves.json"]}],
 "totals": {...}}
```

`moves_files` are relative to `OUT/TAG`, one per recovery, in order. A moves.json is `{"summary": {...}, "moves":
[{"n", "tool", "args", "ok", "text", ...}]}` (robot side). The pack never opens a transcript.jsonl.

## How the pack uses it

- `evaluate`: one `run` per arm, `--arm agent`, `--candidate` = the core's candidate dir, `--out <runDir>/receval`,
  `--tag` = the core's tag, `--boxes` = `$REC_BOXES` or `<runDir>/boxes.txt`, cwd = `$REC_ARCH_REPO`, log appended to
  `<runDir>/receval/<tag>.log`, no timeout. `REC_FAKE=1`: `python3 packs/recovery/fake/receval.py run` (same args).
  An existing scores.json is read without calling receval again.
- Scores (`score.ts`, frozen): scenario = `<split>/<family>`, rep = 1-based index of the cell within its family in the
  split's cells file (same cell, same (scenario, rep) in every arm), runId `<tag>:<condition>/s<seed>`. dev and
  held-out score 1 if `success`; guard scores 0 if `agent_loss`, else 1. `valid` = the cell's `valid`.
- `gate`: more `false_fixed` cells than the incumbent arm fails (selection and final).
- Held-out cells: exam.json `heldout_cells` (the vault, outside the pack), read only when split = heldout.
