/** A toy pack for the core tests: one JSON knob, a deterministic evaluator. */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DraftedCandidate, Pack, RunScore } from "../core/pack.ts";

export interface ToyPack extends Pack {
  root: string;
  calls: { tag: string; split: string; scenarios: string[] }[];
}

/** score = 1 - |x - 7| / 10 per run, plus a small deterministic per-run wobble. */
export async function toyPack(options: { x?: number; categories?: boolean } = {}): Promise<ToyPack> {
  const root = await mkdtemp(join(tmpdir(), "hegemon-toy-"));
  await mkdir(join(root, "knob"), { recursive: true });
  await mkdir(join(root, "bench"), { recursive: true });
  await writeFile(join(root, "knob/config.json"), `${JSON.stringify({ x: options.x ?? 2 })}\n`);
  await writeFile(join(root, "bench/base.toml"), "name = 'base'\n");
  await writeFile(join(root, "SKILL.md"), "# toy skill\nMove x toward what scores well.\n");
  const calls: ToyPack["calls"] = [];
  const pack: ToyPack = {
    name: "toy",
    dir: root,
    root,
    calls,
    domains: [
      { name: "knob", kind: "student", skill: join(root, "SKILL.md"), root: join(root, "knob"), artifacts: ["config.json"] },
      { name: "bench", kind: "instrument", skill: join(root, "SKILL.md"), root: join(root, "bench"), artifacts: ["prop-*.toml"], additiveOnly: true },
    ],
    exam: { dev: ["dev-a", "dev-b"], guard: ["guard-a"], heldout: ["sealed-zz"], reps: 3 },
    promotion: { resamples: 500, dropTol: 0.5 },
    async evaluate(req) {
      calls.push({ tag: req.tag, split: req.split, scenarios: req.scenarios });
      const x = (JSON.parse(req.candidate.files["config.json"]) as { x: number }).x;
      const runs: RunScore[] = [];
      for (const s of req.scenarios) {
        for (let rep = 1; rep <= req.reps; rep += 1) {
          const wobble = ((s.length * 7 + rep * 13) % 5) / 500;
          const score = Math.max(0, 1 - Math.abs(x - 7) / 10) - wobble;
          runs.push({
            scenarioId: s,
            rep,
            runId: `${req.tag}-${s}-r${rep}`,
            score,
            valid: true,
            metrics: { usd: 0.01 },
            ...(options.categories ? { categories: { a: 10 * score, b: 9 - wobble } } : {}),
          });
        }
      }
      return runs;
    },
    scriptedDraft(_domain, champion, count): DraftedCandidate[] {
      const x = (JSON.parse(champion["config.json"]) as { x: number }).x;
      return [
        { label: "toward-seven", rationale: "dev scores fall with distance from the optimum", files: { "config.json": `${JSON.stringify({ x: x + 4 })}\n` } },
        { label: "away", rationale: "control", files: { "config.json": `${JSON.stringify({ x: x - 1 })}\n` } },
      ].slice(0, count);
    },
  };
  return pack;
}
