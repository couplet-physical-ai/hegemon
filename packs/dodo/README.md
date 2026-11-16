# dodo pack

OpenYAM arms + the R2-D2 mobile robot ("dodo") in Exowatt's materials lab. The pipeline is Isaac Lab sim data,
then a post-trained ACT policy, then Felipe's referee, all in AWS (arch-bench, `python -m learning.arch.cli`).
Hegemon edits its configs so trained policies survive real-world variation.

| domain | kind | edits |
|---|---|---|
| `entropy` | student | `sim` + `video_augmentation` of `learning/arch/config/randomization.json` |
| `training-recipe` | student | `learning/arch/config/train.json` (ACT recipe overrides for `train --recipe`) |
| `benchmark` | instrument, propose-only | new `chaos-*.json` proposals for Felipe (his chaos suite is frozen) |
| `jerma` | student, own exam | Jerma's code (`core.py`, `policy.py`, `hook.py` of `learning/arch/brain/`): a code-only policy raced on Felipe's cells |

Score = bench success (`success / n`) per condition. The exam is `exam.json`: dev and guard run on dev seeds (0..999, one 0/1 run per seed), held-out
on Felipe's hold-out seeds, only in `final`.
The CLI mapping, the scorer files frozen into the exam digest and the pipeline's gaps are in
[CONTRACT.md](CONTRACT.md).

## Jerma (domain `jerma`)

Jerma is our code-only robot policy (no LLM at run time; code ids `brain` / ESV). It competes with Felipe's agent stack
Jane (Scripted + Jev, improved by his loop Rooster) on Felipe's own cells. The domain brings its own exam and rules
(`jerma.ts`, core `Domain.overrides`):

- artifact: a directory, a candidate copy of the lab's `learning/arch/brain/`; the drafter edits `core.py`, `policy.py`,
  `hook.py`; everything else in it (race.py, vs.py, scorers, tests) is frozen into the exam digest.
- exam `exam-jerma.json`: P4a x 21 conditions, one run per cell; dev = train seeds 940000-940003 (84), guard =
  940004-940005 (42), held-out = validation 930000-930004 (105, ids marked `@holdout`). Seeds 900000-929999 never run.
- evaluate: `python -m learning.arch.brain.race bench` in the lab dir ([CONTRACT](CONTRACT.md#jerma-racepy)); the seed's
  held-out row is the pre-registered run (`JERMA_SEED_VAL_RUNS`, pulled run dirs), never re-run.
- static screen (lint, the drafter repairs): no ground truth, chaos plan, referee, harness / Jane internals, network,
  LLM client or process spawn, no new 9xxxxx seed numbers. Screen: `pytest learning/arch/brain/tests` passes on the
  candidate tree (`DODO_PYTHON` needs numpy + pytest). Gate: paired cell bootstrap, one-sided 90 % lower bound > 0;
  guard within 0.10; final also needs no suite to drop more than 2 cells.

```bash
# offline: the fake race CLI in packs/dodo/fake/learning/arch/brain/race.py
(cd packs/dodo/fake && python3 -m learning.arch.brain.race bench --tree . --split val --tag prereg --final --out /tmp/prereg.json)
JERMA_SEED_VAL_RUNS=/tmp/prereg.json.run DODO_PYTHON=/tmp/archvenv/bin/python \
  node core/cli.ts run --pack packs/dodo --domain jerma --out .runs/jerma-smoke --generations 1 --candidates 2 --drafter scripted
```

The real round p1 (needs a go): `~/exowatt/_work/arch-bench/hegemon-runs/p1/README.md`.

## Smoke run (offline, free)

The default lab dir is `packs/dodo/fake`: a deterministic stdlib-Python stand-in with the real CLI (cost 0).

```bash
node core/cli.ts run --pack packs/dodo --domain entropy --out .runs/dodo-smoke --generations 1 --candidates 2 --drafter scripted
npx vitest run packs/dodo
```

## Dry run against the real pipeline (free)

Validates the lab's randomization.json and the scripted drafts (and samples them with the real `dr.py`), then
prints every command a lineage would run, through the real CLI's argparse with its GPU / AWS steps stubbed.
It writes nothing to the lab.

```bash
DODO_LAB_DIR=~/src/physical-ai-lab DODO_PYTHON=~/src/physical-ai-lab/.venv/bin/python node packs/dodo/dryrun.ts
```

## The real pipeline

```bash
git clone -b arch-bench git@github.com:Exowatt-ExoDyne/physical-ai-lab.git ~/src/physical-ai-lab   # Hegemon's own checkout
export DODO_LAB_DIR=~/src/physical-ai-lab DODO_PYTHON=~/src/physical-ai-lab/.venv/bin/python
export ARCH_ACT_BOX=<train + referee box alias>        # gen-data uses the ssh alias arch-bench-lab
node core/cli.ts run --pack packs/dodo --domain entropy --out .runs/dodo-1 --generations 1 --candidates 2 --max-usd <cap>
node core/cli.ts final --pack packs/dodo --domain entropy --out .runs/dodo-1
```

Use a checkout of your own: `apply` writes the domain files there, bench writes `learning/arch/results/`, and
the adapter swaps the candidate's randomization.json in for gen-data and train (restored after).

**Cost:** every `gen-data`, `train` and `bench` spends AWS GPU. A bench episode is ~9 min of box time at 2 lanes,
so one candidate is roughly gen-data 0.5 h + train 1.5 h + dev bench (40 episodes) + guard (20); set
`ARCH_BENCH_LANES` (and `ARCH_LANE_GPUS=0,1` on a 2-GPU box) to run more lanes. `DODO_SEED_POLICY=<ckpt>` benches an
existing checkpoint as the seed instead of generating + training one.
Never run against the real pipeline without an explicit go for that run, and always pass `--max-usd` (it sees
the `cost_usd` that gen-data, train and bench report: each call's wall hours x the box's $/h). Never touch Felipe's code, boxes or Praxis.
