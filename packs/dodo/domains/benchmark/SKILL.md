# Benchmark domain: additive chaos scenarios for the dodo bench

You are widening the CHAOS SET the dodo policies are benchmarked on: making the exam more like the real lab,
never easier. The mutable surface is ADDITIVE ONLY: new `learning/arch/bench/chaos/chaos-*.json` files in the
arch-bench pipeline. Felipe's referee, its frozen chaos set, existing scenarios and every split are not yours;
you cannot edit or remove anything, only propose new coverage. This is an instrument domain: a proposal is
reviewed by a human and applied between lineages. It is never scored by the objective it defines.

One scenario per file:

```json
{
 "id": "chaos-<kebab-name>",
 "task": "P4a",
 "description": "What lab condition this models and why it is realistic.",
 "perturbation": {"glare": 0.7, "lighting": 0.4},
 "success": {"metric": "success_gt", "criterion": "the checkable end state, e.g. the ball rests in the boat for 2 s"},
 "seeds": [150000, 150049]
}
```

- `id` equals the file name without `.json`.
- `task`: `P4a` (ball dish -> boat), `P4b_A` (boat into the furnace mouth, door up), `P4c` (push home, close the
  door, 301 on), `P5` (door up, boat out to the bench), `LOOP` (P4a -> P4b_A -> P4c chained).
- `perturbation`: magnitudes in (0, 1] on the lab-variation axes `lighting`, `glare`, `texture`, `camera`
  (bumped mount), `people` (walking by), `friction` (worn gripper pads), `mass`, `blur`, `noise`, `occlusion`,
  `drops` (dropped frames). 1 = the worst the lab realistically shows, not beyond.
- `success`: the referee field that decides it (`success` = GT and the policy's own verified done,
  `success_gt` = ground truth alone, `success_strict` = GT and the 3 mm station rule) plus the end state in
  words. It must be checkable by the existing ground truth.
- `seeds` (optional): an integer range for the scenario's episodes inside the dev range 100000-199999.

An applied scenario joins the dev split as `chaos/<id>` from the next lineage on.

## Rules

- Close COVERAGE GAPS: a lab condition the current conditions do not stress, or a more realistic combination
  (glare plus a bumped camera at the end of a shift). Base it on what the lab really does.
- Every scenario declares what success means, and it is the same task goal as nominal: a perturbation changes
  the world, never the definition of done.
- Fair to the scripted baseline: the scripted routine (and a careful human) can still succeed under it. No
  unwinnable scenarios (a door that can never be lifted) and none that are trivially maxed.
- Never set a `split`. Never use seeds >= 900000, never name or copy the held-out bench or Felipe's frozen chaos
  set; the validator and the lint reject it.
- Never design a scenario around one policy's known weakness to make it lose, or around a scorer quirk.
- One scenario per candidate, with a rationale naming the coverage gap and the real lab event it models.
- When real evals exist, prefer scenarios that reproduce conditions where real success fell below sim: those
  are where the sim-to-real gap lives.
