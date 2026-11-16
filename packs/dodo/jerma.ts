/**
 * The jerma domain of the dodo pack: Hegemon improves Jerma, our code-only robot policy (no LLM at run time;
 * code ids `brain` / ESV), on Felipe's cells in his harness (HEGEMON_PLAN.md). The artifact is a directory: a candidate
 * copy of the lab's `learning/arch/brain/`, of which the drafter edits `core.py`, `policy.py` and `hook.py`.
 *
 * - evaluate: `python -m learning.arch.brain.race bench` in the lab dir (CONTRACT.md "jerma"); the seed's held-out
 *   row is the pre-registered run (`race rows`, JERMA_SEED_VAL_RUNS), never re-run.
 * - lint (static, before any GPU; the drafter gets the problems to repair): no ground truth, no chaos plan / referee / harness internals, no network,
 *   no LLM client, no process spawn, no new bake-off seed numbers. The allowlist keeps edits inside the brain dir.
 * - screen: the brain's offline tests (`pytest learning/arch/brain/tests`) must pass on the candidate tree.
 * - finalCriteria: no suite (nominal / chaos v1 / chaos v2) drops more than 2 cells on held-out, paired cells.
 */

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { filesDigest } from "../../core/fairness.ts";
import type { CandidateRef, Domain, DraftedCandidate, EvaluateRequest, Exam, Files, Pack, RunScore } from "../../core/pack.ts";

export const BRAIN = "learning/arch/brain";
export const JERMA_ARTIFACTS = ["core.py", "policy.py", "hook.py"];
export const HOLDOUT_SUFFIX = "@holdout";
const SUITES = ["nominal", "chaos_v1", "chaos_v2"] as const;

export const JERMA_OBJECTIVE = `## Lineage objective (dodo / jerma)

Jerma picks the ball from the dish and places it in the alumina boat, with code only: no LLM, no network, at run
time. It competes with Felipe's Jane (Scripted + Jev, improved by Rooster: 93/105 on the validation cells; the scripted teacher 83/105).
A change earns its place by turning failed cells into successes on conditions it was not tuned on (the referee's
success on Felipe's cells), without breaking the cells that already work. Fix the failure, not the grade.`;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const suiteOf = (cond: string) => (cond === "nominal" ? "nominal" : cond.startsWith("v2:") ? "chaos_v2" : "chaos_v1");

// ---------------------------------------------------------------- exam

export interface JermaExam extends Exam {
  conditions: string[];
}

/** exam-jerma.json -> ids `<suite>/<condition>/<seed>`, held-out ids marked `@holdout`; Felipe's pools only. */
export function loadJermaExam(path: string): JermaExam {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Obj;
  const conds = raw.conditions;
  if (!Array.isArray(conds) || conds.length !== 21 || new Set(conds).size !== 21 || !conds.every((c) => typeof c === "string" && /^(nominal|v2:[a-z_]+|[a-z_]+)$/.test(c))) {
    throw new Error("exam-jerma.json: conditions must be the 21 distinct condition names");
  }
  if (raw.reps !== 1) throw new Error("exam-jerma.json: reps must be 1 (one run per cell)");
  const splits = raw.splits as Record<string, { seeds?: unknown }>;
  const seedsOf = (split: string, lo: number, hi: number): number[] => {
    const s = splits?.[split]?.seeds;
    if (!Array.isArray(s) || s.length === 0 || !s.every((x) => Number.isInteger(x) && x >= lo && x <= hi)) {
      throw new Error(`exam-jerma.json: splits.${split}.seeds must be seeds in ${lo}..${hi}`);
    }
    return s as number[];
  };
  const dev = seedsOf("dev", 940000, 940999);
  const guard = seedsOf("guard", 940000, 940999);
  const held = seedsOf("heldout", 930000, 930999);
  if (dev.some((s) => guard.includes(s))) throw new Error("exam-jerma.json: dev and guard seeds overlap");
  const ids = (seeds: number[], suffix = "") => seeds.flatMap((s) => (conds as string[]).map((c) => `${suiteOf(c)}/${c}/${s}${suffix}`));
  return { dev: ids(dev), guard: ids(guard), heldout: ids(held, HOLDOUT_SUFFIX), reps: 1, conditions: conds as string[] };
}

