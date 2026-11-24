# recovery pack

Improves the live recovery agent of the two-arm lab robot (arch-bench `learning/arch/poc`): the model that takes
over when the scripted routine and its supervisor fail a step. Hegemon edits the agent's 4-file candidate and keeps a
change only if it clearly fixes more failed cells without new false "fixed" hand-backs or guard losses.

| domain | kind | skill | edits |
|---|---|---|---|
| `agent` | student | `domains/agent/SKILL.md` (lineage A: general) | `system.md`, `tools.json`, `notes.json`, `config.json` |
| `agent-miss` | student | `domains/agent/SKILL-miss.md` (lineage B: families v4 still misses) | the same 4 files |

Both share the seed in `domains/agent/artifact/` (`python3 -m learning.arch.poc.reccand export`). Rules and the
receval CLI: [CONTRACT.md](CONTRACT.md).

## Exam (`exam/`, all in the digest)

- dev = `dev/<family>` for no_arm 27, walls 26, pregrasp 24, no_ball 8, other 9 (`dev_cells.json`, the 94 cells the
  routine failed); guard = `guard/passed` (`guard_cells.json`, the 60 it passed); one cell = one rep.
- held-out = `heldout/<family>`, cells in the vault file named by `exam.json` `heldout_cells`
  (`~/exowatt/_work/arch-bench/runs/rec-hegemon/vault/heldout_cells.json`), read only by `final`.
- `harness.json`: the arch-bench shas receval pins on the boxes (the agent in charge fills `poc` and `fix_ref` before
  gen 0; that changes the digest, so do it before a lineage starts).
- Rule: paired bootstrap, 90 % one-sided, 4000 resamples, seed 7, guard tolerance 0, plateau 3, plus the false-fixed gate.

## Smoke run (offline, free)

```bash
REC_FAKE=1 node core/cli.ts domains --pack packs/recovery
REC_FAKE=1 node core/cli.ts run --pack packs/recovery --domain agent --out /tmp/rh-smoke --generations 2 --candidates 3 --drafter scripted
npx vitest run packs/recovery
```

`fake/receval.py` is the same CLI with no boxes: a fixed outcome per cell, FAKE_BETTER / FAKE_WORSE in system.md move
the fix rate. `REC_SKILL_DIR=<dir>` points the domains at other SKILL files.

## Real run

```bash
export REC_ARCH_REPO=~/exowatt/_work/arch-bench/repo     # default; receval runs there
echo "arch-bench-hg7 6 8790" > .runs/rec-a/boxes.txt     # or REC_BOXES=<file>; re-read while running
python3 -m learning.arch.poc.receval prepare --boxes .runs/rec-a/boxes.txt --harness packs/recovery/exam/harness.json
node core/cli.ts run --pack packs/recovery --domain agent --out .runs/rec-a --generations 3 --candidates 3 --max-usd <cap>
```

Every arm runs for hours on the sim boxes (no timeout; rerunning the command resumes, receval re-attaches). Logs:
`<run>/receval/<tag>.log`; arms: `<run>/receval/<tag>/scores.json`. Never spend boxes without an explicit go.

## Final

Seal the vault first, write `<run>/ADOPTION-RULE.md` (with the held-out cells file's sha256) before `final` starts:

```bash
node core/cli.ts final --pack packs/recovery --domain agent --out .runs/rec-a
```
