<img src="docs/logo.svg" alt="Hegemon" width="96" align="right">

# Hegemon

Hegemon is a self-improving agent that runs experiments on anything. You give it a mutable
artifact (a prompt, a randomization config, a training recipe) and a way to score it. It
drafts changes, scores them on a frozen exam, and keeps only the ones that clearly win.

Each use case is a **pack** in `packs/`. Core never knows what a pack is about.

```
core/      the loop: drafter, screen, frozen exam, paired bootstrap gate, ledger, revert, spend
packs/     one directory per use case (ender, dodo)
test/      core tests (vitest)
```

## The loop

1. **Gen 0**: score the domain's current artifacts (the seed) on the dev and guard scenarios.
2. **Draft**: Claude Opus 5.5 reads the domain's `SKILL.md`, the pack objective and a dossier
   built from dev runs only. It writes K candidates; each is checked against the allowlist,
   the domain rules and an exam-leak lint, with at most 2 repair rounds.
3. **Screen** (optional): a cheap check drops clear losers before full evaluation.
4. **Select**: each candidate runs on dev. A paired bootstrap, stratified by scenario, must
   put the gain's one-sided 90% lower bound above 0. No category may drop past its tolerance.
   Without categories the objective is the run mean (`weighting: "cell"`, the default) or, with
   `promotion.weighting: "scenario"`, the mean of per-scenario means, so a pack that runs more reps
   on some scenarios than others still weighs every scenario the same. A pack with uneven reps sets
   `exam.expected` (exact run count per split) for the 90%-valid completeness check.
   With `promotion.parts` (e.g. `known` and `first_time`, each run tagged `part`), the objective is
   Σ weight × each part's objective; the same resamples give each part's delta and lower bound, and a
   part with `tol` must keep its lower bound above −tol (non-inferiority, in selection and in the final;
   `heldoutTol` on held-out). `bar: true` puts `--bar` on one part; `opaque: true` shows a part to the
   drafter as an aggregate only (no scenario ids, checked fail-closed). Absent = unchanged.
5. **Guard**: the best passer must hold the guard scenarios against the gen-0 incumbent.
   Then it is promoted and re-scored once on dev before it becomes the bar.
6. **Stop**: on a `STOP` file, `--max-usd`, a plateau or the `--bar`.
7. **Final**: held-out is touched once, under an `ADOPTION-RULE.md` written into the run dir
   first. `final` decides whether to adopt the champion. It never picks one.

There are two kinds of domain. A **student** domain is the thing being improved, and the loop
climbs it. An **instrument** domain is the exam itself (scenarios, scoring, benchmark). It is
only ever drafted as a proposal to review (`propose`). Once you `apply` it, the exam digest
changes, and the next lineage starts from that new exam. Each applied change keeps a revert
bundle (`revert`), and every event lands in `change-ledger.jsonl`.

## Run it

Node 22.18 or newer runs the TypeScript directly. There is no build step.

```bash
npm ci && npm test
node core/cli.ts domains --pack packs/<pack>
node core/cli.ts run --pack packs/<pack> --domain <domain> --out .runs/<name> --generations 1 --candidates 2
node core/cli.ts final --pack packs/<pack> --domain <domain> --out .runs/<name>   # after ADOPTION-RULE.md
node core/cli.ts ledger --out .runs/<name>; node core/cli.ts spend --out .runs/<name>
```

The default drafter is Bedrock (`AWS_REGION`, default `us-east-1`). For an offline smoke run,
pass `--drafter scripted`, which uses the pack's `scriptedDraft`.

## Packs

| pack | what it improves | evaluator | run |
|---|---|---|---|
| [ender](packs/ender/README.md) | Ender's prompts (plant-agent), plus 6 exam domains | LOCAL lanes + the frozen rubric panel | `packs/ender/parity/parity.sh` (dry), then `run --pack packs/ender --domain harness` |
| [recovery](packs/recovery/README.md) | the live recovery agent's prompt, tool texts, notes and knobs | arch-bench `python3 -m learning.arch.poc.receval run` on the sim boxes ([CONTRACT](packs/recovery/CONTRACT.md)); `REC_FAKE=1` = the same-CLI fake | `run --pack packs/recovery --domain agent --drafter scripted` (with `REC_FAKE=1`) |
| [dodo](packs/dodo/README.md) | robot training data entropy, training recipe, chaos proposals | arch-bench `python -m learning.arch.cli gen-data` / `train` / `bench` ([CONTRACT](packs/dodo/CONTRACT.md)); the same-CLI fake by default | `run --pack packs/dodo --domain entropy --drafter scripted` |

## Add a pack

Create `packs/<name>/pack.ts` that default-exports a function returning a `Pack`
(`core/pack.ts`):

```ts
export default function pack(): Pack {
  return {
    name, dir,
    domains: [{ name, kind: "student" | "instrument", skill: "<abs>/SKILL.md", root: "<abs dir>",
                artifacts: ["config.json", "proposals/prop-*.toml"], additiveOnly?, validate? }],
    exam: { dev: [...], guard: [...], heldout: [...], reps: 3 },
    promotion: { cap?, dropTol?, scoreTol?, guardTol, ... },   // overrides core/stats.ts defaults
    objective: "appended to every SKILL prompt",
    async evaluate({ candidate, split, scenarios, reps, tag, runDir }) {
      return [{ scenarioId, rep, runId, score, valid, categories?, metrics?: { usd } }];
    },
    dossier?, lint?, screen?, scriptedDraft?, requiredDrafts?, draftFields?,
  };
}
```

`requiredDrafts({ generation, domain, champion, runDir })` (optional) returns candidates the pack itself puts into a
generation (e.g. one a pre-registered decision requires). They take their slots first and are linted like any draft
(a refused one is dropped and recorded in `gens/gen-N/required.json`); the drafter drafts the remaining slots and is
told which are taken. Without the hook, or with `[]`, a generation is exactly as before.

`draftFields(domain)` (optional) names manifest fields the drafter may declare per candidate (name -> what to put in
it, e.g. `combines` -> the earlier candidate ids a combination stacks). They are asked for in the response format,
kept as top-level keys of the candidate's `candidate.json` and passed to `lint(files, champion, domain, meta)` as
`meta.fields` (with the label and rationale), so a pack can check a declaration instead of guessing it from the
files. Core keys (`id`, `label`, `rationale`, `changed`, `required`, `domain`, `slot`, `files`) are refused. Without
the hook, or with `{}`, the prompt, `lint`'s arguments and `candidate.json` are exactly as before.

Each domain gets one `SKILL.md`, written for the drafter: what the artifact is, which levers
exist, what counts as cheating. Each pack gets a README that says how to run it, and tests in
`packs/<name>/test/`.

## Where this came from

The core is the domain-agnostic part of `Exowatt-EMS/site-ems-ui/hegemon` (drafter, candidate
screen, change ledger, revert bundles, token ledger). It is combined with the loop that
lineage 21 actually ran (`climb.py`: panel fitness, paired stratified bootstrap, guard gate,
one held-out touch).

`site-ems-ui/hegemon` is untouched and still runs today's tooling. **Plan:** once the Ender pack
has run one lineage from here, point site-ems-ui at this repo (the Ender pack plus
`rubric-panel`) and delete its copy in one PR. Do not do that before then.

Hard rules: [AGENTS.md](AGENTS.md).
