# CONTRACT: the dodo pack <-> the arch-bench pipeline

The dodo pack drives the arch-bench pipeline (Exowatt-ExoDyne/physical-ai-lab, branch `arch-bench`, feads
robot-eoo, module `learning/arch/`) through its CLI only, exactly as it exists today. It never imports the
pipeline, never touches Felipe's code, boxes or Praxis, and writes only the domain artifacts below.

Every call runs as `$DODO_PYTHON -m learning.arch.cli <command> ...` with cwd = `DODO_LAB_DIR`, no shell. The
result is read from the `--out` file (stdout and stderr are logs). On a non-zero exit the evaluation fails with
the stderr tail.

`DODO_LAB_DIR` must be Hegemon's OWN checkout of the branch (a clone or `git worktree`), never another worker's:
`apply` writes the domain artifacts there, `bench` writes `learning/arch/results/`, and the adapter swaps the
candidate's randomization.json in for the calls (below).

## The calls (argv as the adapter builds them)

```bash
python -m learning.arch.cli gen-data --config learning/arch/config/randomization.json --id hg_<data key> --out <cache>/data-<key>.out.json
python -m learning.arch.cli train --data <gen-data s3> [--recipe <abs train.json>] --run-id hg-<train key> --out <cache>/train-<key>.out.json
python -m learning.arch.cli bench --policy <train ckpt> --tasks T1 --chaos <conditions> --n <n> [--dev-seeds <s> .. <s+n-1>] --tag <arm tag>-<hash> --out <cache>/bench-<tag>.out.json
```

Env read by the lab CLI (all optional): `ARCH_ACT_BOX` (train + bench box alias), `ARCH_BOX_USD_H` (that box's $/h for
`cost_usd`), `ARCH_BENCH_LANES` (bench lanes; the adapter never passes `--lanes`), `ARCH_LANE_GPUS=0,1` (lanes alternate
the render GPU on a 2-GPU box), `ARCH_TRAIN_BASE_DATA` (datasets prepended to every `train --data`, e.g. Felipe's T1
demos under each candidate's generated set). Read by the pack: `DODO_SEED_POLICY` (an existing checkpoint stands in for
the seed arm: its dev / guard / held-out benches run on it, with no gen-data or train).

| call | the adapter reads | notes |
|---|---|---|
| `gen-data` | `s3` (dataset prefix), `cost_usd` if ever present | Remote mode: rsyncs `learning/arch/` to the box (`--box`, default `arch-bench-lab`), runs there, uploads to S3. `--id` is always passed: the default id is the UTC date, and gen.py skips finished seeds, so two configs on one day would share a dataset. `--hours`, `--gpus`, `--box` keep the CLI defaults (1 h of demos, GPU 0, `arch-bench-lab`). |
| `train` | `ckpt`, `cost_usd` | ACT track (`learning/arch/train/run.py`) on `ARCH_ACT_BOX` (default `arch-bench`). `--run-id` is deterministic so a re-run resumes the same box run. The trainer reads `video_augmentation` from the lab's own `learning/arch/config/randomization.json` (train.py `--aug` default), not from `--config`. |
| `bench` | `{task: {condition: {n, success, invalid, rows: [{seed, valid, success, failure_mode}]}}, _meta: {cost_usd, split, seeds}}` | Felipe's referee (`learning/eval`) with policy `act` under the named chaos conditions (nominal always runs): on dev seeds (`--dev-seeds`, 0..999, each scene drawn by the hold-out's own generator, `learning.data.randomize.sample(T1, seed, 1)`) for dev and guard, on the first `n` hold-out entries (900000..) for held-out. One run per seed. |

Per-call environment passes through: `ARCH_ACT_BOX`, `ARCH_ACT_GPU`, `ARCH_ACT_WORK`, AWS credentials.

### The candidate config

