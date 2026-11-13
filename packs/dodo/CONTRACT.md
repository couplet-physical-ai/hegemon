# CONTRACT: the dodo pack <-> the arch-bench pipeline

The dodo pack drives the arch-bench pipeline (Exowatt-ExoDyne/physical-ai-lab, branch `arch-bench`, feads
robot-eoo, module `learning/arch/`) through three CLIs only. It never imports the pipeline, never touches
Felipe's code, boxes or Praxis, and never edits anything but the domain artifacts below.

Every call runs as `python -m learning.arch.cli <command> ...` with cwd = the lab dir (`DODO_LAB_DIR`), no shell.
stdout is exactly one JSON object (logs go to stderr). Paths passed in are absolute.

## The agreed calls

These three work alone, with no other flags.

### `gen-data --config <randomization.json>`

Builds Isaac Lab training episodes from a randomization config (training seeds 0-99999 only).

```json
{"data": "s3://exo-physical-ai/arch/data/3f2a9c.../", "episodes": 2000, "seeds": [0, 1999], "config_sha256": "3f2a9c...", "usd": 4.10}
```

| field | type | required | meaning |
|---|---|---|---|
| `data` | string | yes | URI of the dataset (`s3://` real, `file://` in the fake) |
| `episodes` | int | no | episodes generated |
| `seeds` | [lo, hi] | no | training seed range used; always < 100000 |
| `config_sha256` | string | no | digest of the config it read |
| `usd` | number >= 0 | no (0) | AWS cost of this call |

### `train --data <uri>`

Post-trains a policy (ACT, Diffusion Policy or GR00T N1.7) on the data plus Felipe's demos.

```json
{"policy": "s3://exo-physical-ai/arch/ckpt/act-81c0.../", "policy_type": "act", "recipe_sha256": null, "usd": 38.50}
```

| field | type | required | meaning |
|---|---|---|---|
| `policy` | string | yes | checkpoint URI |
| `policy_type` | string | no | `act`, `diffusion` or `groot-n1.7` |
| `recipe_sha256` | string or null | no | digest of the recipe used (null = the pipeline default) |
| `usd` | number >= 0 | no (0) | AWS cost of this call |

### `bench --policy <ckpt>`

Runs the policy on Felipe's referee and prints one row per scenario run.

```json
{"policy": "s3://.../act-81c0.../", "split": "dev", "usd": 12.00, "runs": [
  {"scenario": "P4a/light_change", "rep": 1, "run_id": "dev-81c0-P4a-light_change-r1", "episodes": 50,
   "seeds": [100050, 100099], "sim_success": 0.72, "real_success": null, "valid": true, "usd": 0.50}
]}
```

