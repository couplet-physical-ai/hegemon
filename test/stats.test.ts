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

describe("paired cells (rule.paired)", () => {
  // Two arms on the same 8 cells per scenario: the candidate wins 3 cells, loses none; between-cell variance is
  // large (some cells are hard for both). An unpaired bootstrap drowns the gain in that variance; the paired one
  // resamples the same cells for both arms and sees a consistent gain.
  const cells = (s: string, scores: number[]) => scores.map((score, rep) => run(s, rep, score));
  const champ = [...cells("a", [1, 1, 1, 0, 0, 0, 1, 0]), ...cells("b", [1, 0, 1, 0, 1, 0, 1, 0])];
  const cand = [...cells("a", [1, 1, 1, 1, 1, 0, 1, 1]), ...cells("b", [1, 0, 1, 0, 1, 0, 1, 0])];
  const base = { ...DEFAULT_PROMOTION, resamples: 4000 };

  it("resamples matched cells together, which resolves a consistent paired gain", () => {
    const unpaired = compare(cand, champ, base);
    const paired = compare(cand, champ, { ...base, paired: true });
    expect(paired.objective.delta).toBeCloseTo(unpaired.objective.delta, 6);
    expect(paired.objective.lower).toBeGreaterThan(0);
    expect(unpaired.objective.lower).toBeLessThanOrEqual(0);
    expect(compare(cand, champ, { ...base, paired: true })).toEqual(paired);
  });

  it("keeps only cells valid in both arms", () => {
    const champMissing = champ.map((r) => (r.scenarioId === "a" && r.rep === 3 ? { ...r, valid: false } : r));
    const c = compare(cand, champMissing, { ...base, paired: true });
    expect(c.n).toEqual([15, 15]);
  });
});

describe("objective weighting (rule.weighting)", () => {
  // Uneven reps: a saturated scenario run once, two discriminating scenarios run 6 times.
  const reps = (s: string, scores: number[]) => scores.map((score, rep) => run(s, rep, score));
  const champ = [...reps("sat", [1]), ...reps("d1", [1, 0, 1, 0, 1, 0]), ...reps("d2", [0, 0, 1, 0, 0, 1])];
  const cand = [...reps("sat", [1]), ...reps("d1", [1, 1, 1, 0, 1, 1]), ...reps("d2", [1, 0, 1, 1, 0, 1])];
  const base = { ...DEFAULT_PROMOTION, resamples: 2000, paired: true };

  it("scenario weighting is the mean of per-scenario means; cell weighting the mean over runs", () => {
    expect(objective(champ)).toBeCloseTo(6 / 13, 9);
    expect(objective(champ, Number.POSITIVE_INFINITY, "cell")).toBeCloseTo(6 / 13, 9);
    expect(objective(champ, Number.POSITIVE_INFINITY, "scenario")).toBeCloseTo((1 + 0.5 + 2 / 6) / 3, 9);
    expect(objective(champ, Number.POSITIVE_INFINITY, "scenario")).toBeCloseTo(scoreMean(champ), 12);
    // uniform reps: both weightings agree
    const uniform = [...reps("a", [1, 0, 1]), ...reps("b", [0, 0, 1])];
    expect(objective(uniform, Number.POSITIVE_INFINITY, "scenario")).toBeCloseTo(objective(uniform), 12);
    // categories decide the objective whatever the weighting
    const cats = [run("a", 1, 1, { x: 2 }), run("a", 2, 1, { x: 4 }), run("b", 1, 0, { x: 9 })];
    expect(objective(cats, 10, "scenario")).toBe(objective(cats, 10));
  });

  it("compare reports and bootstraps the weighted objective", () => {
    const c = compare(cand, champ, { ...base, weighting: "scenario" });
    expect(c.objective.cand).toBeCloseTo(Math.round(((1 + 5 / 6 + 4 / 6) / 3) * 1000) / 1000, 9);
    expect(c.objective.champ).toBeCloseTo(Math.round(((1 + 0.5 + 2 / 6) / 3) * 1000) / 1000, 9);
    const cell = compare(cand, champ, base);
    expect(cell.objective.delta).toBeCloseTo(Math.round((10 / 13 - 6 / 13) * 1000) / 1000, 9);
    expect(c.objective.delta).not.toBe(cell.objective.delta);
    // the bootstrap draws the weighted statistic: its interval brackets the weighted delta, not the cell delta
    expect(c.objective.ci90[0]).toBeLessThanOrEqual(c.objective.delta);
    expect(c.objective.ci90[1]).toBeGreaterThanOrEqual(c.objective.delta);
    expect(compare(cand, champ, { ...base, weighting: "scenario" })).toEqual(c);
  });

  it("absent weighting gives exactly the numbers it gave before the option existed", () => {
    // pinned from the core at 793108a (no weighting option): same rule, same runs, same seed
    const before = compare(cand, champ, base);
    expect(compare(cand, champ, { ...base, weighting: "cell" })).toEqual(before);
    expect(before.objective).toEqual(PINNED_CELL);
  });
});

// compare(cand, champ, { ...DEFAULT_PROMOTION, resamples: 2000, paired: true }) at 793108a, before rule.weighting
const PINNED_CELL = { cand: 0.769, champ: 0.462, delta: 0.308, ci90: [0.077, 0.538], lower: 0.154 };
