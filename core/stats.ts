/**
 * Selection statistics: the paired (scenario-stratified) bootstrap gate that
 * lineage 21's climb.py ran, made domain-agnostic.
 *
 * Both arms run the same scenarios. Each resample redraws every scenario's
 * runs with replacement inside that scenario, per arm, and recomputes the
 * objective difference (candidate - champion). The candidate passes only if
 * the one-sided lower quantile (1 - confidence) is above 0.
 *
 * Objective: with per-category scores, the mean over categories of
 * min(category mean, cap) (raising a weak category counts, pushing a strong
 * one past the cap does not); without categories, the run-score mean
 * (rule.weighting "cell", the default) or the mean of per-scenario means
 * (rule.weighting "scenario": every scenario weighs the same whatever its reps).
 */

import { createHash } from "node:crypto";
import type { PromotionRule, RunScore } from "./pack.ts";

export const DEFAULT_PROMOTION: PromotionRule = {
  confidence: 0.9,
  resamples: 4000,
  seed: 7,
  guardTol: 0.02,
  plateau: 3,
};

/** Deterministic xorshift32 seeded from a string (from hegemon selection.ts). */
export function seededRandom(key: string): () => number {
  let state = createHash("sha256").update(key).digest().readUInt32LE(0) || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

export function categoryNames(runs: RunScore[]): string[] {
  return runs.length > 0 && runs[0].categories ? Object.keys(runs[0].categories) : [];
}

/** Category means over runs (pooled, as climb.py's cat_means). */
export function categoryMeans(runs: RunScore[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of categoryNames(runs)) out[c] = runs.reduce((sum, r) => sum + (r.categories?.[c] ?? 0), 0) / runs.length;
  return out;
}

/** Mean of per-scenario run-score means (climb.py's lane_mean). */
export function scoreMean(runs: RunScore[]): number {
  const by = new Map<string, number[]>();
  for (const r of runs) by.set(r.scenarioId, [...(by.get(r.scenarioId) ?? []), r.score]);
  if (by.size === 0) return Number.NaN;
  let sum = 0;
  for (const values of by.values()) sum += values.reduce((a, b) => a + b, 0) / values.length;
  return sum / by.size;
}

export type Weighting = NonNullable<PromotionRule["weighting"]>;

export function objective(runs: RunScore[], cap = Number.POSITIVE_INFINITY, weighting: Weighting = "cell"): number {
  const cats = categoryNames(runs);
  if (cats.length === 0) return weighting === "scenario" ? scoreMean(runs) : runs.reduce((sum, r) => sum + r.score, 0) / runs.length;
  const means = categoryMeans(runs);
  return cats.reduce((sum, c) => sum + Math.min(means[c], cap), 0) / cats.length;
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const quantile = (sorted: number[], p: number) => sorted[Math.floor(p * (sorted.length - 1))];

export interface Comparison {
  objective: { cand: number; champ: number; delta: number; ci90: [number, number]; lower: number };
  categories: Record<string, { cand: number; champ: number; delta: number }>;
  score: { cand: number; champ: number; delta: number };
  scenarios: string[];
  n: [number, number];
}

export function compare(cand: RunScore[], champ: RunScore[], rule: PromotionRule): Comparison {
  const group = (runs: RunScore[]) => {
    const by = new Map<string, RunScore[]>();
    for (const r of runs) by.set(r.scenarioId, [...(by.get(r.scenarioId) ?? []), r]);
    return by;
  };
  let cs = group(cand.filter((r) => r.valid));
  let hs = group(champ.filter((r) => r.valid));
  if (rule.paired) [cs, hs] = pairByRep(cs, hs);
  const scenarios = [...cs.keys()].filter((s) => hs.has(s)).sort();
  if (scenarios.length === 0) throw new Error("compare: the two arms share no scored scenario");
  const cap = rule.cap ?? Number.POSITIVE_INFINITY;
  const w: Weighting = rule.weighting ?? "cell";
  const random = seededRandom(`${rule.seed}:${scenarios.join(",")}`);
  const draw = (rows: RunScore[]) => rows.map(() => rows[Math.floor(random() * rows.length)]);
  const diffs: number[] = [];
  for (let i = 0; i < rule.resamples; i += 1) {
    let a: RunScore[];
    let b: RunScore[];
    if (rule.paired) {
      // Paired: one draw of cell indices per scenario, applied to both arms (cells matched by rep).
      a = [];
      b = [];
      for (const s of scenarios) {
        const ca = cs.get(s) ?? [];
        const cb = hs.get(s) ?? [];
        for (let j = 0; j < ca.length; j += 1) {
          const k = Math.floor(random() * ca.length);
          a.push(ca[k]);
          b.push(cb[k]);
        }
      }
    } else {
      a = scenarios.flatMap((s) => draw(cs.get(s) ?? []));
      b = scenarios.flatMap((s) => draw(hs.get(s) ?? []));
    }
    diffs.push(objective(a, cap, w) - objective(b, cap, w));
  }
  diffs.sort((x, y) => x - y);
  const a = scenarios.flatMap((s) => cs.get(s) ?? []);
  const b = scenarios.flatMap((s) => hs.get(s) ?? []);
  const ma = categoryMeans(a);
  const mb = categoryMeans(b);
  const categories: Comparison["categories"] = {};
  for (const c of Object.keys(ma)) categories[c] = { cand: r3(ma[c]), champ: r3(mb[c]), delta: r3(ma[c] - mb[c]) };
  return {
    objective: {
      cand: r3(objective(a, cap, w)),
      champ: r3(objective(b, cap, w)),
      delta: r3(objective(a, cap, w) - objective(b, cap, w)),
      ci90: [r3(quantile(diffs, 0.05)), r3(quantile(diffs, 0.95))],
      lower: r3(quantile(diffs, 1 - rule.confidence)),
    },
    categories,
    score: { cand: scoreMean(a), champ: scoreMean(b), delta: scoreMean(a) - scoreMean(b) },
    scenarios,
    n: [a.length, b.length],
  };
}

/**
 * Paired cells: keep only (scenario, rep) present and valid in both arms, sorted by rep, so index k of a
 * scenario is the same cell in both arms (one statistic over matched cells, the ADOPTION-RULE's pairing).
 */
export function pairByRep(
  cs: Map<string, RunScore[]>,
  hs: Map<string, RunScore[]>,
): [Map<string, RunScore[]>, Map<string, RunScore[]>] {
  const a = new Map<string, RunScore[]>();
  const b = new Map<string, RunScore[]>();
  for (const [s, rows] of cs) {
    const other = new Map((hs.get(s) ?? []).map((r) => [r.rep, r] as const));
    const mine = new Map(rows.map((r) => [r.rep, r] as const));
    const reps = [...mine.keys()].filter((k) => other.has(k)).sort((x, y) => x - y);
    if (reps.length === 0) continue;
    a.set(s, reps.map((k) => mine.get(k) as RunScore));
    b.set(s, reps.map((k) => other.get(k) as RunScore));
  }
  return [a, b];
}

export interface GateVerdict {
  passed: boolean;
  reasons: string[];
}

/** Selection gate on dev: significant objective gain, no category drop, no score regression. */
export function selectionGate(cmp: Comparison, rule: PromotionRule): GateVerdict {
  const reasons: string[] = [];
  if (!(cmp.objective.lower > 0)) reasons.push(`objective lower bound ${cmp.objective.lower} <= 0`);
  if (rule.dropTol !== undefined) {
    for (const [c, v] of Object.entries(cmp.categories)) {
      if (v.delta < -rule.dropTol) reasons.push(`${c} fell ${v.delta} (> ${rule.dropTol})`);
    }
  }
  if (rule.scoreTol !== undefined && cmp.score.cand < cmp.score.champ - rule.scoreTol) {
    reasons.push(`dev score ${cmp.score.cand.toFixed(4)} < champion ${cmp.score.champ.toFixed(4)} - ${rule.scoreTol}`);
  }
  return { passed: reasons.length === 0, reasons };
}

/** Guard gate: the guard run-score mean may not fall below the gen-0 incumbent's minus guardTol. */
export function guardGate(guard: number, incumbent: number, rule: PromotionRule): GateVerdict {
  const passed = guard >= incumbent - rule.guardTol;
  return { passed, reasons: passed ? [] : [`guard ${guard.toFixed(4)} < incumbent ${incumbent.toFixed(4)} - ${rule.guardTol}`] };
}
