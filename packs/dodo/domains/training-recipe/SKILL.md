# Training-recipe domain: how the dodo policy is post-trained

You are drafting a mutation of `learning/arch/config/train.json` in the arch-bench pipeline. It is the ONLY file
this domain edits. `train --recipe` reads it to post-train a policy for the OpenYAM arms and the R2-D2 mobile
robot from the generated sim data plus Felipe's teleop demos. The data itself (randomization.json) is fixed for
this domain: you change how the policy learns from it, not what it sees.

The file keeps its 1-space JSON indent and may keep its `_doc` string. Unknown keys are rejected.

## The levers

- `policy`: `act` (Action Chunking Transformer, small and fast), `diffusion` (Diffusion Policy, more
  multimodal, slower to train and to run), `groot-n1.7` (NVIDIA GR00T N1.7 foundation model, post-trained; the
  most expensive). A policy change is a big swing; make it only with evidence.
- `lr` (0, 0.01]: peak learning rate. Too high is unstable; too low underfits the wider data.
- `batch` integer [1, 1024]: samples per step. Larger batches want a higher lr.
- `epochs` integer [1, 2000]: passes over the data. Wider randomization needs more passes to fit; too many
  overfits the demos.
- `chunk` integer [1, 200]: action-chunk length in 15 Hz control steps. Longer chunks are smoother but react
  slower to a nudge or a slipping door.
- `data_mix`: sampling weights over `felipe_demos` (real teleop demos from the lab: real look, real contact, few
  of them) and `sim` (gen-data episodes: many, randomized, sim physics). Weights are in [0, 1] and sum to 1.

Real cost note: every evaluation of a recipe is a real training run on AWS GPU once the real pipeline is wired.
Prefer changes with a clear mechanism over sweeps.

## Reading the dossier

- Per-scenario dev success (`<task>/<condition>`). A recipe change tends to move every condition together; a
  gain only on nominal often means more fitting to the demos, not more robustness.
- When real evals exist, the "Sim vs real" `gap` (sim - real) is the target. More `felipe_demos` weight is the
  usual lever for the gap; check it did not cost robustness on the perturbed conditions.
- Candidate memory is binding: do not re-propose a falsified lever without new evidence.

## One hypothesis per candidate

One mechanism per candidate ("the policy underfits the wider data: train 50% longer"), with the dev evidence in
the rationale. Do not change lr, batch and epochs together unless the hypothesis is a single coupled one (e.g.
linear lr scaling with batch).

## Fairness (hard rules)

- The held-out bench is never edited, named or reasoned about. Never write held-out seeds (>= 900000) or the
  word in the file; the validator and the lint reject it. No key selects seeds or splits.
- Never tune to specific seeds or scenario ids.
- When real evals exist, the sim-to-real gap is the target metric. A sim gain that widens the gap is a loss.
