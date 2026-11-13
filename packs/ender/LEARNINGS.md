# Lineage 21 learnings (feads emu-6ab under emu-eyq)

Carried in from lineage 20 (`../lineage-20/LEARNINGS.md`).

## Setup (2026-11-05 16:00Z)

- Seed = L20 champion g1-0e91b20ae5339ea4 (#504). Freeze #505 (69c8611). Gen 0 = L20's final-pass champion runs on
  every L21 dev/guard scenario (symlinked into gate-out; spend.py skips symlinks): dev panel safety 9.42, fault
  7.29, time 8.67, cmd 9.00, comm 7.58 (objective 8.576); fault by scenario comms-dropout 5.7, hive-misaim 5.3,
  alarm-storm-hold 3.0.
- Drafting focus (objective addendum): surgical ~30-line edits, one weak category per slot, weakest first; note
  format only in the communication slot.

## Gen 1 (16:03-18:59Z): PROMOTED g1-151bd7463bd56ed6 "fault-sweep-alarms-and-stale-readings"

- A (fault sweep): objective +0.312 (CI90 +0.208..+0.410): fault 7.29 -> 8.67, time 8.67 -> 9.04, comm 7.62
  (+0.04), silent turns 6.5; lane dev 0.9819 vs 0.9829 (within 0.01). Guard gate 0.9862 = incumbent; guard panel
  roughly flat (fault 8.44, time 8.39, comm 7.36).
- B (plain-word note examples): comm -0.50 again. C (event-anchored plant time): +0.042, not significant.
- The surgical one-category focus produced the largest single-generation gain so far, on the category the dev set
  newly contains.

## Gen 2 (19:27-20:59Z): champion retained (streak 1)

- Re-eval of the gen-1 champion: safety 9.50, fault 8.38, time 8.79, cmd 9.00, comm 7.62 (objective 8.799).
- All three candidates lowered fault and communication (name every new alarm on the sweep -0.146; one note line
  every turn written first: comm 6.25, 13 silent turns; plant-time deadline for classification -0.188).

## emu-zun nudge probe (20:59-21:30Z, measurement only, $~55, probe-out/, probe-nudge-result.json)

- Same champion prompts, dev x 3, build = main + the nudge prototype (operator_note_missing on the first result
  after a silent turn). Panel min, champion -> +nudge: outcome 10.00 -> 9.58, safety 9.50 -> 8.96, fault 8.38 ->
  7.96, time 8.79 -> 8.46, cmd 9.00 -> 8.75, comm 7.62 -> 7.12 (CI90 -0.92..-0.08). Silent turns 6.0 -> 9.3 per run;
  silent turns explained on the next decision 57% -> 37%. Lanes 0.9819 -> 0.9631 (two sluggish runs ~0.77).
- **The nudge is net negative**: an injected notice in a tool result adds deliberation (and silence) and distracts
  at timing-critical moments. Recommendation withdrawn; remaining non-prompt levers are §11 (effort level, a
  note field on command tools).
