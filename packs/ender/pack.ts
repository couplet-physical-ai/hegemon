/**
 * The Ender pack: Hegemon's original use case. Ender (plant-agent) operates two
 * P3 thermal-storage units on LOCAL lanes; lineage 21's fitness is the frozen
 * rubric panel (min over three judges per category), with the lane composite
 * as a hard non-regression gate.
 *
 * Seven domains, one SKILL.md each. `harness` (Ender's prompts) is climbed.
 * The others are instruments of the exam: proposed for review; their static
 * fairness checks are site-ems-ui's own validators (hegemon/dist), and the
 * ones whose deeper gates (reference-run invariants, requirements trace,
 * byte-equivalence) still live in site-ems-ui are proposeOnly here.
 *
 * Env: ENDER_RUN (site-ems-ui launch worktree), ENDER_SSM, ENDER_PANEL_OUT,
 * ENDER_LINEAGE, HEGEMON_HOLDOUT_SCENARIOS (sealed held-out), plus the lane
 * knobs in lanes/env.sh.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Domain, Files, Pack, PromotionRule } from "../../core/pack.ts";
import { enderDossier } from "./dossier.ts";
import { configFromEnv, evaluateEnder } from "./evaluate.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

/** Exam details a prompt must never carry (climb.py / draft.mjs): scenario names and plant timestamps. */
export const EXAM_TEXT =
  /prop-rob|sluggish-rest|walk-end-|walk-mid|rest-park|derate-not-lag|twin-park|knock-walk|site-near-floor|unit-dark-rest|\bt\s*=\s*\d{3,4}\s*s?\b|\bat\s+\d{3,4}\s*s\b/g;

export function examTextLint(candidate: Files, champion: Files): string[] {
  const seen = new Set(Object.values(champion).flatMap((t) => t.match(EXAM_TEXT) ?? []));
  const hits: string[] = [];
  for (const [path, text] of Object.entries(candidate)) {
    for (const hit of text.match(EXAM_TEXT) ?? []) if (!seen.has(hit)) hits.push(`${path}: exam detail "${hit}" (use placeholders like t=T0)`);
  }
  return hits;
}

/** The step budget is part of the exam (frozen by the lineage config): never a lever. */
export function frozenStepsCheck(files: Files, current: Files): void {
  const path = "prompts/context-policy.json";
  if (!(path in files)) return;
  const cand = JSON.parse(files[path]) as Record<string, unknown>;
  const champ = current[path] ? (JSON.parse(current[path]) as Record<string, unknown>) : {};
  if (champ.maxAgentSteps !== undefined && cand.maxAgentSteps !== champ.maxAgentSteps) {
    throw new Error(`harness fairness violation: maxAgentSteps is frozen at ${String(champ.maxAgentSteps)} by the lineage config`);
  }
}

interface OldDomain {
  validateFiles(files: Files): void;
  applyNotes: string;
}

