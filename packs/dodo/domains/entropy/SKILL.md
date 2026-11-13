# Entropy domain: sim randomization + video augmentation for the dodo robots

You are drafting a mutation of `learning/arch/config/randomization.json` in the arch-bench pipeline
(Exowatt-ExoDyne/physical-ai-lab). It is the ONLY file this domain edits. `gen-data` reads it to build Isaac
Lab training episodes for the OpenYAM arms and the R2-D2 mobile robot in the materials lab; `train` reads its
`video_aug` block. A trained policy is then benchmarked on Felipe's referee. Your job is to make the training
data look like the lab really varies, so the policy keeps working when the lab is not the nominal scene.

The file keeps its 1-space JSON indent. Every block may keep (and should update) its `_doc` string. Unknown
blocks or keys are rejected, and every knob in a present block must be present.

## The levers and what they mean in the lab

`video_aug` (training-time image augmentation, per sample and per view, with probability `p`; eval frames are
never augmented):

- `p` [0, 1]: how often a sample is augmented at all.
- `brightness`, `contrast`, `saturation` [0, 0.9]: multiplicative factor drawn from [1-x, 1+x]. Exposure
  drift, auto white balance, a dirty lens.
- `shift_px` integer [0, 64]: random translation. A camera that sits a few pixels off where it was calibrated.
- `noise_std` [0, 0.3]: Gaussian pixel noise sigma (0-1 scale). Low light, sensor gain.

`sim_dr` (Isaac Lab domain randomization, drawn per episode on training seeds only):

- `lighting.intensity` [low, high] in [0.05, 5]: multiplier on the high-bay + fill lux. Lights off at the far
  bay, a cloudy afternoon, a work lamp left on.
- `lighting.color_temp_k` [low, high] in [2000, 10000] K: warm work lamps vs daylight through the door.
- `lighting.glare_p` [0, 1]: chance of a specular hot spot (sun through the roll-up door, a polished crucible).
- `texture.swap_p` [0, 1]: chance of swapping bench, floor and crucible materials (stained alumina, scorched
  boats, a new bench mat).
- `camera.jitter_mm` [0, 50], `camera.jitter_deg` [0, 10]: per-episode extrinsic error of the pole and wrist
  cameras. Someone bumped the mount.
- `distractors.count` integer [low, high] in [0, 10]: people walking by, tools and bottles left on the bench.
- `physics.friction_scale` [low, high] in [0.1, 3]: worn or dusty gripper pads, a damp boat.
- `physics.mass_scale` [low, high] in [0.5, 2]: different balls and loads.
- `sensor.motion_blur_p` [0, 1]: blur from arm or base motion.
- `sensor.noise_std` [0, 0.3]: sim-side pixel noise.
- `sensor.occlusion_p` [0, 1]: an arm, a cable or a person blocks part of a view.
- `sensor.frame_drop_p` [0, 0.5]: a frame is dropped and the last one repeated (USB hiccups, a loaded host).

More entropy is not free. Each axis wants to cover the variation the lab really shows, not more: data that is
far wider than reality dilutes training and costs success on the nominal scene. A range set to something the
lab never shows (a 5x light swing, 300% friction) is a bug, not robustness.

If `sim_dr` is absent (the real file before the isaaclab-data worker adds its blocks), edit `video_aug` only and
do not invent `sim_dr`.

## Reading the dossier

- The champion table gives per-scenario success (score) over dev runs. Scenario ids are `<task>/<condition>`:
  tasks P4a (ball into the boat), P4b_A (boat into the furnace), P4c (push home, close, power on), P5 (unload),
  LOOP (chained); conditions are lab perturbations (`nominal`, `light_change`, `camera_noise`, ...).
- Look for the conditions where success falls furthest below the same task's `nominal`. That gap points at an
  axis of variation the data does not cover. A drop on `nominal` itself after a widening means you went too far.
- The "Sim vs real" section shows real-robot success and `gap` = sim - real when real evals exist. Then the gap
  is the target: prefer the change that closes it, and treat a sim gain that widens it as a loss.
- Candidate memory is binding: do not re-propose a falsified lever and mechanism without new evidence.

## One hypothesis per candidate

Each candidate changes one mechanism (for example "people walking by occlude the pole camera: add occlusion
and distractors"), and its rationale names the dev evidence that motivated it and the real lab condition it
models. Bundling five unrelated knobs makes the result uninterpretable.

## Fairness (hard rules)

- The held-out bench is never edited, named or reasoned about. Never write held-out seeds (>= 900000) or the
  word in any file; the lint rejects it.
- Never tune to specific seeds or scenario ids. Never name an exam scenario in the file.
- Entropy models real variation in the lab: lights, glare, crucible textures, camera bumps, people walking by,
  worn grippers. It never exploits the scorer (for example by shaping data around how a condition is injected).
- When real evals exist, the sim-to-real gap is the target metric. A sim gain that widens the gap is a loss.
