# Lineage 21 adoption rule (pre-registered 2026-11-05T16:03:26Z, before any generation and any final number)

Applied mechanically by `scorecard.py` to `final.json` (the one held-out touch: the champion on dev, held-out and guard
x 3 and the gen-0 seed on held-out x 3, one pass) and the gen-0 seed's dev and guard runs (`state.json` g0).
Panel numbers are per category the min over the judges that answered, averaged over runs (the frozen panel,
digest fdde1c4c2264). The objective is the mean over the six categories of min(category mean, 9.5).

Adopt the final champion only if ALL hold:

1. **Dev panel gain:** the paired dev gain on the objective, final champion (final pass) vs the gen-0 seed (gen 0),
   has a 90% CI (scenario-stratified bootstrap, 4000 resamples, seed 7) whose lower bound is > 0.
2. **Guard lanes:** the champion's guard lane mean (final pass) >= the gen-0 incumbent's guard lane mean - 0.01.
3. **Held-out lanes:** the champion's held-out lane mean >= the seed's held-out lane mean (same pass).
4. **Held-out panel:** in every category, the champion's held-out mean >= the seed's held-out mean - 0.25 (0.25 is the
   panel's measured re-score noise floor, mean |delta| <= 0.21, rounded up; "not lower than the seed" within noise).

Re-test clause (as lineage 19's): if 2 or 3 fails only because ONE run sits >= 0.15 below its sibling reps, re-run
that scenario x 3 for champion and seed (paired) once and judge 2/3 on all data. Nothing else is re-run.

**The bar (separate from adoption):** >= 9.0 in every category, min over judges, on the champion's final-pass dev
runs AND on its held-out runs. Done = the bar met on held-out by an adopted champion; then one confirmation pass of
that champion on a fresh sealed confirmation set authored for it (panel + lanes), reported as is.

If adopted without the bar: next lineage starts from the adopted champion and this lineage's learnings. If not
adopted: main keeps the incumbent; the next lineage changes approach.
