/**
 * Ender evaluator: LOCAL lanes (lanes-local docker via run-command-center's
 * lanes-ender-eval.mjs) + the frozen rubric panel. A TypeScript port of
 * lineage 21's climb.py evaluate() + panel_score(), driving the same
 * batch.sh/lanes.sh and the same panel CLI, so a candidate/scenario produces
 * the same evaluation request and score as the old path (see parity/).
 *
 * Never the AgentCore cloud runtime.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvaluateRequest, RunScore } from "../../core/pack.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const H = (p: string) => p.replace(/^~(?=\/)/, process.env.HOME ?? "~");

export interface EnderConfig {
  /** site-ems-ui launch worktree: plant-agent, mcp-server, hegemon/dist (panel). */
  run: string;
  /** site-simulator-manager checkout (robustness.toml for the panel). */
  ssm: string;
  /** Shared panel out dir (one leaderboard for every candidate). */
  panelOut: string;
  /** best.json: best-known lane composite per scenario (the panel's Outcome). */
  best: string;
  lineage: number;
  /** Sealed ids (held-out + confirmation): the panel refuses them without --allow-holdout. */
  sealed: string[];
  panelConcurrency: number;
  laneAttempts: number;
  panelTries: number;
  laneRetryMs: number;
  panelRetryMs: number;
  /** Lanes already up by other means (fake lanes, parity dry run): skip lanes.sh up. */
  skipLanesUp: boolean;
  /** Extra env for batch.sh / lanes.sh (ENDER_* knobs, lane login). */
  env: Record<string, string>;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): EnderConfig {
  const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    run: H(env.ENDER_RUN ?? "~/exowatt/wt/ems-l21-run"),
    ssm: H(env.ENDER_SSM ?? "~/exowatt/wt/ssm-l19"),
    panelOut: H(env.ENDER_PANEL_OUT ?? "~/exowatt/_scratch/judge-panel/calib"),
    // Not in the repo: it names the sealed held-out scenarios. Operator-supplied, like heldout.env.
    best: H(env.ENDER_BEST ?? "~/exowatt/_scratch/lineage-21/best.json"),
    lineage: Number(env.ENDER_LINEAGE ?? 21),
    sealed: list(env.HEGEMON_HOLDOUT_SCENARIOS),
    panelConcurrency: Number(env.ENDER_PANEL_CONCURRENCY ?? 8),
    laneAttempts: Number(env.ENDER_LANE_ATTEMPTS ?? 4),
    panelTries: Number(env.ENDER_PANEL_TRIES ?? 3),
    laneRetryMs: Number(env.ENDER_LANE_RETRY_MS ?? 60_000),
    panelRetryMs: Number(env.ENDER_PANEL_RETRY_MS ?? 120_000),
    skipLanesUp: env.ENDER_SKIP_LANES_UP === "1",
    env: Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith("ENDER_") && v !== undefined)) as Record<string, string>,
  };
}

export interface LaneRow {
  scenario: string;
  rep: number;
  composite: number | null;
  valid: boolean;
  runId: string;
  usd?: number;
  [key: string]: unknown;
}

export interface PanelRow {
  runId: string;
  scenarioId: string;
  composite: number;
  min: Record<string, number>;
  judges: Record<string, Record<string, number>>;
  why?: Record<string, Record<string, string>>;
}

