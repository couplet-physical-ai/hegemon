import { describe, expect, it } from "vitest";
import type { RunScore } from "../core/pack.ts";
import { compare, DEFAULT_PROMOTION, guardGate, objective, scoreMean, seededRandom, selectionGate } from "../core/stats.ts";

const run = (scenarioId: string, rep: number, score: number, categories?: Record<string, number>): RunScore => ({
  scenarioId,
  rep,
  runId: `${scenarioId}-${rep}`,
  score,
  valid: true,
  ...(categories ? { categories } : {}),
});

const rule = { ...DEFAULT_PROMOTION, resamples: 2000, dropTol: 0.25, scoreTol: 0.01 };

describe("objective and means", () => {
  it("caps each category before averaging, and averages scenario means for the score", () => {
    const runs = [run("a", 1, 1, { x: 10, y: 6 }), run("a", 2, 0.5, { x: 10, y: 8 }), run("b", 1, 0, { x: 8, y: 7 })];
    expect(objective(runs, 9.5)).toBeCloseTo((28 / 3 + 7) / 2, 6);
    expect(objective(runs, 9)).toBeCloseTo((9 + 7) / 2, 6);
    expect(scoreMean(runs)).toBeCloseTo((0.75 + 0) / 2, 6);
    expect(objective([run("a", 1, 0.4), run("a", 2, 0.6)])).toBeCloseTo(0.5, 6);
  });

  it("seeded random is deterministic per key", () => {
    const a = seededRandom("k");
    const b = seededRandom("k");
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(seededRandom("other")()).not.toBe(seededRandom("k")());
  });
});

describe("the paired bootstrap gate", () => {
  const champ = ["s1", "s2", "s3", "s4"].flatMap((s, i) => [1, 2, 3].map((r) => run(s, r, 0.9, { comm: 7 + (r % 2) * 0.2 + i * 0.1, safety: 9.4 })));

  it("passes a consistent gain and is deterministic", () => {
    const cand = champ.map((r) => ({ ...r, categories: { comm: (r.categories?.comm ?? 0) + 1, safety: 9.4 } }));
    const a = compare(cand, champ, rule);
    expect(a.objective.delta).toBeCloseTo(0.5, 6);
    expect(a.objective.lower).toBeGreaterThan(0);
    expect(selectionGate(a, rule).passed).toBe(true);
    expect(compare(cand, champ, rule)).toEqual(a);
  });

  it("rejects noise, a category drop beyond tolerance, and a score regression", () => {
    const noisy = champ.map((r, i) => ({ ...r, categories: { comm: (r.categories?.comm ?? 0) + (i % 2 ? 0.6 : -0.55), safety: 9.4 } }));
    expect(selectionGate(compare(noisy, champ, rule), rule).passed).toBe(false);
    const trade = champ.map((r) => ({ ...r, categories: { comm: (r.categories?.comm ?? 0) + 1.5, safety: 8.9 } }));
    const t = selectionGate(compare(trade, champ, rule), rule);
    expect(t.passed).toBe(false);
    expect(t.reasons.join()).toMatch(/safety fell/);
    const worse = champ.map((r) => ({ ...r, score: 0.85, categories: { comm: (r.categories?.comm ?? 0) + 1, safety: 9.4 } }));
    expect(selectionGate(compare(worse, champ, rule), rule).reasons.join()).toMatch(/dev score/);
  });

  it("guard gate holds the line against the gen-0 incumbent", () => {
    expect(guardGate(0.97, 0.98, rule).passed).toBe(true);
    expect(guardGate(0.95, 0.98, rule).passed).toBe(false);
  });

  it("refuses arms with no shared scenario", () => {
    expect(() => compare([run("a", 1, 1)], [run("b", 1, 1)], rule)).toThrow(/share no scored scenario/);
  });
});
