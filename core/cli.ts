#!/usr/bin/env node
/**
 * hegemon CLI. Runs TypeScript directly (Node >= 22.18 strips types).
 *
 *   node core/cli.ts domains --pack packs/dodo
 *   node core/cli.ts run     --pack packs/dodo --domain entropy --out .runs/dodo-1 [--generations 1] [--candidates 2]
 *                            [--drafter bedrock|scripted] [--model ID] [--effort high] [--screen CMD] [--max-usd N] [--bar N]
 *   node core/cli.ts final   --pack P --domain D --out RUN [--adopt-guard-tol N]
 *   node core/cli.ts propose --pack P --domain D --out RUN [--candidates K] [--drafter ...] [--evidence FILE]
 *   node core/cli.ts apply   --pack P --domain D --out RUN --from DIR --rationale TEXT
 *   node core/cli.ts revert  CHANGE_ID --pack P --out RUN
 *   node core/cli.ts ledger  --out RUN
 *   node core/cli.ts spend   --out RUN
 */

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { applyChange, revertChange } from "./change.ts";
import { bedrockModel, DEFAULT_EFFORT, DEFAULT_MODEL_ID, scriptedModel, type Effort, type ModelRequest } from "./drafter.ts";
import { examDigest, loadDomainFiles } from "./fairness.ts";
import { readLedger, renderLedger } from "./ledger.ts";
import { climb, finalPass, loadState, makeContext, propose, type Context } from "./loop.ts";
import type { Domain, Files, Pack } from "./pack.ts";
import { commandScreen } from "./screen.ts";
import { appendSpend, spendTotal, TokenLedger } from "./spend.ts";

const argv = process.argv.slice(2);
const command = argv[0];
const flag = (name: string, fallback?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const need = (name: string): string => {
  const v = flag(name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
};

export async function loadPack(dir: string): Promise<Pack> {
  const mod = (await import(pathToFileURL(join(resolve(dir), "pack.ts")).href)) as { default: () => Pack | Promise<Pack> };
  return mod.default();
}

/** The drafter for one call; spend is appended to the run's ledger after each call. */
function model(ctx: Context, generationLabel: () => string): ModelRequest {
  if (flag("drafter", "bedrock") === "scripted") {
    return async (system, user) => {
      const n = Number(/Generation (\d+)/.exec(user)?.[1] ?? 0);
      const count = Number(/exactly (\d+) candidate/.exec(system + user)?.[1] ?? 1);
      if (!ctx.pack.scriptedDraft) throw new Error(`pack ${ctx.pack.name} has no scriptedDraft; use --drafter bedrock`);
      return scriptedModel(ctx.pack.scriptedDraft(ctx.domain, await loadDomainFiles(ctx.domain), count, n))(system, user);
    };
  }
  const ledger = new TokenLedger();
  const request = bedrockModel({ modelId: flag("model", DEFAULT_MODEL_ID), effort: flag("effort", DEFAULT_EFFORT) as Effort, ledger });
  return async (system, user) => {
    const before = ledger.summary().estimatedCostUsd ?? 0;
    try {
      return await request(system, user);
    } finally {
      const after = ledger.summary().estimatedCostUsd;
      await appendSpend(ctx.runDir, { what: `draft ${generationLabel()}`, phase: "drafter", usd: after === null ? null : after - before });
    }
  };
}

function describe(domain: Domain): string {
  return `  ${domain.name.padEnd(18)} ${domain.kind.padEnd(10)} ${domain.additiveOnly ? "additive " : ""}${domain.artifacts.join(", ")}`;
}

async function main(): Promise<void> {
  if (command === "ledger") {
    console.log(renderLedger(await readLedger(resolve(need("out")))));
    return;
  }
  if (command === "spend") {
    console.log(JSON.stringify(await spendTotal(resolve(need("out"))), null, 1));
    return;
  }
  const pack = await loadPack(need("pack"));
  if (command === "domains") {
    console.log(`pack ${pack.name}: exam ${await examDigest(pack)} (dev ${pack.exam.dev.length}, guard ${pack.exam.guard.length}, held-out ${pack.exam.heldout.length}, reps ${pack.exam.reps})`);
    for (const d of pack.domains) console.log(describe(d));
    return;
  }
  const runDir = resolve(need("out"));
  if (command === "revert") {
    const record = await revertChange({ runDir, pack, changeId: argv[1] });
    console.log(`reverted ${record.id}`);
    return;
  }
  const ctx = makeContext(pack, need("domain"), runDir);
  if (command === "run") {
    const screenCmd = flag("screen");
    const why = await climb(ctx, {
      generations: Number(flag("generations", "1")),
      count: Number(flag("candidates", "2")),
      model: model(ctx, () => "gen"),
      screen: screenCmd ? commandScreen(screenCmd, ctx.domain, runDir) : ctx.pack.screen?.bind(ctx.pack),
      maxUsd: flag("max-usd") ? Number(flag("max-usd")) : undefined,
      bar: flag("bar") ? Number(flag("bar")) : undefined,
    });
    const state = await loadState(ctx);
    console.log(JSON.stringify({ stopped: why, gen: state?.gen, champion: state?.champion.id, promotions: state?.promotions, spend: await spendTotal(runDir) }, null, 1));
    return;
  }
  if (command === "final") {
    const tol = flag("adopt-guard-tol");
    console.log(JSON.stringify(await finalPass(ctx, tol ? Number(tol) : undefined), null, 1));
    return;
  }
  if (command === "propose") {
    const evidence = flag("evidence");
    const proposals = await propose(ctx, {
      count: Number(flag("candidates", "1")),
      model: model(ctx, () => "proposal"),
      evidence: evidence ? await readFile(evidence, "utf8") : undefined,
    });
    for (const p of proposals) console.log(`${p.id}\t${p.label}\t${p.dir}`);
    return;
  }
  if (command === "apply") {
    const from = resolve(need("from"));
    const meta = JSON.parse(await readFile(join(from, "candidate.json"), "utf8")) as { changed?: string[] };
    const files: Files = {};
    const current = await loadDomainFiles(ctx.domain);
    for (const relative of meta.changed ?? ctx.domain.artifacts.filter((a) => !a.includes("*"))) {
      const content = await readFile(join(from, relative), "utf8");
      if (current[relative] !== content) files[relative] = content;
    }
    const record = await applyChange({ runDir, pack, domain: ctx.domain, files, rationale: need("rationale") });
    console.log(`applied ${record.id} (exam ${record.examDigestBefore} -> ${record.examDigestAfter})`);
    return;
  }
  throw new Error(`unknown command "${command ?? ""}" (domains, run, final, propose, apply, revert, ledger, spend)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    process.stderr.write(`hegemon: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
