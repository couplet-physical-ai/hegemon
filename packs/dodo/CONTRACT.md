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
python -m learning.arch.cli bench --policy <train ckpt> --tasks T1 --chaos <conditions> --n <n> --tag <arm tag>-<hash> --out <cache>/bench-<tag>.out.json
```

| call | the adapter reads | notes |
|---|---|---|
| `gen-data` | `s3` (dataset prefix), `cost_usd` if ever present | Remote mode: rsyncs `learning/arch/` to the box (`--box`, default `arch-bench-lab`), runs there, uploads to S3. `--id` is always passed: the default id is the UTC date, and gen.py skips finished seeds, so two configs on one day would share a dataset. `--hours`, `--gpus`, `--box` keep the CLI defaults (1 h of demos, GPU 0, `arch-bench-lab`). |
| `train` | `ckpt`, `cost_usd` | ACT track (`learning/arch/train/run.py`) on `ARCH_ACT_BOX` (default `arch-bench`). `--run-id` is deterministic so a re-run resumes the same box run. The trainer reads `video_augmentation` from the lab's own `learning/arch/config/randomization.json` (train.py `--aug` default), not from `--config`. |
| `bench` | `{task: {condition: {n, success, invalid, ...}}}` | Felipe's referee (`learning/eval`) with policy `act` on the first `n` hold-out entries (seeds 900000..) under the named chaos conditions; nominal always runs. One cell per condition. |

Per-call environment passes through: `ARCH_ACT_BOX`, `ARCH_ACT_GPU`, `ARCH_ACT_WORK`, AWS credentials.

### The candidate config

gen-data reads the config from the lab checkout (on the box) and train reads `video_augmentation` only from the
lab's file. So for a candidate's gen-data and train calls the adapter writes the candidate's randomization.json
over the lab's (the original kept as `randomization.json.hegemon-backup`) and restores it after the call, also on
failure; a backup left by a crash is restored before the next call. bench runs with the lab's own file.
One evaluation at a time per lab dir (core evaluates sequentially).

## Splits, seeds and scoring

`bench` can only run hold-out seeds: `learning/data/holdout/T1_P4a.json` (900000..900049), and `tabulate`
refuses any other seed. There is no dev seed range. So the exam partitions Felipe's frozen chaos CONDITIONS
(`learning/chaos`, frozen at 1f04642) instead of seeds:

| split | scenarios (`exam.json`) | bench args | who runs it |
|---|---|---|---|
| dev | `T1/nominal`, `camera_noise`, `friction_low`, `cart_offset`, `nudge_ball` | `--chaos camera_noise friction_low cart_offset nudge_ball --n 10` | every generation |
| guard | `T1/light_change`, `distractors_near` | `--chaos light_change distractors_near --n 10` | the best dev passer, per generation |
| held-out | 5 conditions in `exam.json` | `--chaos <those 5> --n 20` | Hegemon's `final` only, once per lineage |

- Held-out conditions are never run before `final` (core refuses), never edited and never shown to the drafter.
  The base scenes (hold-out seeds 900000..900019) are shared by every split: the pipeline has no other seeds.
- bench always runs nominal. In guard and held-out calls the adapter drops that nominal cell; any other cell
  outside the requested split is refused.
- One run per scenario (`exam.json` reps = 1): `score` = `success / n` (Felipe's rule: ground truth only for
  learned policies), `valid` = `n > 0`. `metrics` carry `sim`, `n`, `invalid`, `usd`; `real` and `gap` stay
  null until real-robot evals exist.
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

## Gaps in the pipeline today (the adapter works around them; none is required)

| gap | effect | the fix it would want |
|---|---|---|
| bench runs hold-out seeds only (`tabulate` refuses others; `learning.eval.plan --dev-seeds` exists but cli.py does not pass it) | dev / guard share base scenes with held-out; the split is by condition | `bench --dev-seeds` (seeds 0..999, never trained on) for dev / guard |
| bench stdout has cells, not per-seed rows | one run per condition, weak paired statistics | per-seed rows (or `seeds` + per-seed success) in the bench JSON |
| gen-data and bench report no cost (train has `cost_usd`) | `--max-usd` sees train only | `cost_usd` on all three |
| gen-data's default `--id` is the date | the adapter must pass `--id` | an id derived from the config hash |
| trainer's `--aug` is not on `train` | the adapter swaps the lab's file | `train --aug <file>` |
| `--box` / `--gpus` / `--hours` of gen-data are not set by the adapter | CLI defaults (`arch-bench-lab`, GPU 0, 1 h) | point the ssh alias at the box you start |

## The fake

`packs/dodo/fake/` is the same CLI (same argv, same JSON, train reads the lab's `video_augmentation`, bench runs
nominal + `--chaos` on the first `--n` seeds, the real chaos names) in stdlib Python: no GPU, no AWS, cost 0.
Its config is a copy of the real randomization.json. Its success model is a toy: entropy that covers an axis
of lab variation protects the conditions that stress it, far more than the lab shows costs nominal success.
It reads only `file://` URIs and writes only to `--out` and fresh temp dirs.
