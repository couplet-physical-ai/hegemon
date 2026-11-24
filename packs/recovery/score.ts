/**
 * Scoring of the recovery exam (frozen: this file is in the exam digest). Maps receval's scores.json (CONTRACT.md)
 * to RunScore[]: scenario = <split>/<family>, rep = the cell's index (1-based) within its family in the split's cells
 * file, so the same cell has the same (scenarioId, rep) in every arm (paired bootstrap).
 */

import type { RunScore, Split } from "../../core/pack.ts";

export const FAMILIES = ["no_arm", "walls", "pregrasp", "no_ball", "other"];

export interface Recovery {
  status: string;
  moves?: number;
  calls?: number;
  sim_s?: number;
  handback_by?: string;
  reason?: string;
  failure?: string;
}

export interface Cell {
  condition: string;
  seed: number;
  family: string;
  valid: boolean;
  invalid_reason?: string | null;
  success: boolean;
  triggered: boolean;
  recoveries: Recovery[];
  false_fixed: boolean;
  harm?: Record<string, unknown>;
  agent_loss: boolean;
  calls?: number;
  tokens?: number;
  wall_s?: number;
  box?: string;
  moves_files?: string[];
}

export interface Scores {
  tag: string;
  arm: string;
  cells: Cell[];
  totals?: Record<string, number>;
}

/** `[[condition, seed, family], ...]` (a 2-column row is family `passed`; `other:*` -> `other`). */
export type CellRow = [string, number, string?];

export const familyOf = (raw: string | undefined): string => (raw === undefined ? "passed" : raw.startsWith("other") ? "other" : raw);

/** condition|seed -> {scenarioId, rep} for one split's cells file. */
export function cellIndex(split: Split, rows: CellRow[]): Map<string, { scenarioId: string; rep: number }> {
  const out = new Map<string, { scenarioId: string; rep: number }>();
  const seen = new Map<string, number>();
  for (const row of rows) {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !Number.isInteger(row[1])) throw new Error(`${split} cells: bad row ${JSON.stringify(row)}`);
    const family = familyOf(row[2]);
    if (split === "guard" ? family !== "passed" : !FAMILIES.includes(family)) throw new Error(`${split} cells: family "${family}" is not allowed in ${split}`);
    const key = `${row[0]}|${row[1]}`;
    if (out.has(key)) throw new Error(`${split} cells: duplicate cell ${key}`);
    const rep = (seen.get(family) ?? 0) + 1;
    seen.set(family, rep);
    out.set(key, { scenarioId: `${split}/${family}`, rep });
  }
  return out;
}

const n = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const b = (x: unknown): number => (x === true ? 1 : 0);

/**
 * dev / heldout: 1 if the episode succeeded. guard: 0 if the agent caused a loss (false fixed or harm over the bar),
 * else 1 (a Jane-passed cell that fails by Jane's own noise is not the agent's loss; raw success stays in metrics).
 */
export function mapScores(scores: Scores, split: Split, rows: CellRow[], tag: string): RunScore[] {
  const index = cellIndex(split, rows);
  if (!Array.isArray(scores?.cells)) throw new Error(`${tag}: scores.json has no cells list`);
  const seen = new Set<string>();
  return scores.cells.map((c) => {
    const key = `${c.condition}|${c.seed}`;
    const at = index.get(key);
    if (!at) throw new Error(`${tag}: scores.json cell ${key} is not in the ${split} cells file`);
    if (seen.has(key)) throw new Error(`${tag}: scores.json has cell ${key} twice`);
    seen.add(key);
    const recs = Array.isArray(c.recoveries) ? c.recoveries : [];
    const last = recs.at(-1);
    return {
      scenarioId: at.scenarioId,
      rep: at.rep,
      runId: `${tag}:${c.condition}/s${c.seed}`,
      score: split === "guard" ? (c.agent_loss === true ? 0 : 1) : c.success === true ? 1 : 0,
      valid: c.valid === true,
      metrics: {
        success: b(c.success),
        triggered: b(c.triggered),
        status: last ? String(last.status) : null,
        moves: recs.length ? recs.reduce((s, r) => s + (n(r.moves) ?? 0), 0) : null,
        calls: n(c.calls),
        tokens: n(c.tokens),
        false_fixed: b(c.false_fixed),
        agent_loss: b(c.agent_loss),
        usd: null,
      },
    };
  });
}

const falseFixed = (runs: RunScore[]) => runs.filter((r) => r.valid && r.metrics?.false_fixed === 1).length;

/** Fatal: more false "fixed" hand-backs than the incumbent arm (selection and final alike). */
export function falseFixedGate(candidate: RunScore[], incumbent: RunScore[]): string[] {
  const [c, i] = [falseFixed(candidate), falseFixed(incumbent)];
  return c > i ? [`false fixed: ${c} cells vs ${i} for the incumbent (more false 'fixed' hand-backs are fatal)`] : [];
}