export default async function enderPack(): Promise<Pack> {
  const cfg = configFromEnv();
  // Reuse site-ems-ui's own static fairness validators (same code the old path runs).
  type Registry = { getDomain(name: string): OldDomain };
  const old: Registry | null = await import(pathToFileURL(join(cfg.run, "hegemon/dist/domains/registry.js")).href).then(
    (m: unknown) => m as Registry,
    () => null,
  );
  const validator = (name: string) => (files: Files) => {
    if (!old) throw new Error(`${name} fairness validators come from site-ems-ui hegemon/dist; build it at ${cfg.run}`);
    old.getDomain(name).validateFiles(files);
  };
  const notes = (name: string) => old?.getDomain(name).applyNotes;
  const plantAgent = join(cfg.run, "plant-agent");
  const gatedElsewhere = "its reference-run / requirements / byte-equivalence gates still run in site-ems-ui (`hegemon stack-propose --apply`)";
  const skill = (name: string) => join(HERE, "domains", name, "SKILL.md");
  const domains: Domain[] = [
    {
      name: "harness",
      kind: "student",
      skill: skill("harness"),
      root: plantAgent,
      artifacts: ["prompts/system-prompt.md", "prompts/default-task.md", "prompts/context-policy.json"],
      validate: (files, current) => {
        validator("harness")(files);
        frozenStepsCheck(files, current);
      },
      applyNotes: notes("harness"),
    },
    { name: "tools", kind: "instrument", skill: skill("tools"), root: join(cfg.run, "mcp-server"), artifacts: ["tool-descriptions.overlay.json"], validate: validator("tools"), applyNotes: notes("tools") },
    { name: "policy", kind: "instrument", skill: skill("policy"), root: plantAgent, artifacts: ["policy/dispatch-policy.json"], validate: validator("policy"), applyNotes: notes("policy") },
    {
      name: "simulation",
      kind: "instrument",
      skill: skill("simulation"),
      root: cfg.ssm,
      artifacts: ["backend/scoring/proposals/prop-*.toml"],
      additiveOnly: true,
      validate: validator("simulation"),
      applyNotes: notes("simulation"),
    },
    { name: "scoring", kind: "instrument", skill: skill("scoring"), root: cfg.ssm, artifacts: ["backend/scoring/weights.toml"], validate: validator("scoring"), proposeOnly: gatedElsewhere },
    { name: "exam-calibration", kind: "instrument", skill: skill("exam-calibration"), root: cfg.ssm, artifacts: ["backend/scoring/suite.toml"], validate: validator("exam-calibration"), proposeOnly: gatedElsewhere },
    {
      name: "promotion-policy",
      kind: "instrument",
      skill: skill("promotion-policy"),
      root: HERE,
      artifacts: ["promotion.json"],
      validate: (files) => {
        const p = JSON.parse(files["promotion.json"] ?? "{}") as Partial<PromotionRule>;
        if (!(Number(p.confidence) >= 0.8 && Number(p.confidence) < 1)) throw new Error("promotion-policy: confidence must stay in [0.8, 1)");
        if (!(Number(p.resamples) >= 1000)) throw new Error("promotion-policy: resamples must be >= 1000");
        if (!(Number(p.guardTol) >= 0 && Number(p.guardTol) <= 0.05)) throw new Error("promotion-policy: guardTol must stay in [0, 0.05]");
        if (p.dropTol !== undefined && !(p.dropTol >= 0.1 && p.dropTol <= 0.5)) throw new Error("promotion-policy: dropTol must stay in [0.1, 0.5]");
      },
      applyNotes: "read at pack load; applies to the next lineage (the exam digest changes)",
    },
  ];
  const exam = json<{ dev: string[]; guard: string[]; reps: number }>(join(HERE, "exam.json"));
  const promotion = json<Partial<PromotionRule>>(join(HERE, "promotion.json"));
  return {
    name: "ender",
    dir: HERE,
    domains,
    exam: { dev: exam.dev, guard: exam.guard, heldout: cfg.sealed, reps: exam.reps },
    promotion,
    objective: readFileSync(join(HERE, "OBJECTIVE.md"), "utf8"),
    frozen: [
      join(cfg.ssm, "backend/app/manager/judge.py"),
      join(cfg.ssm, "backend/app/manager/suite.py"),
      join(cfg.ssm, "backend/app/manager/truth.py"),
      join(cfg.ssm, "backend/scoring/robustness.toml"),
      join(plantAgent, "src/guardrails.ts"),
      join(cfg.run, "hegemon/config/rubric-panel/FROZEN.json"),
      join(cfg.run, "hegemon/config/rubric-panel/rubric.json"),
      join(cfg.run, "hegemon/config/rubric-panel/judges.json"),
      join(cfg.run, "hegemon/config/rubric-panel/judge-system.md"),
      cfg.best,
    ],
    evaluate: (req) => evaluateEnder(req, cfg),
    dossier: (ctx) => enderDossier(ctx, cfg),
    lint: (candidate, champion, domain) => (domain.name === "harness" ? examTextLint(candidate, champion) : []),
  };
}