| field | type | required | meaning |
|---|---|---|---|
| `runs[].scenario` | string | yes | `<task>/<condition>` (dev, guard), `heldout/<task>/<condition>`, or `chaos/<id>` |
| `runs[].rep` | int >= 1 | yes | repetition index; each rep uses its own block of seeds |
| `runs[].run_id` | string | yes | unique, stable id (names the run's episode dir) |
| `runs[].sim_success` | number in [0, 1] | yes | success rate over the run's sim episodes |
| `runs[].real_success` | number in [0, 1] or null | no (null) | success rate on the real robots, when a real eval exists |
| `runs[].valid` | bool | no (true) | false = the run broke (server crash, GPU check failed); not scored |
| `runs[].seeds` | [lo, hi] | no | episode seed range; a dev / guard run never reaches 900000 |
| `runs[].episodes` | int | no | episodes in the run |
| `runs[].usd` | number >= 0 | no (0) | AWS cost of the run |
| `usd` | number >= 0 | no | total of the call (informational; the adapter sums `runs[].usd`) |

Success is the referee's `result.json` rule: `success` = station ground truth AND the policy's own verified done,
as for `scripted` and `praxis`.

Without `--split`, `bench` runs dev (see below).

## Exit codes

| code | meaning | adapter |
|---|---|---|
| 0 | ok, JSON on stdout | parses it strictly |
| 2 | bad input (unreadable config / recipe / URI, bad flag) | fails the evaluation with the stderr tail |
| 1 or other | runtime failure (AWS, Isaac, GPU) | fails the evaluation with the stderr tail |

A per-run failure inside a successful `bench` call is `valid: false`, not a non-zero exit.

## Splits and seeds

| split | scenarios | episode seeds | who runs it |
|---|---|---|---|
| training | (gen-data only) | 0-99999 | every candidate |
| dev | `exam.json` dev + applied `chaos/<id>` | 100000-199999 | every generation |
| guard | `exam.json` guard (harsher conditions, P5) | 200000-299999 | the best dev passer, per generation |
| held-out | `heldout/<task>/chaos`: Felipe's frozen chaos set | >= 900000 | Hegemon's `final` only, once per lineage |

- Held-out = seeds >= 900000 plus Felipe's frozen chaos set. It is never edited, never seen by the drafter, and
  runs only under Hegemon's `final` (after `ADOPTION-RULE.md` is written into the run dir). Core refuses
  `--split heldout` from a generation; the pack refuses any dev / guard run that reports a seed >= 900000.
- The pack's `exam.json` mirrors the pipeline's split lists. The adapter refuses any returned scenario that is
  not in the requested split.
- Every policy is benched on the same seeds per split, so arms are paired.

## Idempotency and caching

- All three calls are deterministic in their inputs (config / data / recipe / policy, seeds). Re-running a call
  with the same inputs may return the cached result instead of spending again.
- The adapter caches under the Hegemon run dir (`<run>/dodo-cache/`): `gen-data` by the sha256 of the
  randomization.json bytes, `train` by (data URI, recipe bytes). Dev then guard for the same candidate reuse one
  dataset and one checkpoint. A cached call's `usd` is counted once, on the first run of the call that paid it.
- `bench` is cached by Hegemon core per arm tag (`<run>/evals/<tag>.json`).

## Domain artifacts (the only files Hegemon writes)

| domain | kind | file | read by |
|---|---|---|---|
| entropy | student | `learning/arch/config/randomization.json` | `gen-data --config` (`sim_dr`), `train` (`video_aug`) |
| training-recipe | student | `learning/arch/config/train.json` | `train --recipe` (proposed) |
| benchmark | instrument, additive | `learning/arch/bench/chaos/chaos-*.json` | `bench --scenarios` (proposed) |

`randomization.json` (1-space indent; every block may keep a `_doc` string):

- `video_aug` (exists today): `p`, `brightness`, `contrast`, `saturation` (factor from [1-x, 1+x]), `shift_px`,
  `noise_std`.
- `sim_dr` (not in the real file yet; owned by the isaaclab-data worker; the fake carries it):
  `lighting {intensity [lo,hi], color_temp_k [lo,hi], glare_p}`, `texture {swap_p}`,
  `camera {jitter_mm, jitter_deg}`, `distractors {count [lo,hi]}`,
  `physics {friction_scale [lo,hi], mass_scale [lo,hi]}`,
  `sensor {motion_blur_p, noise_std, occlusion_p, frame_drop_p}`.
  Bounds are in `pack.ts` `ENTROPY_KNOBS`. If the real blocks land with other names, update `ENTROPY_KNOBS`.

`train.json`: `policy` (`act` | `diffusion` | `groot-n1.7`), `lr`, `batch`, `epochs`, `chunk` (15 Hz steps),
`data_mix {felipe_demos, sim}` (weights summing to 1).

`chaos-<id>.json`: `id` (= file stem), `task` (`P4a` | `P4b_A` | `P4c` | `P5` | `LOOP`), `description`,
`perturbation {<axis>: magnitude in (0, 1]}` over `lighting, glare, texture, camera, people, friction, mass,
blur, noise, occlusion, drops`, `success {metric: success | success_gt | success_strict, criterion}`, optional
`seeds [lo, hi]` inside 100000-199999. Never a `split`, never a seed >= 900000.

## Proposed additions (needed from the arch-bench pipeline)

All optional: without them the three agreed calls above still work, and the pipeline uses its defaults. The
adapter passes the ones marked "always"; a pipeline that rejects an unknown flag fails loudly (exit 2).

| addition | used | why |
|---|---|---|
| `gen-data --out <dir>`, `train --out <dir>`, `bench --out <dir>` | always | write local artifacts (manifests, bench JSON, episode videos index) under Hegemon's run dir instead of a temp dir |
| `bench --split dev\|guard\|heldout` (default dev) | always | run one exam split; `heldout` only under Hegemon's `final` |
| `bench --reps <n>` (default 3) | always | repetitions per scenario (`exam.json` reps) |
| `train --recipe <train.json>` | when the lab has `learning/arch/config/train.json` (or a recipe candidate brings one) | the training-recipe domain; without it `train` uses its built-in recipe |
| `bench --scenarios <dir>` | dev only, when `learning/arch/bench/chaos/` has `chaos-*.json` | additive chaos scenarios (benchmark domain), run as `chaos/<id>` in dev |
| `learning/arch/config/train.json` | read by `train --recipe` | the recipe file, schema above |
| `sim_dr` block in `randomization.json` | read by `gen-data` | the sim domain-randomization knobs, schema above |
| `runs[].real_success` | when a real eval exists | the sim-to-real gap (`gap = sim - real`) becomes the target metric |
| `runs[].seeds`, `runs[].usd`, `usd` on gen-data / train | always when known | held-out seed guard and spend accounting (`--max-usd`) |

## The fake

`packs/dodo/fake/` implements all of the above (including the proposed additions) with stdlib Python, no GPU, no
AWS, usd = 0. Its success model is a toy: entropy that covers a lab-variation axis protects the conditions that
stress it, too much entropy dilutes training and costs nominal success, the recipe matters a little. It reads
only `file://` URIs and writes only under `--out` (or a fresh temp dir).
