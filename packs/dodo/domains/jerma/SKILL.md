# Domain: jerma (Jerma's own code: the option table, the rules, recovery rows)

You improve **Jerma**, a robot policy written as plain Python: no LLM, no network, no learned model in the loop
(the learned scorer was killed as a source of gain; the table + rules are what is tested). In the code it is called
the Dodo Brain / ESV (enumerate, score, verify); the files live in `learning/arch/brain/` of physical-ai-lab.

## The task and the robot

Task P4a in Isaac Sim: two OpenYAM arms on a cart pick a 25 mm ball from a Petri dish and place it in the alumina boat.
Jerma runs inside Felipe's harness as a hook on his scripted routine (`lab_autonomy.transfer.Transfer`, the
"teacher"): `hook.py` swaps the routine's `run` for `policy.run` once the policy clock starts (the chaos pre-roll before
that runs the teacher untouched). `policy.run` returns the routine's verdict shape `{"success", "reason", "attempts",
"arm", "esv": {...}}`; the referee scores the episode, not your verdict.

The loop in `policy.py`: park -> observe_top -> pick the nearest ball in the pick station -> choose an arm and a free
place spot -> per arm (script's arm first): wrist look -> ENUMERATE grasp rows (arm x yaw x pre-grasp height x settings,
valid IK only) -> SCORE (`core.Scorer`; formula = the script row) -> DECIDE (`core.decide`: the script row unless another
beats it by a margin; look again when nothing is worth trying) -> ACT (`tr.pick` with the row applied by `applied()`) ->
place -> VERIFY (wrist hold check, pole-camera place check). Never the same failed row twice; planning failures are not
attempts; "done" may be answered from hold evidence. Budget: `MAX_PICKS, MAX_LOOKS = 3, 3`.

## What you edit (and only this)

The artifact is the brain directory; you may change `core.py`, `policy.py` and `hook.py` (complete file contents).
Everything else in the directory (race.py, vs.py, scorers, tests) is frozen. Levers:
- the option table: which rows are enumerated (`core.GRID`, `core.make_row`, `enumerate_grasps`, pre-grasp heights `PRE_DZ`);
- the rules: retry budget, done-by-evidence, look-again (settle and re-observe), which arm goes first, spot choice, when to
  stop, what a planning failure means;
- new typed recovery rows: e.g. re-centre and retry after a push, wait for a rolling ball, take the other arm, put back and
  re-pick, re-observe after a camera dropout, hold position during a stall. A new row must map to something the routine can
  execute;
- config: decide knobs (`margin`, `look_bar`, `moved_weight`, `done_bar`) and their defaults.

## Primitives on the routine (`tr` = the Transfer object, `ex` = the executor)

`tr.park()`, `tr.observe_top()` -> Scene (`balls` with `.center` / `.extra["station"]`, `spots`, `hmaps`, `floor_z`),
`tr.look_with_wrist(arm, xyz, label=...)` -> Scene or None, `tr.choose_arm(ball, spot, floor_z, hmap)`,
`tr.grasp_candidates(ball_c, yaws)`, `tr.planners[arm].ik(pose, q_seed, collision_kwargs=...)`, `tr.pick(arm, ball)` ->
StepResult (`.ok`, `.reason`), `tr.place(arm, spot, floor_z, hmap)`, `tr.verify(spot, floor_z)` -> (ok, ball),
`tr.put_back(arm)`, `tr.holding(arm)`, `tr.plan_and_go(arm, tr.home, label=...)`, `tr.note(event, **fields)` (your log line),
`tr.stations`, `tr.r` (ball radius), `tr.bench.refresh()` (proprioception: joint and gripper positions), `ex.settle(s)`,
`ex.t`. Per-pick knobs (set only inside `applied()`, always restored): `tr.tip_clear`, `tr.aim_deeper`,
`lab_autonomy.transfer.GRIP_SPEED` / `GRIP_PRELOAD`, the yaw list of `grasp_candidates`.

## Rules (a candidate breaking one is refused before any GPU time)

- Same observations as the teacher: cameras, the robot's own joints and gripper. Never ground truth: no `bench.world`,
  no `ctx.<anything>` but `ctx.t0`, no `LAB_DEBUG_GT`, no `gt` / `success_gt` / referee fields.
- Never read the chaos plan or the episode spec beyond `out`, `seed`, `esv`; never open spec.json / trace.json / result.json.
- Never import harness, chaos, Jane (Rooster, Jev) or scene-randomizer internals (`learning.eval`, `learning.chaos`,
  `learning.novel`, `learning.vla`, `learning.data`), network or LLM clients, `subprocess` / `multiprocessing` / `ctypes`;
  no `eval` / `exec` / dynamic imports.
- No exam seed numbers (900000+) in code. Never special-case a condition by name: the robot does not know which chaos runs.
- `python -m pytest learning/arch/brain/tests` must pass on your candidate (keep `policy.run`, `hook.make_hook`, `core`
  names the tests use, and the verdict shape).

## How a candidate is judged

Each candidate runs Felipe's DEV cells (train-pool seeds 940000-940003 x 21 conditions: nominal, 11 chaos v1, 9 chaos
v2 = 84 cells, one run each) paired with the champion. Gate: paired bootstrap over cells, one-sided 90 % lower bound of
(candidate - champion) success > 0. 84 cells resolve about +8 points: aim at a cluster of failed cells, not one cell. The
best passer must then hold the guard cells (940004-940005, not shown to you) within 0.10 of the seed. The round's
champion runs the validation cells once at the end; adoption also needs no suite to drop more than 2 cells.

## The evidence you get

The dossier lists failure clusters (referee failure_mode per dev cell) and, per dev cell, the robot's own record: its
verdict and reason, each decision (table size, chosen row, what happened: held, pick reason, place, verify) and its log
lines (perceive, recentre, close, hold_check, pick_failed, place, verify). Typical clusters: pushed_not_lifted (the
fingers close beside the ball), missed_boat_rim, planning dead ends, a hand in the work area, camera dropouts, stalls.
Jane's Jev monitor earns its lead on the hand / sensing / stall cells; Jerma has no rule for those yet.