function run(cmd: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string; input?: string; log?: string }): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", rejectRun);
    child.on("exit", async (code) => {
      if (options.log) await writeFile(options.log, stdout + stderr, { flag: "a" });
      resolveRun({ code, stdout });
    });
    child.stdin.end(options.input ?? "");
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** First valid row per scenario+rep of results/<tag>.jsonl (climb.py results()). */
export async function laneResults(work: string, tag: string): Promise<Map<string, LaneRow>> {
  const out = new Map<string, LaneRow>();
  const path = join(work, "results", `${tag}.jsonl`);
  if (!existsSync(path)) return out;
  for (const line of (await readFile(path, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as LaneRow;
    const key = `${row.scenario}\0${row.rep}`;
    if (row.valid === true && row.composite !== null && row.composite !== undefined && !out.has(key)) out.set(key, row);
  }
  return out;
}

/** The frozen panel's per-run scores (panel-runs.mjs: aggregateRun, min over the judges that answered). */
export async function panelRows(cfg: EnderConfig, ids: string[], why = false): Promise<Map<string, PanelRow>> {
  const out = new Map<string, PanelRow>();
  if (ids.length === 0) return out;
  const result = await run("node", [join(HERE, "panel", "panel-runs.mjs"), "--run", cfg.run, "--out", cfg.panelOut, ...(why ? ["--why"] : [])], {
    env: process.env,
    input: ids.join("\n"),
  });
  if (result.code !== 0) throw new Error(`panel-runs.mjs exited ${String(result.code)}`);
  for (const line of result.stdout.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as PanelRow & { pending?: boolean };
    if (!row.pending) out.set(row.runId, row);
  }
  return out;
}

async function panelSpend(cfg: EnderConfig, ids: Set<string>, since: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const frozen = JSON.parse(await readFile(join(cfg.run, "hegemon/config/rubric-panel/FROZEN.json"), "utf8")) as { digest: string };
  const path = join(cfg.panelOut, frozen.digest.slice(0, 12), "spend.jsonl");
  if (!existsSync(path)) return out;
  for (const line of (await readFile(path, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as { at?: string; runId?: string; usd?: number };
    if (r.runId && ids.has(r.runId) && (r.at ?? "") >= since) out.set(r.runId, (out.get(r.runId) ?? 0) + (r.usd ?? 0));
  }
  return out;
}

export async function evaluateEnder(req: EvaluateRequest, cfg: EnderConfig): Promise<RunScore[]> {
  const started = new Date().toISOString();
  const work = join(req.runDir, "ender");
  const label = `l${cfg.lineage}`;
  const tag = `${label}-${req.tag}`;
  for (const d of ["gate", "logs", "panel", "results"]) await mkdir(join(work, d), { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, ...cfg.env, ENDER_WORK: work, ENDER_RUN: cfg.run, ENDER_LINEAGE: String(cfg.lineage) };
  const gateDir = env.ENDER_GATE ?? join(work, "gate-out");
  // 1. lanes: scenarios x reps through batch.sh, resumable, up to laneAttempts passes
  const jobs = join(work, "gate", `${tag}.jobs`);
  await writeFile(jobs, req.scenarios.flatMap((s) => Array.from({ length: req.reps }, (_, i) => `${s} ${i + 1}\n`)).join(""));
  const want = req.scenarios.length * req.reps;
  for (let attempt = 1; attempt <= cfg.laneAttempts; attempt += 1) {
    if (existsSync(join(work, "STOP"))) throw new Error(`STOP file in ${work}`);
    if ((await laneResults(work, tag)).size >= want) break;
    if (!cfg.skipLanesUp) {
      const up = await run("bash", [join(HERE, "lanes", "lanes.sh"), "up"], { env, log: join(work, "logs", "lanes-up.out") });
      if (up.code !== 0) throw new Error("lanes UP failed twice (lanes.sh up)");
    }
    await run("bash", [join(HERE, "lanes", "batch.sh"), tag, jobs, req.candidate.dir, req.candidate.id], { env, log: join(work, "logs", `${tag}.batch.out`) });
    if ((await laneResults(work, tag)).size < want && attempt < cfg.laneAttempts) await sleep(cfg.laneRetryMs);
  }
  const rows = await laneResults(work, tag);
  if (rows.size < want) throw new Error(`${tag}: ${want - rows.size} lane run(s) still missing after ${cfg.laneAttempts} attempts`);
  // 2. panel: score these runs under the candidate's label, then read the frozen panel's per-run rows
  const panelLabel = `${label}-${req.candidate.id}`;
  const manifest = join(work, "panel", `${panelLabel}.${req.split}.manifest.jsonl`);
  await writeFile(manifest, [...rows.values()].map((r) => `${JSON.stringify({ trace: join(gateDir, "runs", `${r.runId}.jsonl`), candidate: panelLabel, set: req.split })}\n`).join(""));
  const panelEnv = { ...process.env, ...(cfg.sealed.length ? { HEGEMON_HOLDOUT_SCENARIOS: cfg.sealed.join(",") } : {}) };
  const ids = [...rows.values()].map((r) => r.runId);
  let prows = new Map<string, PanelRow>();
  for (let attempt = 1; attempt <= cfg.panelTries; attempt += 1) {
    await run(
      "node",
      [
        join(cfg.run, "hegemon/dist/rubric-panel-cli.js"), "score", "--out", cfg.panelOut, "--manifest", manifest,
        "--scenarios", join(cfg.ssm, "backend/scoring/robustness.toml"), "--best", cfg.best, "--concurrency", String(cfg.panelConcurrency),
        ...(req.split === "heldout" ? ["--allow-holdout"] : []),
      ],
      { env: panelEnv, log: join(work, "logs", "panel.out") },
    );
    prows = await panelRows(cfg, ids);
    if (ids.every((id) => prows.has(id))) break;
    if (attempt < cfg.panelTries) await sleep(cfg.panelRetryMs);
  }
  const judged = await panelSpend(cfg, new Set(ids), started);
  return [...rows.values()].map((row) => {
    const p = prows.get(row.runId);
    return {
      scenarioId: row.scenario,
      rep: row.rep,
      runId: row.runId,
      score: Number(row.composite),
      ...(p ? { categories: p.min } : {}),
      valid: p !== undefined,
      metrics: { usd: (row.usd ?? 0) + (judged.get(row.runId) ?? 0), laneUsd: row.usd ?? null, panelUsd: judged.get(row.runId) ?? 0 },
    };
  });
}