gen-data reads the config from the lab checkout (on the box) and train reads `video_augmentation` only from the
lab's file. So for a candidate's gen-data and train calls the adapter writes the candidate's randomization.json
over the lab's (the original kept as `randomization.json.hegemon-backup`) and restores it after the call, also on
failure; a backup left by a crash is restored before the next call. bench runs with the lab's own file.
One evaluation at a time per lab dir (core evaluates sequentially).

## Splits, seeds and scoring

`bench --dev-seeds` runs dev seeds (0..999: never trained on, never hold-out); without it bench runs the first `n`
hold-out entries (`learning/data/holdout/T1_P4a.json`, 900000..). `tabulate` refuses mixing the two.

| split | scenarios (`exam.json`) | seeds | who runs it |
|---|---|---|---|
| dev | `T1/nominal`, `T1/nudge_ball` | dev 0..15 (`--dev-seeds 0 .. 15`) | every generation |
| guard | `T1/camera_noise`, `T1/friction_low` | dev 100..107 | the best dev passer, per generation |
| held-out | `T1/nominal@holdout` | hold-out 900000..900019 (`--n 20`) | Hegemon's `final` only, once per lineage |

- Held-out ids end in `@holdout`; they are never run before `final` (core refuses), never edited and never shown
  to the drafter. Dev and guard scenes are distinct seeds of the same generator as the hold-out.
- bench always runs nominal. In guard calls the adapter drops that nominal cell; any other cell outside the
  requested split is refused, and so is a per-seed row whose seed is outside the split's seed range.
- One run per SEED (`exam.json` reps = 1): `score` = 1 / 0 (Felipe's rule: ground truth only for learned
  policies), so the paired bootstrap resamples seeds within each scenario. `metrics` carry `sim`, `seed`,
  `failure_mode` (the dossier lists them), `usd`; `real` and `gap` stay null until real-robot evals exist. A
  bench without `rows` (an older CLI) maps to one run per scenario.
- Every arm is benched on the same seeds and conditions, so arms are paired.
- `exam.json` (splits and `n`) and the scorer files are in the exam digest (`pack.frozen`):
  `learning/arch/cli.py`, `learning/arch/train/{run,batch_act,episode_act}.py`,
  `learning/eval/{plan,batch,episode,tasks,stats}.py`, `learning/chaos/__init__.py`,
  `learning/data/randomize.py`, `learning/data/holdout/T1_P4a.json`. A change to any of them fails the
  lineage with exam drift: an instrument change needs a new lineage.

## Caching

Under the Hegemon run dir (`<run>/dodo-cache/`):

- `gen-data` by the sha256 of randomization.json without `video_augmentation` (an augmentation-only candidate
  reuses the dataset).
- `train` by (dataset, `video_augmentation`, recipe bytes). Dev and guard of one candidate share one
  checkpoint.
- `bench` by Hegemon core per arm tag (`<run>/evals/<tag>.json`). The bench `--tag` adds a hash of
  (scenarios, n, ckpt), since it names the box's run dir and its reused `plan.json`.
- A cached call's `usd` counts once, on the first run of the call that paid it.

## Domain artifacts (the only files Hegemon writes)

| domain | kind | file | read by |
|---|---|---|---|
| entropy | student | `learning/arch/config/randomization.json` (`sim`, `video_augmentation`) | gen-data (`learning/arch/datagen/dr.py`), train (`train.py augment`) |
| training-recipe | student | `learning/arch/config/train.json` (not in the lab yet: add one, `{}` is valid) | `train --recipe` |
| benchmark | instrument, propose-only | `learning/arch/bench/chaos/chaos-*.json` | Felipe, by hand: the chaos suite is frozen and bench takes no scenario files |

