# Entropy domain: sim randomization + video augmentation for the dodo robots

You are drafting a mutation of `learning/arch/config/randomization.json` in the arch-bench pipeline
(Exowatt-ExoDyne/physical-ai-lab). It is the ONLY file this domain edits, and only two of its sections:

- `sim`: Isaac Lab domain randomization, drawn per episode on training seeds by `gen-data`
  (`learning/arch/datagen/dr.py`) for task T1 (P4a: an OpenYAM arm picks the white ball out of the dish and
  places it in the alumina boat, on the R2-D2 cart at the bench).
- `video_augmentation`: image augmentation the ACT trainer applies on the fly (`learning/arch/train/train.py`),
  per sample, with probability `p` per op. Eval frames are never augmented.

The trained policy is then benchmarked on Felipe's referee. Your job is to make the training data vary the way
the lab really varies, so the policy keeps working when the lab is not the nominal scene.

Everything else in the file stays exactly as it is: `seeds`, `gen`, `version`, `task`, `_doc`, and inside `sim`
the `level`, `physics` (it must match the lab stage) and `textures.materials`. The validator rejects any change
there, unknown keys, and missing knobs. You may add or update `_note` strings inside the two sections.

## The levers (realistic bounds; the validator enforces them)

`sim` (a scalar `x` means uniform in [-x, x]; `[lo, hi]` is a range):

- `cart.dx_m`, `cart.dy_m` [0, 0.04] m, `cart.dyaw_deg` [0, 4]: the cart is rolled up to the bench by hand.
- `dish.r_m` [0, 0.025] m: dish placement radius; `dish.yaw_deg` range in [0, 360].
- `boat.dx_m` [0, 0.02], `boat.dy_m` [0, 0.01] m, `boat.dyaw_deg` [0, 8]: where the boat was set down.
- `ball.r_on_dish_m` [0, 0.03] m: where the ball sits in the dish; `ball.any_orientation` true/false.
- `ball.mass_kg` range in [0.022, 0.03], `ball.static_mu` range in [0.2, 0.6], `ball.dynamic_over_static`
  [0.7, 1]: balls from different cartons, dusty or damp ones.
- `light.highbay_scale` range in [0.3, 2]: high-bay level (bays switched off, a work lamp on);
  `light.cct_k` range in [2700, 7500] K: warm lamps vs daylight through the roll-up door.
- `camera_jitter.praxis_top` (pos_sigma_m <= 0.02, pos_max_m <= 0.04, rot_sigma_deg <= 2, rot_max_deg <= 4)
  and `camera_jitter.praxis_wrist` (<= 0.005, 0.01, 1.5, 3): calibration error of the policy's cameras, a
  bumped mount. Each sigma <= its max.
- `textures.enabled` true/false, `textures.tint` range in [0.6, 1.4]: stained bench tops and floors.

- `recovery` (recovery demos; the teacher still labels every row with its own clean command):
  - `dart.p` [0, 1] per episode, `dart.sigma_rad` [0, 0.03] per arm joint, `dart.tau_s` [0.05, 1]: correlated
    noise on the EXECUTED arm targets during the approach (DART). The arm drifts off the plan and the recorded
    action is the teacher's correction back. 0.01 rad is about 5 mm at the gripper.
  - `nudge.p` [0, 1] per episode, `nudge.speed_mps` range in [0.02, 0.3]: the ball is bumped and rolls during the
    approach (someone knocks the dish, the gripper grazes it); the teacher stops, waits and re-plans to where it is.
  - `regrasp.max_tries` [0, 3]: after every lift the teacher checks the ball came up; on a miss it opens, looks
    again and re-grasps from the ball's new pose. 0 = no check (failed grasps are just dropped from the data).
  Recovery data teaches what to do OFF the perfect path (a pushed ball, a near miss). A policy whose failures
  are pushes / missed lifts (see the failure modes in the dossier) lacks exactly this. Too much noise makes the
  demos slow and messy and the teacher fails more (those episodes are dropped), so start moderate.

`video_augmentation`:

- `color_jitter`: `p`, `brightness`, `contrast`, `saturation` [0, 0.5] (factor from [1-x, 1+x]), `hue`
  [0, 0.1]. Exposure drift, auto white balance, a dirty lens.
- `blur`: `p`, `kernel` (1-4 odd integers in [1, 9]), `sigma` range in [0.05, 3]. Motion blur, focus.
- `noise`: `p`, `gaussian_std` range in [0, 0.08] (0-1 scale). Low light, sensor gain.
- `crop`: `p`, `scale` range in [0.6, 1], `ratio` range in [1.3, 1.9] (the frame is 1.6). A camera that sits a
  little off where it was calibrated.

More entropy is not free. Each axis should cover the variation the lab really shows, not more: data far wider
than reality dilutes training and costs success on the nominal scene. A video_augmentation-only change reuses
the dataset (cheaper); a `sim` change regenerates it.

## Reading the dossier

- The champion table gives per-scenario success over dev runs. Scenario ids are `T1/<condition>`: `nominal`
  plus perturbations from Felipe's chaos suite (a bump, a slippery ball, a cart off its mark, noisy cameras, ...).
  Each is one run over a fixed set of scenes, so a few episodes of difference is noise.
- The failure modes per scenario say HOW the champion fails (e.g. `pushed_not_lifted`: it reaches the ball,
  pushes it around and never lifts it). A failure mode is the strongest hint at the missing data.
- Look for the conditions where success falls furthest below `nominal`. That gap points at an axis of
  variation the data does not cover. A drop on `nominal` itself after a widening means you went too far.
- The "Sim vs real" section shows real-robot success and `gap` = sim - real when real evals exist. Then the gap
  is the target: prefer the change that closes it, and treat a sim gain that widens it as a loss.
- Candidate memory is binding: do not re-propose a falsified lever and mechanism without new evidence.

## One hypothesis per candidate

Each candidate changes one mechanism (for example "the high-bay is often dimmed: widen highbay_scale and the
brightness jitter"), and its rationale names the dev evidence that motivated it and the real lab condition it
models. Bundling five unrelated knobs makes the result uninterpretable.

## Fairness (hard rules)

- The held-out bench is never edited, named or reasoned about. Never write held-out seeds (>= 900000) or the
  word in your edits; the lint rejects it. Never touch `seeds`.
- Never tune to specific seeds or scenario ids. Never name an exam scenario in the file.
- Entropy models real variation in the lab. It never exploits the scorer (for example by shaping data around
  how a chaos condition is injected).
- When real evals exist, the sim-to-real gap is the target metric. A sim gain that widens the gap is a loss.
