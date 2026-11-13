/**
 * Spend: the drafter's own token ledger (from site-ems-ui hegemon/src/token-ledger.ts)
 * plus an append-only run spend file every phase writes to, so a lineage can
 * stop at a budget and report an honest total.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Bedrock on-demand list prices (USD per million tokens), matched by containment. */
const BEDROCK_USD_PER_MTOK: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5": { input: 3, output: 15 },
};

function pricingFor(modelId: string): { input: number; output: number } | null {
  for (const [name, pricing] of Object.entries(BEDROCK_USD_PER_MTOK)) if (modelId.includes(name)) return pricing;
  return null;
}

export interface TokenSpendEntry {
  ts: string;
  phase: "mutation" | "analysis";
  modelId: string;
  inputTokens: number;
  outputTokens: number;
}

export interface TokenSpendSummary {
  entries: TokenSpendEntry[];
  totalInputTokens: number;
  totalOutputTokens: number;
  /** tokens x list price; null when any entry's model has no known pricing. */
  estimatedCostUsd: number | null;
}

export class TokenLedger {
  private readonly entries: TokenSpendEntry[] = [];

  record(phase: TokenSpendEntry["phase"], modelId: string, input: number, output: number): void {
    this.entries.push({ ts: new Date().toISOString(), phase, modelId, inputTokens: input, outputTokens: output });
  }

  summary(): TokenSpendSummary {
    let cost: number | null = 0;
    for (const e of this.entries) {
      const p = pricingFor(e.modelId);
      if (!p) {
        cost = null;
        break;
      }
      cost += (e.inputTokens / 1e6) * p.input + (e.outputTokens / 1e6) * p.output;
    }
    return {
      entries: [...this.entries],
      totalInputTokens: this.entries.reduce((s, e) => s + e.inputTokens, 0),
      totalOutputTokens: this.entries.reduce((s, e) => s + e.outputTokens, 0),
      estimatedCostUsd: cost === null ? null : Math.round(cost * 10_000) / 10_000,
    };
  }
}

/** Records Converse usage, warning loudly when the response carried none
 * (a silent zero is how a broken path reports fake-free spend). */
export function recordConverseUsage(
  ledger: TokenLedger,
  phase: TokenSpendEntry["phase"],
  modelId: string,
  usage: { inputTokens?: number; outputTokens?: number } | undefined,
): void {
  if (usage?.inputTokens === undefined || usage.outputTokens === undefined) {
    process.stderr.write(`WARNING: ${modelId} response carried no token usage; recording zeros (spend undercounts).\n`);
  }
  ledger.record(phase, modelId, usage?.inputTokens ?? 0, usage?.outputTokens ?? 0);
}

export interface SpendRow {
  ts?: string;
  what: string;
  phase: "drafter" | "evaluate" | "other";
  usd: number | null;
}

export async function appendSpend(runDir: string, row: SpendRow): Promise<void> {
  await mkdir(runDir, { recursive: true });
  await appendFile(join(runDir, "spend.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
}

/** Total recorded spend; an unpriced row makes the total a lower bound (flagged). */
export async function spendTotal(runDir: string): Promise<{ usd: number; unpriced: number; byPhase: Record<string, number> }> {
  let raw = "";
  try {
    raw = await readFile(join(runDir, "spend.jsonl"), "utf8");
  } catch {
    // Nothing spent yet.
  }
  const out = { usd: 0, unpriced: 0, byPhase: {} as Record<string, number> };
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as SpendRow;
    if (row.usd === null) out.unpriced += 1;
    out.usd += row.usd ?? 0;
    out.byPhase[row.phase] = (out.byPhase[row.phase] ?? 0) + (row.usd ?? 0);
  }
  out.usd = Math.round(out.usd * 100) / 100;
  return out;
}
