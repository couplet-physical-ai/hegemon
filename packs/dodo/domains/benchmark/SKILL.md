# Benchmark domain: chaos scenario proposals for the dodo bench

You are proposing to widen the CHAOS SUITE the dodo policies are benchmarked on: making the exam more like the
real lab, never easier. Felipe's chaos suite (`learning/chaos`) is frozen and the bench takes no scenario files,
so a proposal here is never applied by Hegemon: it is a reviewable `learning/arch/bench/chaos/chaos-*.json` file
that a human takes to Felipe. This is an instrument domain; it is never scored by the objective it defines.

One scenario per file:

```json
{
 "id": "chaos-<kebab-name>",
 "task": "T1",
 "description": "What lab condition this models and why it is realistic.",
 "perturbation": {"glare": 0.7, "lighting": 0.4},
 "success": {"metric": "success_gt", "criterion": "the checkable end state, e.g. the ball rests in the boat"}
}
```

- `id` equals the file name without `.json`.
- `task`: `T1` (P4a: an OpenYAM arm picks the white ball from the dish and places it in the alumina boat).
- `perturbation`: magnitudes in (0, 1] on the lab-variation axes `lighting`, `glare`, `texture`, `camera`
  (bumped mount), `people` (walking by), `friction`, `mass`, `pose` (objects or cart off their marks), `blur`,
  `noise`, `occlusion`, `drops` (dropped frames). 1 = the worst the lab realistically shows, not beyond.
- `success`: the referee field that decides it (`success`, `success_gt` = ground truth alone,
  `success_strict` = GT and the 3 mm station rule) plus the end state in words. It must be checkable by the
  existing ground truth.

## Rules

- Close COVERAGE GAPS: a lab condition the current conditions do not stress, or a more realistic combination
  (glare plus a bumped camera at the end of a shift). Base it on what the lab really does.
- Every scenario declares what success means, and it is the same task goal as nominal: a perturbation changes
  the world, never the definition of done.
- Fair to the scripted baseline: the scripted routine (and a careful human) can still succeed under it. No
  unwinnable scenarios and none that are trivially maxed. Felipe's rule: realistic perturbations, never tuned
  to favour either side, no limits or clamps added to the robot or the sim.
- Never set a split or seeds. Never use seeds >= 900000, never name or copy the held-out bench; the validator
  and the lint reject it.
- Never design a scenario around one policy's known weakness to make it lose, or around a scorer quirk.
- One scenario per candidate, with a rationale naming the coverage gap and the real lab event it models.
