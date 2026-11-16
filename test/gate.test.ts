/**
 * #emu-xd6: selection and `final`'s dev_gain use ONE test (the paired bootstrap's one-sided lower bound > 0), and
 * one-run cells (seed x condition, score 0/1) are bootstrapped over cells, paired. Plus per-domain overrides.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../core/drafter.ts";
import { climb, finalPass, makeContext } from "../core/loop.ts";
import type { Pack, RunScore } from "../core/pack.ts";
import { compare, DEFAULT_PROMOTION, selectionGate } from "../core/stats.ts";
import { toyPack } from "./toy-pack.ts";

const N = 84;
const cellsOf = (wins: number[], losses: number[], base: (i: number) => number) =>
  Array.from({ length: N }, (_, i) => (wins.includes(i) ? 1 : losses.includes(i) ? 0 : base(i)));
const runs = (scores: number[], tag: string): RunScore[] =>
  scores.map((score, i) => ({ scenarioId: `cell-${i}`, rep: 1, runId: `${tag}-${i}`, score, valid: true }));
const base = (i: number) => (i % 2 === 0 ? 1 : 0);
const range = (a: number, n: number) => Array.from({ length: n }, (_, k) => a + k);

/** Discordant cells (wins on odd = seed-0 cells, losses on even = seed-1 cells) whose bootstrap lands between the
 * old and the new test: two-sided CI90 lower (the 5 % quantile) <= 0 < one-sided 90 % lower (the 10 % quantile). */
function between(): { wins: number[]; losses: number[] } {
  const rule = { ...DEFAULT_PROMOTION };
  for (let w = 3; w <= 20; w += 1) {
    for (let l = 0; l <= 6; l += 1) {
      const wins = range(0, w).map((k) => 2 * k + 1);
      const losses = range(0, l).map((k) => 2 * k + 40);
      const cmp = compare(runs(cellsOf(wins, losses, base), "c"), runs(cellsOf([], [], base), "s"), rule);
      if (cmp.objective.ci90[0] <= 0 && cmp.objective.lower > 0) return { wins, losses };
    }
  }
  throw new Error("no discordance pattern lands between the two tests");
}

describe("the gain test on one-run cells", () => {
  it("bootstraps cells (paired): a one-cell gain does not pass, a large one does", () => {
    const rule = { ...DEFAULT_PROMOTION };
    const seed = runs(cellsOf([], [], base), "s");
    const one = compare(runs(cellsOf([1], [], base), "c"), seed, rule);
    expect(one.objective.delta).toBeCloseTo(1 / N, 3);
    expect(one.objective.lower).toBeLessThanOrEqual(0); // within-cell redraws had zero variance: lower == delta > 0
    expect(selectionGate(one, rule).passed).toBe(false);
    const many = compare(runs(cellsOf(range(0, 20).map((k) => 2 * k + 1), [], base), "c"), seed, rule);
    expect(many.objective.lower).toBeGreaterThan(0);
    expect(selectionGate(many, rule).passed).toBe(true);
  });

  it("final's dev_gain gives the selection gate's verdict (the old two-sided CI90 check refused this champion)", async () => {
    const { wins, losses } = between();
    const pack = await toyPack();
    const dev = range(0, N).map((i) => `cell-${i}`);
    pack.exam = { dev, guard: ["g-1", "g-2"], heldout: ["sealed-1", "sealed-2"], reps: 1 };
    pack.promotion = { guardTol: 0.1 };
    pack.evaluate = async (req) => {
      const champ = JSON.parse(req.candidate.files["config.json"]).x !== 2;
      const scores = req.split === "dev" ? cellsOf(champ ? wins : [], champ ? losses : [], base) : req.scenarios.map(() => 1);
      return req.scenarios.map((s, i) => ({ scenarioId: s, rep: 1, runId: `${req.tag}-${i}`, score: scores[i], valid: true }));
    };
    const runDir = await mkdtemp(join(tmpdir(), "hegemon-gate-"));
    const ctx = makeContext(pack, "knob", runDir, () => undefined);
    const model = scriptedModel(pack.scriptedDraft?.(ctx.domain, { "config.json": '{"x": 2}\n' }, 1, 1) ?? []);
    await climb(ctx, { generations: 1, count: 1, model });
    await writeFile(join(runDir, "ADOPTION-RULE.md"), "pre-registered\n");
    const result = await finalPass(ctx);
    const cmp = compare(runs(cellsOf(wins, losses, base), "c"), runs(cellsOf([], [], base), "s"), ctx.rule);
    expect(cmp.objective.ci90[0]).toBeLessThanOrEqual(0);
    expect(selectionGate(cmp, ctx.rule).passed).toBe(true);
    expect(result.criteria.dev_gain.pass).toBe(true);
    expect(result.criteria.dev_gain.detail).toMatch(/one-sided 90% lower bound/);
    expect(result.adopt).toBe(true);
  });
});

describe("domain overrides", () => {
  it("a domain's own exam, evaluator and final criteria replace the pack's for that domain only", async () => {
    const pack = await toyPack();
    const calls: string[] = [];
    const own: Partial<Pack> = {
      exam: { dev: ["own-a"], guard: ["own-g"], heldout: ["own-h"], reps: 1 },
      evaluate: async (req) => {
        calls.push(req.tag);
        return req.scenarios.map((s) => ({ scenarioId: s, rep: 1, runId: `${req.tag}-${s}`, score: 0.5, valid: true }));
      },
      finalCriteria: ({ champHeld, seedHeld }) => ({ own: { pass: champHeld.length === seedHeld.length, detail: "own rule" } }),
    };
    pack.domains.push({ ...pack.domains[0], name: "knob2", overrides: own });
    const ctx = makeContext(pack, "knob2", await mkdtemp(join(tmpdir(), "hegemon-own-")), () => undefined);
    expect(ctx.pack.exam.dev).toEqual(["own-a"]);
    expect(makeContext(pack, "knob", "/tmp/x", () => undefined).pack.exam.dev).toEqual(["dev-a", "dev-b"]);
    await climb(ctx, { generations: 0, count: 1, model: scriptedModel([]) });
    expect(calls).toEqual(["g0-dev", "g0-guard"]);
    await writeFile(join(ctx.runDir, "ADOPTION-RULE.md"), "pre-registered\n");
    const result = await finalPass(ctx);
    expect(result.criteria.own).toEqual({ pass: true, detail: "own rule" });
  });
});
