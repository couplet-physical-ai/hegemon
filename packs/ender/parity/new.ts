/** New path: packs/ender evaluate() on the same candidate/scenario (run by parity.sh). */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { objective, scoreMean } from "../../../core/stats.ts";
import { configFromEnv, evaluateEnder } from "../evaluate.ts";

const [scenario, candDir, candId, runDir] = process.argv.slice(2);
const cfg = { ...configFromEnv(), panelOut: process.env.PANEL_FIXTURE ?? "", skipLanesUp: true, laneRetryMs: 0, panelRetryMs: 0 };
const files: Record<string, string> = {};
for (const rel of ["prompts/system-prompt.md", "prompts/default-task.md", "prompts/context-policy.json"]) files[rel] = await readFile(join(candDir, rel), "utf8");
const domain = { name: "harness", kind: "student" as const, skill: "", root: "", artifacts: Object.keys(files) };
const runs = await evaluateEnder(
  { domain, candidate: { id: candId, label: "parity", dir: candDir, files }, split: "dev", scenarios: [scenario], reps: 3, tag: `g1-${candId}-dev`, runDir },
  cfg,
);
const out = runs.map((r) => ({ scenarioId: r.scenarioId, rep: r.rep, runId: r.runId, score: r.score, categories: r.categories }));
const { cap } = JSON.parse(await readFile(join(import.meta.dirname, "..", "promotion.json"), "utf8")) as { cap: number };
console.log(JSON.stringify({ runs: out, objective: Math.round(objective(runs, cap) * 1e6) / 1e6, score: scoreMean(runs) }));
