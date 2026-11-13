# Ender pack

Ender (site-ems-ui `plant-agent`) runs two P3 thermal-storage units. This pack is Hegemon's
original use case.

- **Fitness:** lineage 21's frozen rubric panel. Three judges score each run; per category the
  run gets the lowest judge's score; the objective averages the six categories after capping
  each at 9.5.
- **Hard gates:** the lane composite on dev, and the guard lanes against the gen-0 incumbent.
- **Where it runs:** on the **local lanes** only (lanes-local docker through
  run-command-center's `lanes-ender-eval.mjs`). Never on the AgentCore cloud runtime.

## Domains

| domain | kind | artifact | notes |
|---|---|---|---|
| harness | student | plant-agent `prompts/system-prompt.md`, `default-task.md`, `context-policy.json` | the climbed artifact; `maxAgentSteps` frozen; exam-text lint |
| tools | instrument | mcp-server `tool-descriptions.overlay.json` | descriptions only |
| policy | instrument | plant-agent `policy/dispatch-policy.json` | bop-policy.v1 |
| simulation | instrument, additive | ssm `backend/scoring/proposals/prop-*.toml` | new scenarios only |
| scoring | instrument, propose-only | ssm `backend/scoring/weights.toml` | apply via site-ems-ui for now |
| exam-calibration | instrument, propose-only | ssm `backend/scoring/suite.toml` | apply via site-ems-ui for now |
| promotion-policy | instrument | `packs/ender/promotion.json` | the selection rule this pack runs |

- The static fairness checks are site-ems-ui's own validators, loaded from `$ENDER_RUN/hegemon/dist`.
- `scoring` and `exam-calibration` still depend on gates that live in site-ems-ui
  (reference-run invariants, the requirements trace, byte equivalence). Here they can be
  proposed but not applied.
- `harness/SKILL.md` and `tools/SKILL.md` carry the L13-L21 priors from site-ems-ui PR #519.

## Files

- `pack.ts`: the domains, the exam, the lint and the frozen files (judge, truth, guardrails,
  robustness.toml, the panel config, `$ENDER_BEST`).
- `evaluate.ts`: climb.py's `evaluate()` + `panel_score()` in TypeScript. It calls
  `lanes/batch.sh`, then the panel CLI (`$ENDER_RUN/hegemon/dist/rubric-panel-cli.js score`),
  then `panel/panel-runs.mjs`.
- `dossier.ts`: climb.py's panel dossier (per-judge tables, note coverage, last generation as
  the judges saw it, rationales below 9, one run record per dev scenario).
- `lanes/`: lineage 21's `batch.sh` and `lanes.sh`, with paths from `env.sh` (`ENDER_*`).
- `OBJECTIVE.md`, `ADOPTION-RULE.md`, `LEARNINGS.md`, `exam.json`, `promotion.json`: lineage 21's
  objective, adoption rule, learnings, exam and selection rule. `best.json` (the Outcome anchor)
  stays out of the repo because it names the sealed scenarios; set `ENDER_BEST`.
- `legacy/`: `climb.py`, `draft.mjs`, `scorecard.py` and the original `batch.sh`/`lanes.sh`.
  This is the old path; parity runs it.
- `parity/`: the dry run that proves old and new paths match (below).

## Run

```bash
export ENDER_RUN=~/exowatt/wt/ems-l21-run          # site-ems-ui worktree with hegemon/dist built
export ENDER_SSM=~/exowatt/wt/ssm-l19              # site-simulator-manager
export SITE_API_USERNAME=... SITE_API_PASSWORD=... # the lanes-local site login
source ~/exowatt/_scratch/lineage-21/heldout.env   # sealed held-out; never on a command line
export ENDER_BEST=~/exowatt/_scratch/lineage-21/best.json  # Outcome anchor (names sealed ids: not in the repo)

# Parity dry run: no lanes, no Bedrock, $0
packs/ender/parity/parity.sh

# A lineage on the local lanes (spends Ender + panel + drafter tokens; no GPU)
node core/cli.ts run --pack packs/ender --domain harness --out ~/exowatt/_scratch/lineage-22 \
  --generations 8 --candidates 3 --max-usd 1500
cp packs/ender/ADOPTION-RULE.md ~/exowatt/_scratch/lineage-22/   # edit it, then pre-register before final
node core/cli.ts final --pack packs/ender --domain harness --out ~/exowatt/_scratch/lineage-22 --adopt-guard-tol 0.01
ENDER_WORK=~/exowatt/_scratch/lineage-22/ender packs/ender/lanes/lanes.sh down
```

For a screen, use `--screen <cmd>` with the old `--candidate-screen` contract. Lineage 18's
`screen.sh` works unchanged: real Ender on fastsim fake lanes.

## Parity (old path vs new path)

`parity/parity.sh` sends one candidate (the lineage-21 seed) through both paths on
`prop-rob-comms-dropout` × 3:

- **Old:** `climb.py` → `batch.sh` → `lanes-ender-eval.mjs`, then the panel CLI.
- **New:** `evaluate.ts` → `lanes/batch.sh` → `lanes-ender-eval.mjs`, then the panel CLI.

A stub `node` records each lanes and panel request instead of running it. It answers from
fixtures: the real lineage-21 runs `25b0fb5f8ee7`, `4f2a240e6ebe` and `c3a3b9a97b11`, with
their real panel verdicts. The check passes only if all of these match on both paths:

- the requests: argv, cwd, env, the panel manifest;
- the per-run composite and the panel minimum for each category;
- the objective (8.444444) and the lane mean (1.0).

The vitest suite runs it whenever `ENDER_RUN` and lineage 21 exist on the machine.

## Not carried over (on purpose, for now)

- Lanes and panel overlap: climb.py scored one arm on the panel while the next arm ran on the
  lanes. Here evaluation runs one arm at a time.
- The old drafter's alignment-evidence fields and its capability-manifest schema. The harness
  SKILL and the site-ems-ui validator still bound `context-policy.json`.
- `publish_generations` (dashboard feed), the notifier, spend milestones, and the AgentCore
  runtime (excluded by rule).
