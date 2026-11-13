# AGENTS.md: hard rules for Hegemon

Read this before you change anything here or run a lineage.

## Never

- Never evaluate Ender on the AgentCore cloud runtime. Ender evaluations run on the LOCAL lanes
  (lanes-local docker, fastsim fake lanes for screens) only.
- Never draft or write code with Fable. The drafter is Claude Opus 5.5 on Bedrock
  (`global.anthropic.claude-opus-5-5`) at effort `high`; `xhigh` drafts get content-filtered.
  `core/drafter.ts` refuses any model id containing "fable".
- Never spend AWS GPU without an explicit go for that run. Smoke tests use the fake evaluators.
- Never let a generation or a drafter see held-out. `evaluate` refuses held-out outside `final`;
  the dossier is checked for held-out ids. Held-out is touched once per lineage, by `final`,
  under an `ADOPTION-RULE.md` written into the run dir BEFORE `final` starts.
- Never edit an exam mid-lineage. Instrument domains (scenarios, scoring, benchmark) are
  `propose`d and `apply`d between lineages; the exam digest catches out-of-band drift.
- Never score an instrument change by the objective it defines.
- Never publish anything from this repo to external hosting. The repo is private.
- Never touch another team's code, boxes or models from a pack (e.g. Felipe's scorer boxes or
  Praxis in the dodo pack): packs call their published CLIs only.

## Always

- Work through PRs; merge your own only when CI is green.
- Keep a pack's use-case code inside `packs/<name>/`. Core stays domain-agnostic.
- Record spend: evaluators return `metrics.usd` per run; the drafter's tokens are priced in
  `core/spend.ts`. Use `--max-usd` on long runs.
- New non-trivial logic gets a vitest test (`test/` for core, `packs/<name>/test/` for packs).
- Simplest thing that works. Reuse before adding; delete before adding.
