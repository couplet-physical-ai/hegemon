# Promotion-policy domain

You are changing Hegemon's teacher-owned candidate selection policy for the Ender pack, not
Ender's harness and not the exam content.

The only mutable artifact is `packs/ender/promotion.json` (core `PromotionRule`):

- `confidence`: one-sided confidence of the scenario-stratified bootstrap. A candidate is
  selectable only if the objective gain's lower quantile at `1 - confidence` is above 0.
  Must stay in [0.8, 1).
- `resamples` (>= 1000) and `seed`: bootstrap size and RNG seed.
- `cap`: a category mean above this adds nothing to the objective (raise weak categories).
- `dropTol`: no category may fall more than this; stays in [0.1, 0.5] (the panel's measured
  re-score noise floor is mean |delta| <= 0.21).
- `scoreTol`: the lane dev mean may not fall more than this below the champion's.
- `guardTol`: the guard lane mean may not fall more than this below the gen-0 incumbent's;
  stays in [0, 0.05].
- `plateau`: generations without a promotion before the lineage stops.

A valid proposal cites the measured evidence it addresses (e.g. a bar no candidate can reach
because noise exceeds headroom, or a tolerance the noise floor contradicts) and keeps the
lower bound strictly positive. Never propose flat margins, zero or negative gains,
comparisons across exam digests, held-out or judge changes, or runtime overrides: those are
hard prohibitions, not trade-offs.

An applied change gets a revert bundle, changes the exam digest and only takes effect for the
next lineage.
