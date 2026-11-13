# dodo pack

OpenYAM arms + the R2-D2 mobile robot ("dodo") in Exowatt's materials lab. The pipeline is Isaac Lab sim data,
then a post-trained policy (ACT / Diffusion Policy / GR00T N1.7), then Felipe's referee, all in AWS. Hegemon
edits its configs so trained policies survive real-world variation.

| domain | kind | edits |
|---|---|---|
| `entropy` | student | `learning/arch/config/randomization.json` (sim randomization + video augmentation) |
| `training-recipe` | student | `learning/arch/config/train.json` (policy, lr, epochs, data mix) |
| `benchmark` | instrument, additive | new `learning/arch/bench/chaos/chaos-*.json` scenarios (`propose` / `apply`) |

Score = real success when a real eval exists, else sim success. The exam is `exam.json` (dev / guard / held-out,
3 reps). The CLI contract with the pipeline is [CONTRACT.md](CONTRACT.md), including the flags we need added.

## Smoke run (offline, free)

The default lab dir is `packs/dodo/fake`: a deterministic stdlib-Python stand-in for the three CLIs (usd = 0).

```bash
node core/cli.ts run --pack packs/dodo --domain entropy --out .runs/dodo-smoke --generations 1 --candidates 2 --drafter scripted
npx vitest run packs/dodo
```

With `--drafter bedrock` (Opus 5.5, effort high), one entropy candidate costs about $0.06 in drafter tokens
(measured 2026-11-13); the fake evaluator is free.

## The real pipeline

```bash
DODO_LAB_DIR=~/path/to/physical-ai-lab   # a checkout of branch arch-bench
DODO_PYTHON=/path/to/venv/bin/python     # default python3
```

The pack calls `python -m learning.arch.cli gen-data | train | bench` there (cwd = the lab dir) and edits only the
domain artifacts. It needs one proposed addition from CONTRACT.md, `bench --split dev|guard|heldout`. The
recipe and benchmark domains also need `train --recipe` and `bench --scenarios`. Today the real `randomization.json` has only
`video_aug`, so the entropy domain edits just that block until `sim_dr` lands.

**Cost:** real runs spend AWS GPU on every `gen-data`, `train` and `bench`. Never run against the real pipeline
without an explicit go for that run, and always pass `--max-usd`. Never touch Felipe's code, boxes or Praxis.