`randomization.json`: only `sim` and `video_augmentation` change. `seeds` (above all `holdout_min` = 900000),
`gen`, `version`, `task` and `_doc` must stay byte-for-byte as they are. Inside `sim`, `level`, `physics`
(asserted against the lab stage) and `textures.materials` are fixed. Every other knob has a realistic bound in
`pack.ts` `ENTROPY_KNOBS` (Felipe's T1 defaults sit inside; the held-out conditions stay outside, e.g. ball mass
>= 22 g, dish offset <= 25 mm). `_note` / `_doc` strings may be added anywhere in the two sections.

`train.json`: overrides of train.py `RECIPE` (`steps`, `batch`, `lr`, `lr_backbone`, `weight_decay`, `warmup`,
`grad_clip`, `chunk`, `kl_weight`, `dropout`); bounds in `RECIPE_KNOBS`.

`chaos-<id>.json` proposals: `id` (= file stem), `task` (`T1`), `description`, `perturbation {<axis>: (0, 1]}`,
`success {metric: success | success_gt | success_strict, criterion}`.

## Gaps (all closed in arch-bench 15b63e4, robot-tlh)

`bench --dev-seeds`, per-seed `rows`, `cost_usd` on gen-data / train / bench (`_meta`), gen-data's default `--id`
from the config hash, `train --aug on|off|<file>` and `train --base-data`. The adapter still swaps the candidate's
randomization.json into the lab for gen-data and train (gen-data rsyncs the lab's learning/arch to the box).

## The fake

`packs/dodo/fake/` is the same CLI (same argv, same JSON, train reads the lab's `video_augmentation`, bench runs
nominal + `--chaos` on the first `--n` seeds, the real chaos names) in stdlib Python: no GPU, no AWS, cost 0.
Its config is a copy of the real randomization.json. Its success model is a toy: entropy that covers an axis
of lab variation protects the conditions that stress it, far more than the lab shows costs nominal success.
It reads only `file://` URIs and writes only to `--out` and fresh temp dirs.

## Jerma (race.py)

The `jerma` domain calls one CLI in the lab, `$DODO_PYTHON -m learning.arch.brain.race` (cwd = `DODO_LAB_DIR`, a
worktree of `arch-bench` of Hegemon's own). Result from `--out`.

```bash
python -m learning.arch.brain.race bench --tree <runDir>/jerma/trees/<files digest> --split dev|guard|val --tag jm-<split>-<digest12> --out <runDir>/jerma/rows/<tag>.json [--final]
python -m learning.arch.brain.race rows --run <pre-registered run dir> [--run ...] --split val --final --out <runDir>/jerma/rows/seed-val-prereg.json
python -m learning.arch.brain.race dossier --run <the champion's pulled dev run dir> --out <runDir>/jerma/dossier/<tag>
```

- `--tree` is a symlink farm over the lab dir whose `learning/arch/brain` is a real copy with the candidate's files.
  race.py syncs that brain to `~/race-trees/<sha12>` on the box (a hard-link copy of the port's `~/lab-robots-esv`),
  builds the split's cells with Felipe's `learning.novel.plans pool` + `vs.esv_plan`, runs `learning.eval.batch`
  detached, polls, pulls to `~/exowatt/_work/arch-bench/runs/race-<tag>` and resumes on the same tag.
- Output `{cells: [{id: "<suite>/<condition>/<seed>", seed, condition, suite, valid, success, failure_mode}], _meta:
  {split, n, valid, success, cost_usd, tree_sha256, wall_s, tag, run_dir}}`. The adapter maps one 0/1 run per cell
  (held-out ids get `@holdout`), refuses foreign or missing cells and any seed 900000-929999; `cost_usd` lands once.
- The tag is keyed by the candidate's files, so `final` reuses the champion's dev and guard rows (no new episodes).
- The dossier is built from the champion's DEV run only (the robot's own log lines, decisions and verdict, plus the
  referee's success bit and failure_mode); a 9[0-3]xxxx number in it fails closed.
- Fake: `packs/dodo/fake/learning/arch/brain/` (stdlib; success = u(cell) < p(policy.py retry budget), paired).

