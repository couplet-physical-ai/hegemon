# Training-recipe domain: how the dodo policy is post-trained

You are drafting a mutation of `learning/arch/config/train.json` in the arch-bench pipeline. It is the ONLY file
this domain edits. `train --recipe` merges it over the ACT recipe in `learning/arch/train/train.py` (`RECIPE`)
to post-train the policy for task T1 (an OpenYAM arm moves the ball from the dish into the alumina boat) from
the generated sim data. The data and its augmentation (randomization.json) are fixed for this domain: you
change how the policy learns, not what it sees.

The file is a JSON object of overrides and may keep its `_doc` string. A key left out keeps the trainer's
default. Unknown keys are rejected.

## The levers (trainer default in brackets)

- `steps` integer [5000, 200000] (40000): optimizer steps. Wider randomization needs more steps to fit; too
  many overfits the demos.
- `batch` integer [8, 256] (64): samples per step. Larger batches want a higher lr.
- `lr` [1e-6, 1e-3] (5e-5): peak learning rate (linear warmup, cosine to 10 %). `lr_backbone` [0, 1e-4]
  (1e-5): the image backbone's.
- `weight_decay` [0, 0.1] (1e-4), `dropout` [0, 0.5] (0.1): regularization.
- `warmup` integer [0, 10000] (500), below `steps`. `grad_clip` [0.1, 100] (10).
- `chunk` integer [5, 100] (30): action-chunk length in 15 Hz control steps. Longer chunks are smoother but
  react slower to a nudged ball.
- `kl_weight` [0, 100] (10): ACT's CVAE KL weight.

Real cost note: every evaluation of a recipe is a real training run (about 1.3 GPU-hours at the default) plus a
bench. Prefer changes with a clear mechanism over sweeps.

## Reading the dossier

- Per-scenario dev success (`T1/<condition>`). A recipe change tends to move every condition together; a gain
  only on nominal often means more fitting to the demos, not more robustness.
- When real evals exist, the "Sim vs real" `gap` (sim - real) is the target.
- Candidate memory is binding: do not re-propose a falsified lever without new evidence.

## One hypothesis per candidate

One mechanism per candidate ("the policy underfits the wider data: train 50% longer"), with the dev evidence in
the rationale. Do not change lr, batch and steps together unless the hypothesis is a single coupled one (e.g.
linear lr scaling with batch).

## Fairness (hard rules)

- The held-out bench is never edited, named or reasoned about. Never write held-out seeds (>= 900000) or the
  word in the file; the validator and the lint reject it. No key selects seeds or splits.
- Never tune to specific seeds or scenario ids.
- When real evals exist, the sim-to-real gap is the target metric. A sim gain that widens the gap is a loss.