// ---------------------------------------------------------------- the static screen

/** [pattern, why]: what a Jerma candidate may never contain. */
export const FORBIDDEN: [RegExp, string][] = [
  [/\bbench\s*\.\s*world\b/, "reads bench.world (simulator ground truth)"],
  [/\bctx\s*\.\s*(?!t0\b)\w+/, "reads the harness ctx beyond ctx.t0 (ctx carries ground truth and the chaos plan)"],
  [/LAB_DEBUG_GT/, "reads LAB_DEBUG_GT (ground truth)"],
  [/\bgt\s*\[|\.gt\b|success_gt|_referee\b|learning\.eval\.referee/, "reads ground truth or the referee"],
  [/\bspec\s*(\[\s*|\.get\(\s*)["'](?!(out|seed|esv)["'])/, "reads the episode spec beyond out / seed / esv (it carries the scene and the chaos plan)"],
  [/\[\s*["']chaos["']\s*\]|\.get\(\s*["']chaos["']|\bchaos_(plan|params|setup|overrides)\b/, "reads the chaos spec"],
  [/\b(spec|trace|result)\.json\b/, "reads the harness's episode files"],
  [/\blearning[./](eval|chaos|novel|vla|data)\b|from\s+learning\s+import\s+(eval|chaos|novel|vla|data)\b/, "uses harness / chaos / Jane (Rooster, Jev) / scene-randomizer internals"],
  [/^\s*(import|from)\s+(socket|http|urllib|urllib3|requests|httpx|aiohttp|websocket|websockets|grpc|boto3|botocore|anthropic|openai|litellm|subprocess|multiprocessing|ctypes)\b/m, "imports a network, LLM-client or process module"],
  [/\b__import__\s*\(|\bimportlib\b|\bos\s*\.\s*(system|popen|exec\w*|spawn\w*)\b|\b(eval|exec)\s*\(/, "dynamic import / exec / process spawn"],
];

/** Problems with a Jerma candidate's changed files (empty = clean). `current` = the champion's files. */
export function jermaProblems(files: Files, current: Files = {}): string[] {
  const problems: string[] = [];
  const old = Object.values(current).join("\n");
  for (const [path, text] of Object.entries(files)) {
    if (!path.endsWith(".py")) problems.push(`${path}: only Python files are edited`);
    for (const [re, why] of FORBIDDEN) {
      const m = re.exec(text);
      if (m) problems.push(`${path}: ${why} ("${m[0].trim().slice(0, 60)}")`);
    }
    for (const m of text.matchAll(/(?<![\w.])9\d{5}(?![\w.])/g)) {
      if (!old.includes(m[0])) problems.push(`${path}: names ${m[0]} (seeds 900000+ are exam / bake-off seeds)`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- candidate trees

/**
 * A candidate's tree: a symlink farm over the lab dir with `learning/arch/brain` a real copy (the lab's brain dir plus
 * the candidate's files). `race.py bench --tree` syncs its brain; pytest runs in it. Keyed by the candidate's files.
 */
export async function candidateTree(labDir: string, runDir: string, files: Files): Promise<string> {
  const root = join(runDir, "jerma", "trees", filesDigest(files));
  if (existsSync(join(root, ".ready"))) return root;
  await rm(root, { recursive: true, force: true });
  let at = labDir;
  let dst = root;
  for (const part of BRAIN.split("/")) {
    await mkdir(dst, { recursive: true });
    for (const name of await readdir(at)) if (name !== part) await symlink(join(at, name), join(dst, name));
    at = join(at, part);
    dst = join(dst, part);
  }
  await cp(at, dst, { recursive: true, filter: (src) => !/(__pycache__|\.pytest_cache)$/.test(src) });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dst, rel)), { recursive: true });
    await writeFile(join(dst, rel), text);
  }
  await writeFile(join(root, ".ready"), "");
  return root;
}

// ---------------------------------------------------------------- race.py

export type Race = (args: string[]) => Promise<Obj>;
/** Runs the brain's offline tests in a tree: null = passed, else the failure text. */
export type Tester = (tree: string) => Promise<string | null>;

function exec(python: string, args: string[], cwd: string, timeoutMs: number, env: Record<string, string> = {}): Promise<string> {
  return new Promise((done, failed) => {
    execFile(python, args, { cwd, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...env }, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) failed(new Error(`${args.slice(0, 4).join(" ")} failed (exit ${(error as { code?: unknown }).code ?? "?"}): ${`${stdout}\n${stderr}`.trim().split("\n").slice(-8).join(" | ")}`));
        else done(String(stdout));
      });
  });
}

/** `python -m learning.arch.brain.race <args>` in the lab dir; the JSON it wrote to --out. Bounded: 30 h. */
export function raceCli(python: string, labDir: string): Race {
  return async (args) => {
    await exec(python, ["-m", "learning.arch.brain.race", ...args], labDir, 30 * 3600_000);
    const out = args[args.indexOf("--out") + 1];
    return args[0] === "dossier" ? {} : (JSON.parse(await readFile(out, "utf8")) as Obj);
  };
}

export function pytestIn(python: string): Tester {
  return async (tree) => {
    try {
      await exec(python, ["-m", "pytest", "-q", "-p", "no:cacheprovider", `${BRAIN}/tests`], tree, 10 * 60_000,
        { PYTHONPATH: ".:robots/vendor/openyam-bench:robots" });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
}

/** race.py rows -> RunScores, strictly: every requested cell once, nothing else, seeds inside the split's pool. */
export function mapRows(out: Obj, req: Pick<EvaluateRequest, "split" | "scenarios">): RunScore[] {
  const held = req.split === "heldout";
  const meta = isObj(out._meta) ? out._meta : {};
  if (!Array.isArray(out.cells)) throw new Error("jerma race: no cells in the output");
  const runs = (out.cells as Obj[]).map((c, k): RunScore => {
    const id = `${String(c.id)}${held ? HOLDOUT_SUFFIX : ""}`;
    const seed = Number(c.seed);
    if (!req.scenarios.includes(id)) throw new Error(`jerma race: cell ${id} is not in the requested ${req.split} split; refusing`);
    if (seed >= 900000 && seed < 930000) throw new Error(`jerma race: cell ${id} has bake-off seed ${seed}; refusing`);
    if (held !== (seed >= 930000 && seed < 931000)) throw new Error(`jerma race: cell ${id} seed ${seed} is outside the ${req.split} pool`);
    if (typeof c.valid !== "boolean" || typeof c.success !== "boolean") throw new Error(`jerma race: cell ${id} needs boolean valid / success`);
    return {
      scenarioId: id,
      rep: 1,
      runId: `${String(meta.tag ?? meta.split ?? "race")}/${String(c.id)}`,
      score: c.valid && c.success ? 1 : 0,
      valid: c.valid,
      metrics: { usd: 0, seed, suite: String(c.suite ?? suiteOf(String(c.condition))), failure_mode: typeof c.failure_mode === "string" ? c.failure_mode : null, n: 1 },
    };
  });
  const ids = new Set(runs.map((r) => r.scenarioId));
  if (ids.size !== runs.length || ids.size !== req.scenarios.length) {
    throw new Error(`jerma race: ${ids.size} distinct cells for ${req.scenarios.length} requested (${runs.length} rows)`);
  }
  const usd = typeof meta.cost_usd === "number" && meta.cost_usd > 0 ? meta.cost_usd : 0;
  if (runs.length > 0) runs[0].metrics = { ...runs[0].metrics, usd };
  return runs;
}

// ---------------------------------------------------------------- scripted drafts (offline smoke)

const LIMITS = /^MAX_PICKS, MAX_LOOKS = (\d+), (\d+)/m;

export function jermaScriptedDraft(champion: Files, count: number): DraftedCandidate[] {
  const text = champion["policy.py"];
  const m = text ? LIMITS.exec(text) : null;
  if (!m) return [];
  const [picks, looks] = [Number(m[1]), Number(m[2])];
  const set = (p: number, l: number) => text.replace(LIMITS, `MAX_PICKS, MAX_LOOKS = ${p}, ${l}`);
  return [
    { label: "look-again-more", rationale: "Failed rows end with 'no grasp row worth trying' after the look budget runs out while the ball is still rolling; allow two more settle-and-look cycles.", files: { "policy.py": set(picks, looks + 2) } },
    { label: "fewer-picks", rationale: "Control: stop after one pick fewer.", files: { "policy.py": set(Math.max(1, picks - 1), looks) } },
  ].slice(0, count);
}

// ---------------------------------------------------------------- the domain

export interface JermaOptions {
  labDir: string;
  packDir: string;
  python: string;
  /** Pulled run dirs of the pre-registered Jerma validation run (the seed's held-out row). */
  seedValRuns?: string[];
  race?: Race;
  tester?: Tester;
}

const raceTag = (split: string, files: Files) => `jm-${split}-${filesDigest(files).slice(0, 12)}`;

export function jermaDomain(o: JermaOptions): Domain {
  const root = join(o.labDir, BRAIN);
  const examPath = join(o.packDir, "exam-jerma.json");
  const exam = loadJermaExam(examPath);
  const race = o.race ?? raceCli(o.python, o.labDir);
  const tester = o.tester ?? pytestIn(o.python);
  const rowsDir = (runDir: string) => join(runDir, "jerma", "rows");
  // Everything in the lab's brain dir the drafter does not edit (race.py, vs.py, scorers, tests) is part of the exam.
  const frozen = existsSync(root)
    ? readdirSync(root, { recursive: true })
        .map(String)
        .filter((p) => !JERMA_ARTIFACTS.includes(p) && !/(^|\/)(__pycache__|\.pytest_cache|results)(\/|$)|\.pyc$/.test(p) && statSync(join(root, p)).isFile())
        .map((p) => join(root, p))
    : [];

  const pack: Partial<Pack> = {
    exam,
    promotion: { guardTol: 0.1, plateau: 3 },
    objective: JERMA_OBJECTIVE,
    frozen: [examPath, ...frozen],
    async evaluate(req) {
      const held = req.split === "heldout";
      const split = held ? "val" : req.split;
      await mkdir(rowsDir(req.runDir), { recursive: true });
      if (held && req.candidate.label === "seed") {
        // The seed's validation row is the pre-registered run (same policy, same cells): read, never re-run.
        if (!o.seedValRuns?.length) throw new Error("jerma: the seed's held-out row is the pre-registered run; set JERMA_SEED_VAL_RUNS to its pulled run dir(s)");
        const out = join(rowsDir(req.runDir), "seed-val-prereg.json");
        return mapRows(await race(["rows", ...o.seedValRuns.flatMap((d) => ["--run", d]), "--split", "val", "--final", "--out", out]), req);
      }
      const tree = await candidateTree(o.labDir, req.runDir, req.candidate.files);
      const tag = raceTag(split, req.candidate.files);
      const out = join(rowsDir(req.runDir), `${tag}.json`);
      return mapRows(await race(["bench", "--tree", tree, "--split", split, "--tag", tag, "--out", out, ...(held ? ["--final"] : [])]), req);
    },
    async dossier({ champion, championRuns, runDir }) {
      const lines = ["## Failure clusters (champion, dev cells, referee failure_mode)", ""];
      const fails = new Map<string, string[]>();
      for (const r of championRuns) {
        if (r.score >= 1) continue;
        const mode = String(r.metrics?.failure_mode ?? "unknown");
        fails.set(mode, [...(fails.get(mode) ?? []), r.scenarioId]);
      }
      for (const [mode, ids] of [...fails].sort((a, b) => b[1].length - a[1].length)) lines.push(`- ${mode} x${ids.length}: ${ids.join(", ")}`);
      if (fails.size === 0) lines.push("(no failed dev cell)");
      const rows = join(rowsDir(runDir), `${raceTag("dev", champion.files)}.json`);
      const run = existsSync(rows) ? (JSON.parse(await readFile(rows, "utf8")) as { _meta?: { run_dir?: string } })._meta?.run_dir : undefined;
      if (run) {
        const dir = join(runDir, "jerma", "dossier", raceTag("dev", champion.files));
        await race(["dossier", "--run", run, "--out", dir]);
        const names = (await readdir(dir)).filter((n) => n.endsWith(".md") && n !== "INDEX.md").sort();
        const failed = new Set(championRuns.filter((r) => r.score < 1).map((r) => r.scenarioId.replaceAll("/", "__").replaceAll(":", "_")));
        const body: string[] = [];
        let budget = 300_000; // chars: every failed row first, then succeeded rows while they fit
        for (const n of [...names.filter((x) => failed.has(x.slice(0, -3))), ...names.filter((x) => !failed.has(x.slice(0, -3)))]) {
          const text = await readFile(join(dir, n), "utf8");
          if (text.length > budget) break;
          budget -= text.length;
          body.push(text);
        }
        lines.push("", "## Every dev cell (robot's own verdict)", "", await readFile(join(dir, "INDEX.md"), "utf8"),
          "## Per-cell records (the robot's decisions and log lines; failed cells first)", "", ...body);
      }
      const text = lines.join("\n");
      const leak = /(?<![\w.])9[0-3]\d{4}(?![\w.])/.exec(text);
      if (leak) throw new Error(`jerma dossier names seed ${leak[0]} (only train-pool dev cells may reach the drafter)`);
      return text;
    },
    lint: (candidate, champion) => jermaProblems(candidate, champion),
    async screen(candidates: CandidateRef[], champion: CandidateRef) {
      const keep: string[] = [];
      const tmp = await mkdtemp(join(tmpdir(), "jerma-screen-"));
      try {
        for (const c of candidates) {
          const problem = jermaProblems(c.files, champion.files)[0] ?? (await tester(await candidateTree(o.labDir, tmp, c.files)));
          if (problem) process.stderr.write(`jerma screen: ${c.id} dropped: ${problem.slice(0, 600)}\n`);
          else keep.push(c.id);
        }
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
      return keep;
    },
    scriptedDraft: (_domain, champion, count) => jermaScriptedDraft(champion, count),
    finalCriteria: ({ champHeld, seedHeld }) => suiteCriteria(champHeld, seedHeld),
  };
  return {
    name: "jerma",
    kind: "student",
    skill: join(o.packDir, "domains", "jerma", "SKILL.md"),
    root,
    artifacts: JERMA_ARTIFACTS,
    applyNotes: "Merge the champion's core.py / policy.py / hook.py into learning/arch/brain on branch arch-bench (a PR); the next race runs it.",
    overrides: pack,
  };
}

/** No suite drops more than 2 cells on held-out (paired: both arms valid on the cell). */
export function suiteCriteria(champ: RunScore[], seed: RunScore[]): Record<string, { pass: boolean; detail: string }> {
  const s = new Map(seed.filter((r) => r.valid).map((r) => [r.scenarioId, r]));
  const pairs = champ.filter((r) => r.valid && s.has(r.scenarioId));
  const by = SUITES.map((suite) => {
    const ps = pairs.filter((r) => r.scenarioId.startsWith(`${suite}/`));
    const c = ps.reduce((n, r) => n + r.score, 0);
    const b = ps.reduce((n, r) => n + (s.get(r.scenarioId)?.score ?? 0), 0);
    return { suite, c, b, n: ps.length };
  });
  return {
    heldout_suites: {
      pass: by.every((x) => x.c >= x.b - 2),
      detail: by.map((x) => `${x.suite} ${x.c} vs ${x.b} of ${x.n}`).join(", ") + " (paired cells; a suite may drop at most 2)",
    },
  };
}
