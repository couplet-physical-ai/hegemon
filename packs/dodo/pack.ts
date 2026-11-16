/**
 * The dodo pack: OpenYAM arms + the R2-D2 mobile robot in Exowatt's materials lab.
 *
 * Isaac Lab sim data -> post-train an ACT policy -> Felipe's referee, through the
 * arch-bench pipeline's CLI (`python -m learning.arch.cli gen-data | train | bench`,
 * CONTRACT.md). Hegemon edits the configs so trained policies survive real-world
 * variation. DODO_LAB_DIR defaults to packs/dodo/fake, a deterministic stand-in
 * with the same CLI; point it at your own physical-ai-lab checkout to go real.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Domain, DraftedCandidate, EvaluateRequest, Exam, Files, Pack, RunScore, Split } from "../../core/pack.ts";
import { jermaDomain, type Race, type Tester } from "./jerma.ts";

const PACK_DIR = dirname(fileURLToPath(import.meta.url));
export const RANDOMIZATION = "learning/arch/config/randomization.json";
export const RECIPE = "learning/arch/config/train.json";
export const CHAOS_DIR = "learning/arch/bench/chaos";
export const HELDOUT_SEED = 900000;

/** What `bench` scores with (Felipe's referee, chaos suite, hold-out list, tabulation): part of the exam digest. */
export const SCORER = [
  "learning/arch/cli.py",
  "learning/arch/train/run.py",
  "learning/arch/train/batch_act.py",
  "learning/arch/train/episode_act.py",
  "learning/eval/plan.py",
  "learning/eval/batch.py",
  "learning/eval/episode.py",
  "learning/eval/tasks.py",
  "learning/eval/stats.py",
  "learning/chaos/__init__.py",
  "learning/data/randomize.py",
  "learning/data/holdout/T1_P4a.json",
];

export const OBJECTIVE = `## Lineage objective (dodo)

The goal is trained policies that survive real-world variation in the materials lab: the light, glare, surface
textures, bumped cameras, carts parked off their mark, different balls and slippery contact the robots actually
meet. A change earns its place by making the policy more robust on conditions it was not tuned on, not by moving
one number on one scenario. Today every score is sim success on Felipe's referee. When real-robot evals exist,
the target metric is the sim-to-real gap (metrics.gap = sim - real): a sim gain that widens the gap is a loss.`;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------- fairness

/** Held-out mentions in any text: the word, or an integer >= 900000 (a held-out seed). */
export function sealedProblems(path: string, text: string): string[] {
  const problems: string[] = [];
  if (/held[\s_-]?out/i.test(text)) problems.push(`${path}: mentions held-out; the held-out bench is never edited or named`);
  for (const m of text.matchAll(/(?<![\w.])\d+(?![\w.])/g)) {
    if (Number(m[0]) >= HELDOUT_SEED) problems.push(`${path}: references ${m[0]} (seeds >= ${HELDOUT_SEED} are held-out)`);
  }
  return problems;
}

function parseObject(path: string, text: string): Obj {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isObj(value)) throw new Error(`${path}: must be a JSON object`);
  return value;
}

/** The part of a file a candidate may change (randomization.json: `sim` + `video_augmentation`), for the lint. */
function editableText(path: string, text: string): string {
  if (path !== RANDOMIZATION) return text;
  try {
    const c = JSON.parse(text);
    return JSON.stringify({ sim: c.sim, video_augmentation: c.video_augmentation });
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------- entropy

/** [min, max, kind]: num/int = a scalar, range/intrange = [low, high], oddints = a list of odd integers. */
type Knob = [number, number, "num" | "int" | "range" | "intrange" | "oddints"];
/** A knob, a boolean, a value that must stay as it is, or a nested block. */
type Spec = Knob | "bool" | "fixed" | { [key: string]: Spec };
const P: Knob = [0, 1, "num"];
const jitter = (pos: number, rot: number): Spec => ({
  pos_sigma_m: [0, pos / 2, "num"], pos_max_m: [0, pos, "num"], rot_sigma_deg: [0, rot / 2, "num"], rot_max_deg: [0, rot, "num"],
});

/**
 * Every entropy knob of the real randomization.json and its realistic bounds (a lab that really varies this
 * much, not a physics limit). Read by learning/arch/datagen/dr.py (`sim`) and learning/arch/train/train.py
 * (`video_augmentation`). `seeds`, `gen`, `version`, `task` and `_doc` are never edited.
 */
export const ENTROPY_KNOBS: { sim: Spec; video_augmentation: Spec } = {
  sim: {
    level: "fixed",
    cart: { dx_m: [0, 0.04, "num"], dy_m: [0, 0.04, "num"], dyaw_deg: [0, 4, "num"] },
    dish: { r_m: [0, 0.025, "num"], yaw_deg: [0, 360, "range"] },
    boat: { dx_m: [0, 0.02, "num"], dy_m: [0, 0.01, "num"], dyaw_deg: [0, 8, "num"] },
    ball: {
      r_on_dish_m: [0, 0.03, "num"], any_orientation: "bool", mass_kg: [0.022, 0.03, "range"],
      static_mu: [0.2, 0.6, "range"], dynamic_over_static: [0.7, 1, "num"],
    },
    light: { highbay_scale: [0.3, 2, "range"], cct_k: [2700, 7500, "range"] },
    camera_jitter: { praxis_top: jitter(0.04, 4), praxis_wrist: jitter(0.01, 3) },
    textures: { enabled: "bool", tint: [0.6, 1.4, "range"], materials: "fixed" },
    // Recovery demos (datagen dr.py sample_recovery + teacher.Recovery): DART noise on the executed approach (the clean
    // teacher target is the label), rolling bumps of the ball during the approach, grasp check + re-grasp on a miss.
    recovery: {
      dart: { p: P, sigma_rad: [0, 0.03, "num"], tau_s: [0.05, 1, "num"] },
      nudge: { p: P, speed_mps: [0.02, 0.3, "range"] },
      regrasp: { max_tries: [0, 3, "int"] },
    },
    physics: "fixed",
  },
  video_augmentation: {
    color_jitter: { p: P, brightness: [0, 0.5, "num"], contrast: [0, 0.5, "num"], saturation: [0, 0.5, "num"], hue: [0, 0.1, "num"] },
    blur: { p: P, kernel: [1, 9, "oddints"], sigma: [0.05, 3, "range"] },
    noise: { p: P, gaussian_std: [0, 0.08, "range"] },
    crop: { p: P, scale: [0.6, 1, "range"], ratio: [1.3, 1.9, "range"] },
  },
};
/** Top-level keys a candidate never changes (seeds.holdout_min above all). */
export const ENTROPY_FIXED = ["_doc", "version", "task", "seeds", "gen"];

function knobProblem(value: unknown, [min, max, kind]: Knob): string | null {
  const int = kind.startsWith("int") || kind === "oddints";
  const ok = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= min && x <= max && (!int || Number.isInteger(x));
  if (kind === "oddints") {
    const good = Array.isArray(value) && value.length >= 1 && value.length <= 4 && value.every((x) => ok(x) && (x as number) % 2 === 1);
    return good ? null : `must be a list of 1-4 odd integers in [${min}, ${max}]`;
  }
  if (kind.endsWith("range")) {
    const good = Array.isArray(value) && value.length === 2 && value.every(ok) && (value[0] as number) <= (value[1] as number);
    return good ? null : `must be [low, high]${int ? " integers" : ""} with ${min} <= low <= high <= ${max}`;
  }
  return ok(value) ? null : `must be ${int ? "an integer" : "a number"} in [${min}, ${max}]`;
}

function checkSpec(where: string, value: unknown, spec: Spec, current: unknown, problems: string[]): void {
  if (spec === "fixed") {
    if (current !== undefined && !isDeepStrictEqual(value, current)) problems.push(`${where} is fixed (it must match the lab); leave it as it is`);
  } else if (spec === "bool") {
    if (typeof value !== "boolean") problems.push(`${where} must be true or false`);
  } else if (Array.isArray(spec)) {
    const problem = knobProblem(value, spec);
    if (problem) problems.push(`${where} ${problem}`);
  } else if (!isObj(value)) {
    problems.push(`${where} must be an object`);
  } else {
    const cur = isObj(current) ? current : {};
    for (const [key, v] of Object.entries(value)) {
      if (key.startsWith("_")) {
        if (typeof v !== "string") problems.push(`${where}.${key} must be a string`);
      } else if (!(key in spec)) problems.push(`${where}.${key} is not a known knob (known: ${Object.keys(spec).join(", ")})`);
      else checkSpec(`${where}.${key}`, v, spec[key], cur[key], problems);
    }
    for (const key of Object.keys(spec)) if (!(key in value)) problems.push(`${where}.${key} is missing`);
  }
}

const fail = (domain: string, problems: string[]) => {
  if (problems.length) throw new Error(`${domain}: ${problems.join("; ")}`);
};

export function validateEntropy(files: Files, current: Files = {}): void {
  const problems: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const cfg = parseObject(path, text);
    const cur = current[path] ? parseObject(`current ${path}`, current[path]) : undefined;
    problems.push(...sealedProblems(path, editableText(path, text)));
    for (const key of Object.keys(cfg)) {
      if (!(key in ENTROPY_KNOBS) && !ENTROPY_FIXED.includes(key)) problems.push(`unknown top-level key "${key}" (edit only sim and video_augmentation)`);
    }
    for (const key of ENTROPY_FIXED) {
      if (cur && !isDeepStrictEqual(cfg[key], cur[key])) problems.push(`"${key}" is never edited (only sim and video_augmentation are)`);
    }
    const seeds = cfg.seeds;
    if (!isObj(seeds) || seeds.holdout_min !== HELDOUT_SEED) problems.push(`seeds.holdout_min must stay ${HELDOUT_SEED}`);
    for (const key of ["sim", "video_augmentation"] as const) {
      if (!(key in cfg)) problems.push(`${key} block is missing`);
      else checkSpec(key, cfg[key], ENTROPY_KNOBS[key], cur?.[key], problems);
    }
    const cj = (cfg.sim as any)?.camera_jitter;
    for (const view of ["praxis_top", "praxis_wrist"]) {
      const j = isObj(cj) ? cj[view] : undefined;
      if (!isObj(j)) continue;
      if ((j.pos_sigma_m as number) > (j.pos_max_m as number) || (j.rot_sigma_deg as number) > (j.rot_max_deg as number)) {
        problems.push(`sim.camera_jitter.${view}: each sigma must be <= its max`);
      }
    }
  }
  fail("entropy", problems);
}

// ---------------------------------------------------------------- training recipe

/** Overrides of learning/arch/train/train.py RECIPE that `train --recipe` accepts, with sane bounds. */
export const RECIPE_KNOBS: Record<string, Knob> = {
  steps: [5000, 200000, "int"],
  batch: [8, 256, "int"],
  lr: [1e-6, 1e-3, "num"],
  lr_backbone: [0, 1e-4, "num"],
  weight_decay: [0, 0.1, "num"],
  warmup: [0, 10000, "int"],
  grad_clip: [0.1, 100, "num"],
  chunk: [5, 100, "int"],
  kl_weight: [0, 100, "num"],
  dropout: [0, 0.5, "num"],
};

export function validateRecipe(files: Files): void {
  const problems: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const r = parseObject(path, text);
    problems.push(...sealedProblems(path, text));
    for (const [key, value] of Object.entries(r)) {
      if (key === "_doc") {
        if (typeof value !== "string") problems.push("_doc must be a string");
      } else if (!(key in RECIPE_KNOBS)) problems.push(`unknown key "${key}" (known: _doc, ${Object.keys(RECIPE_KNOBS).join(", ")})`);
      else {
        const problem = knobProblem(value, RECIPE_KNOBS[key]);
        if (problem) problems.push(`${key} ${problem}`);
      }
    }
    if (typeof r.warmup === "number" && typeof r.steps === "number" && r.warmup >= r.steps) problems.push("warmup must be below steps");
  }
  fail("training-recipe", problems);
}

// ---------------------------------------------------------------- benchmark (proposals for Felipe)

export const TASKS = ["T1"];
export const PERTURBATIONS = ["lighting", "glare", "texture", "camera", "people", "friction", "mass", "pose", "blur", "noise", "occlusion", "drops"];
export const SUCCESS_METRICS = ["success", "success_gt", "success_strict"];

export function validateChaos(files: Files): void {
  const problems: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const c = parseObject(path, text);
    const stem = path.slice(path.lastIndexOf("/") + 1, -".json".length);
    problems.push(...sealedProblems(path, text));
    const known = ["_doc", "id", "task", "description", "perturbation", "success"];
    for (const key of Object.keys(c)) if (!known.includes(key)) problems.push(`${path}: unknown key "${key}" (known: ${known.join(", ")})`);
    if (c.id !== stem || !/^chaos-[a-z0-9-]+$/.test(stem)) problems.push(`${path}: id must equal the file name ("${stem}", chaos-<kebab>)`);
    if (!TASKS.includes(c.task as string)) problems.push(`${path}: task must be one of ${TASKS.join(", ")}`);
    if (typeof c.description !== "string" || !c.description.trim()) problems.push(`${path}: description must say what lab condition this models`);
    const pert = c.perturbation;
    if (!isObj(pert) || Object.keys(pert).length === 0) problems.push(`${path}: perturbation must name at least one axis`);
    else {
      for (const [axis, mag] of Object.entries(pert)) {
        if (!PERTURBATIONS.includes(axis)) problems.push(`${path}: perturbation.${axis} is not a known axis (known: ${PERTURBATIONS.join(", ")})`);
        if (typeof mag !== "number" || !(mag > 0 && mag <= 1)) problems.push(`${path}: perturbation.${axis} must be a magnitude in (0, 1]`);
      }
    }
    const s = c.success;
    if (!isObj(s) || !SUCCESS_METRICS.includes(s.metric as string) || typeof s.criterion !== "string" || !s.criterion.trim()) {
      problems.push(`${path}: success must be {"metric": ${SUCCESS_METRICS.join(" | ")}, "criterion": "<the checkable end state>"}`);
    }
  }
  fail("benchmark", problems);
}

// ---------------------------------------------------------------- the adapter

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** One CLI call: argv after `python -m learning.arch.cli`, the JSON it wrote to `--out`. */
export type Runner = (args: string[]) => Promise<Obj>;

export interface Shell {
  python: string;
  labDir: string;
  /** Per split: the first dev seed (bench --dev-seeds) or "holdout" (exam.json `seeds`). */
  seeds?: Partial<Record<Split, number | "holdout">>;
  /** An existing checkpoint that stands in for the seed arm (DODO_SEED_POLICY): no gen-data / train for it. */
  seedPolicy?: string;
  /** Replaces the real subprocess (tests, dry runs). */
  run?: Runner;
}

/** One pipeline call (no shell, cwd = the lab dir); the JSON result is read from the `--out` file. */
export function callCli(shell: Shell, args: string[]): Promise<Obj> {
  if (shell.run) return shell.run(args);
  const out = args[args.indexOf("--out") + 1];
  return new Promise((done, failed) => {
    execFile(
      shell.python,
      ["-m", "learning.arch.cli", ...args],
      { cwd: shell.labDir, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, maxBuffer: 64 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          const code = (error as { code?: unknown }).code;
          failed(new Error(`dodo ${args[0]} failed (exit ${code ?? "?"}): ${String(stderr).trim().split("\n").slice(-5).join(" | ") || error.message}`));
          return;
        }
        readFile(out, "utf8").then((text) => done(parseObject(`dodo ${args[0]} --out`, text)), failed);
      },
    );
  });
}

function needString(o: Obj, key: string, what: string): string {
  if (typeof o[key] !== "string" || !(o[key] as string).trim()) throw new Error(`${what}: "${key}" must be a non-empty string`);
  return o[key] as string;
}

/** AWS cost a call reports (`cost_usd` on gen-data, train and bench `_meta`). */
const usdOf = (o: Obj): number => (typeof o.cost_usd === "number" && o.cost_usd >= 0 ? o.cost_usd : 0);

/** Runs `make` once per cache file; returns the cached output and whether it ran now. */
async function cached(path: string, make: () => Promise<Obj>): Promise<{ out: Obj; fresh: boolean }> {
  if (existsSync(path)) return { out: JSON.parse(await readFile(path, "utf8")) as Obj, fresh: false };
  const out = await make();
  await writeFile(path, `${JSON.stringify(out, null, 1)}\n`);
  return { out, fresh: true };
}

/**
 * gen-data reads the config from the lab checkout (it rsyncs learning/arch to the box) and train reads
 * `video_augmentation` only from the lab's randomization.json, so a candidate's file sits there for the call
 * and the lab's own file is restored after (also at the next call if a crash left the backup behind).
 * shortcut: one evaluation at a time per lab dir (core evaluates sequentially); use one lab checkout per lineage.
 */
async function withLabConfig<T>(labDir: string, text: string, call: () => Promise<T>): Promise<T> {
  const path = join(labDir, RANDOMIZATION);
  const backup = `${path}.hegemon-backup`;
  if (existsSync(backup)) await rename(backup, path);
  if ((await readFile(path, "utf8")) === text) return call();
  await copyFile(path, backup);
  await writeFile(path, text);
  try {
    return await call();
  } finally {
    await rename(backup, path);
  }
}

export const HOLDOUT_SUFFIX = "@holdout";
const condition = (id: string) => id.split("/")[1].replace(HOLDOUT_SUFFIX, "");

/**
 * `bench` argv for one split: tasks and chaos conditions from the scenario ids (`<task>/<condition>[@holdout]`).
 * seeds = the split's first dev seed (`--dev-seeds s..s+n-1`, never hold-out), or "holdout" (the first n hold-out entries).
 */
export function benchArgs(policy: string, scenarios: string[], n: number, tag: string, seeds: number | "holdout" = "holdout"): string[] {
  const tasks = [...new Set(scenarios.map((s) => s.split("/")[0]))];
  const chaos = [...new Set(scenarios.map(condition))].filter((c) => c !== "nominal");
  const dev = seeds === "holdout" ? [] : ["--dev-seeds", ...Array.from({ length: n }, (_, k) => String(seeds + k))];
  return ["bench", "--policy", policy, "--tasks", ...tasks, "--chaos", ...chaos, "--n", String(n), ...dev, "--tag", tag];
}

const count = (x: unknown, what: string): number => {
  if (!Number.isInteger(x) || (x as number) < 0) throw new Error(`${what} must be an integer >= 0`);
  return x as number;
};

/**
 * Strict mapping of `bench` output ({task: {condition: {n, success, rows?, ...}}, _meta?}) to RunScores: one per seed
 * when the cell has per-seed `rows` (score 0/1, so the bootstrap resamples seeds), else one per scenario.
 * bench always runs nominal; a nominal cell outside the request is dropped, any other foreign cell is refused.
 */
export function mapBench(out: Obj, req: Pick<EvaluateRequest, "split" | "scenarios" | "tag">): RunScore[] {
  const runs: RunScore[] = [];
  for (const [task, cells] of Object.entries(out)) {
    if (task.startsWith("_")) continue; // _meta: cost, split, seeds
    if (!isObj(cells)) throw new Error(`dodo bench: "${task}" must map conditions to cells`);
    for (const [condition, cell] of Object.entries(cells)) {
      const id = `${task}/${condition}${req.split === "heldout" ? HOLDOUT_SUFFIX : ""}`;
      const what = `dodo bench ${id}`;
      if (!req.scenarios.includes(id)) {
        if (condition === "nominal") continue;
        throw new Error(`${what}: not in the requested ${req.split} split; refusing`);
      }
      if (!isObj(cell)) throw new Error(`${what}: not an object`);
      const n = count(cell.n, `${what}: n`);
      const success = count(cell.success, `${what}: success`);
      if (success > n) throw new Error(`${what}: success ${success} > n ${n}`);
      const score = n ? success / n : 0;
      if (Array.isArray(cell.rows)) {
        const rows = cell.rows as Obj[];
        const ok = rows.filter((r) => r.valid === true);
        if (ok.length !== n || ok.filter((r) => r.success === true).length !== success) {
          throw new Error(`${what}: per-seed rows (${ok.length} valid, ${ok.filter((r) => r.success === true).length} successes) disagree with n ${n} / success ${success}`);
        }
        rows.forEach((r, k) => {
          const seed = count(r.seed, `${what}: rows[${k}].seed`);
          if ((req.split === "heldout") !== seed >= HELDOUT_SEED) throw new Error(`${what}: seed ${seed} is outside the ${req.split} split's seeds`);
          runs.push({
            scenarioId: id,
            rep: k + 1,
            runId: `${req.tag}/${id}/s${seed}`,
            score: r.success === true ? 1 : 0,
            valid: r.valid === true,
            metrics: { sim: r.success === true ? 1 : 0, real: null, gap: null, n: 1, seed, failure_mode: typeof r.failure_mode === "string" ? r.failure_mode : null, usd: 0 },
          });
        });
        continue;
      }
      runs.push({
        scenarioId: id,
        rep: 1,
        runId: `${req.tag}/${id}`,
        score,
        valid: n > 0,
        metrics: { sim: score, real: null, gap: null, n, invalid: typeof cell.invalid === "number" ? cell.invalid : 0, usd: 0 },
      });
    }
  }
  return runs;
}

/** gen-data -> train -> bench for one candidate, caching data and policy across splits. */
export async function evaluateDodo(shell: Shell, req: EvaluateRequest, n: number): Promise<RunScore[]> {
  const cache = join(req.runDir, "dodo-cache");
  await mkdir(cache, { recursive: true });
  // The candidate's own files, else the lab's current ones (a recipe candidate keeps the lab's entropy).
  const at = (rel: string) => resolve(rel in req.candidate.files ? req.candidate.dir : shell.labDir, rel);
  const outFile = (name: string) => join(cache, `${name}.out.json`);
  const seedsOf = shell.seeds?.[req.split] ?? "holdout";
  if (req.candidate.label === "seed" && shell.seedPolicy) {
    // The seed arm is an existing checkpoint (DODO_SEED_POLICY, e.g. the current best ACT run): no gen-data / train.
    const tag = `${req.tag}-${digest(JSON.stringify([req.scenarios, n, shell.seedPolicy, seedsOf])).slice(0, 6)}`;
    const out = await callCli(shell, [...benchArgs(shell.seedPolicy, req.scenarios, n, tag, seedsOf), "--out", outFile(`bench-${tag}`)]);
    return withUsd(mapBench(out, req), usdOf(isObj(out._meta) ? out._meta : {}));
  }
  const config = await readFile(at(RANDOMIZATION), "utf8");
  const recipe = at(RECIPE);
  const hasRecipe = existsSync(recipe);
  const { video_augmentation: aug, ...simPart } = parseObject(RANDOMIZATION, config);
  // Data depends on everything but the video augmentation (applied by the trainer), so an aug-only edit reuses it.
  const dataKey = digest(JSON.stringify(simPart));
  const gen = await cached(join(cache, `data-${dataKey}.json`), () =>
    withLabConfig(shell.labDir, config, () =>
      callCli(shell, ["gen-data", "--config", RANDOMIZATION, "--id", `hg_${dataKey}`, "--out", outFile(`data-${dataKey}`)])),
  );
  const data = needString(gen.out, "s3", "dodo gen-data");
  const trainKey = digest(`${data}\0${JSON.stringify(aug)}\0${hasRecipe ? await readFile(recipe, "utf8") : "(no recipe)"}`);
  const trained = await cached(join(cache, `train-${trainKey}.json`), () =>
    withLabConfig(shell.labDir, config, () =>
      callCli(shell, ["train", "--data", data, ...(hasRecipe ? ["--recipe", recipe] : []), "--run-id", `hg-${trainKey}`, "--out", outFile(`train-${trainKey}`)])),
  );
  const policy = needString(trained.out, "ckpt", "dodo train");
  // The tag names the box's run dir (and its plan.json cache): unique per arm, exam and policy.
  const tag = `${req.tag}-${digest(JSON.stringify(seedsOf === "holdout" ? [req.scenarios, n, policy] : [req.scenarios, n, policy, seedsOf])).slice(0, 6)}`;
  const out = await callCli(shell, [...benchArgs(policy, req.scenarios, n, tag, seedsOf), "--out", outFile(`bench-${tag}`)]);
  const upstream = (gen.fresh ? usdOf(gen.out) : 0) + (trained.fresh ? usdOf(trained.out) : 0);
  return withUsd(mapBench(out, req), upstream + usdOf(isObj(out._meta) ? out._meta : {}));
}

/** A call's usd lands once, on the first run. */
function withUsd(runs: RunScore[], usd: number): RunScore[] {
  if (runs.length > 0 && usd > 0) runs[0].metrics = { ...runs[0].metrics, usd: (runs[0].metrics?.usd as number) + usd };
  return runs;
}

export interface DodoExam extends Exam {
  /** Seeds per split (`bench --n`): the first n dev seeds from seeds[split], or the first n hold-out entries. */
  n: Record<Split, number>;
  /** Per split: the first dev seed (0..999) or "holdout". Held-out is "holdout"; dev and guard never are. */
  seeds: Record<Split, number | "holdout">;
}

export function loadExam(): DodoExam {
  const raw = parseObject("packs/dodo/exam.json", readFileSync(join(PACK_DIR, "exam.json"), "utf8"));
  const list = (k: Split) => {
    const v = raw[k];
    const held = k === "heldout";
    if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string" && /^[A-Za-z0-9]+\/[a-z_]+$/.test(held ? x.replace(/@holdout$/, "") : x) && x.endsWith(HOLDOUT_SUFFIX) === held)) {
      throw new Error(`exam.json: ${k} must be a non-empty list of <task>/<condition>${held ? "@holdout" : ""} ids`);
    }
    return v as string[];
  };
  const exam = { dev: list("dev"), guard: list("guard"), heldout: list("heldout") };
  const seen = [...exam.dev, ...exam.guard, ...exam.heldout];
  if (new Set(seen).size !== seen.length) throw new Error("exam.json: a scenario sits in two splits");
  if (raw.reps !== 1) throw new Error("exam.json: reps must be 1 (bench returns one cell per condition)");
  const n = raw.n as Record<Split, number>;
  for (const split of ["dev", "guard", "heldout"] as const) {
    if (!isObj(n) || !Number.isInteger(n[split]) || n[split] < 1 || n[split] > 50) throw new Error(`exam.json: n.${split} must be an integer in [1, 50]`);
  }
  const seeds = (raw.seeds ?? { dev: "holdout", guard: "holdout", heldout: "holdout" }) as Record<Split, number | "holdout">;
  if (seeds.heldout !== "holdout") throw new Error("exam.json: seeds.heldout must be \"holdout\"");
  for (const split of ["dev", "guard"] as const) {
    const s = seeds[split];
    if (s === "holdout") continue;
    if (!Number.isInteger(s) || s < 0 || s + n[split] > 1000) throw new Error(`exam.json: seeds.${split} must be "holdout" or a dev seed with seed + n <= 1000`);
  }
  if (typeof seeds.dev === "number" && typeof seeds.guard === "number" && seeds.dev < seeds.guard + n.guard && seeds.guard < seeds.dev + n.dev) {
    throw new Error("exam.json: dev and guard seeds overlap");
  }
  return { ...exam, reps: 1, n, seeds };
}

// ---------------------------------------------------------------- offline drafts

const round = (x: number) => Math.round(x * 10000) / 10000;
const clamp = (x: number, lo: number, hi: number) => round(Math.min(hi, Math.max(lo, x)));

function edits(path: string, champion: Files, specs: [string, string, (c: any) => void][]): DraftedCandidate[] {
  if (!champion[path]) return [];
  const out: DraftedCandidate[] = [];
  for (const [label, rationale, edit] of specs) {
    const c = JSON.parse(champion[path]);
    try {
      edit(c);
    } catch {
      continue; // The champion lacks the block this draft edits.
    }
    const text = `${JSON.stringify(c, null, 2)}\n`;
    if (JSON.stringify(c) !== JSON.stringify(JSON.parse(champion[path]))) out.push({ label, rationale, files: { [path]: text } });
  }
  return out;
}

export function scriptedDraft(domain: Domain, champion: Files, count: number, generation: number): DraftedCandidate[] {
  const k = Math.max(1, generation);
  if (domain.name === "entropy") {
    return edits(RANDOMIZATION, champion, [
      ["recovery-demos", "Policies push the ball and never re-grasp: no demo shows a recovery. Add DART noise on a third of the approaches and bump the ball in a few, with the re-grasp teacher on.", (c) => {
        const r = c.sim.recovery;
        r.dart.p = clamp(0.3 * k, 0, 1);
        r.dart.sigma_rad = clamp(0.01 * k, 0, 0.03);
        r.nudge.p = clamp(0.15 * k, 0, 1);
        r.regrasp.max_tries = 2;
      }],
      ["wider-lighting", "The high-bay gets dimmed and the door lets in warm or cold light; widen the light level and colour temperature and the brightness jitter.", (c) => {
        const l = c.sim.light;
        l.highbay_scale = [clamp(l.highbay_scale[0] - 0.1 * k, 0.3, 2), clamp(l.highbay_scale[1] + 0.1 * k, 0.3, 2)];
        l.cct_k = [Math.max(2700, l.cct_k[0] - 300 * k), Math.min(7500, l.cct_k[1] + 300 * k)];
        const cj = c.video_augmentation.color_jitter;
        cj.brightness = clamp(cj.brightness + 0.05 * k, 0, 0.5);
      }],
      ["camera-noise-blur", "Low light and gain make the cameras noisy and arm motion blurs the wrist views; train on more of both.", (c) => {
        const v = c.video_augmentation;
        v.noise.p = clamp(v.noise.p + 0.2 * k, 0, 1);
        v.noise.gaussian_std = [v.noise.gaussian_std[0], clamp(v.noise.gaussian_std[1] + 0.02 * k, v.noise.gaussian_std[0], 0.08)];
        v.blur.p = clamp(v.blur.p + 0.1 * k, 0, 1);
      }],
      ["wider-contact-and-cart", "Balls from another carton grip differently and the cart is rolled in by hand; widen friction and the cart placement.", (c) => {
        const b = c.sim.ball;
        b.static_mu = [clamp(b.static_mu[0] - 0.03 * k, 0.2, 0.6), clamp(b.static_mu[1] + 0.03 * k, 0.2, 0.6)];
        c.sim.cart.dx_m = clamp(c.sim.cart.dx_m + 0.005 * k, 0, 0.04);
        c.sim.cart.dy_m = clamp(c.sim.cart.dy_m + 0.005 * k, 0, 0.04);
      }],
    ]).slice(0, count);
  }
  if (domain.name === "training-recipe") {
    return edits(RECIPE, champion, [
      ["longer-training", "Wider randomization needs more steps to fit; train 50% longer.", (c) => {
        c.steps = Math.min(200000, Math.round((c.steps ?? 40000) * 1.5 ** k));
      }],
      ["higher-lr", "The default learning rate is conservative for ACT at batch 64; double it.", (c) => {
        c.lr = Math.min(1e-3, (c.lr ?? 5e-5) * 2 ** k);
      }],
      ["shorter-chunk", "A 2 s action chunk reacts late to a rolling ball; shorten it.", (c) => {
        c.chunk = Math.max(5, (c.chunk ?? 30) - 5 * k);
      }],
    ]).slice(0, count);
  }
  if (domain.name === "benchmark") {
    const path = `${CHAOS_DIR}/chaos-roll-up-door-glare.json`;
    if (path in champion) return [];
    const scenario = {
      id: "chaos-roll-up-door-glare",
      task: "T1",
      description: "Afternoon sun through the roll-up door: a moving glare patch on the bench and the boat, light level swinging.",
      perturbation: { glare: 0.7, lighting: 0.4 },
      success: { metric: "success_gt", criterion: "the ball rests in the boat (the P4a station ground truth), same as nominal" },
    };
    return [{ label: "roll-up-door-glare", rationale: "No scenario stresses glare on its own; the scripted routine is unaffected by glare, so it stays fair.", files: { [path]: `${JSON.stringify(scenario, null, 1)}\n` } }].slice(0, count);
  }
  return [];
}

// ---------------------------------------------------------------- the pack

export function dodoPack(
  options: { labDir?: string; python?: string; run?: Runner; seedPolicy?: string; seedValRuns?: string[]; race?: Race; tester?: Tester } = {},
): Pack {
  const labDir = resolve(options.labDir ?? join(PACK_DIR, "fake"));
  const { n, seeds, ...exam } = loadExam();
  const shell: Shell = { labDir, python: options.python ?? "python3", run: options.run, seeds, seedPolicy: options.seedPolicy || undefined };
  const skill = (name: string) => join(PACK_DIR, "domains", name, "SKILL.md");
  return {
    name: "dodo",
    dir: PACK_DIR,
    domains: [
      { name: "entropy", kind: "student", skill: skill("entropy"), root: labDir, artifacts: [RANDOMIZATION], validate: validateEntropy,
        applyNotes: "The next gen-data reads the new sim block and the next train its video_augmentation block." },
      { name: "training-recipe", kind: "student", skill: skill("training-recipe"), root: labDir, artifacts: [RECIPE], validate: validateRecipe,
        applyNotes: "The next train run reads the new train.json (train --recipe)." },
      { name: "benchmark", kind: "instrument", skill: skill("benchmark"), root: labDir, artifacts: [`${CHAOS_DIR}/chaos-*.json`], additiveOnly: true,
        validate: validateChaos, proposeOnly: "Felipe's chaos suite is frozen (learning/chaos, 1f04642) and bench takes no scenario files; a proposal goes to Felipe" },
      // Jerma (code policy, race.py on Felipe's cells): its own exam, evaluator, screen and final rule (jerma.ts).
      jermaDomain({ labDir, packDir: PACK_DIR, python: shell.python, seedValRuns: options.seedValRuns, race: options.race, tester: options.tester }),
    ],
    exam,
    // Guard is 2 conditions x 10 episodes: one episode moves its mean by 0.05, so allow two.
    promotion: { guardTol: 0.1, plateau: 3 },
    objective: OBJECTIVE,
    frozen: [join(PACK_DIR, "exam.json"), ...SCORER.map((p) => join(labDir, p))],
    evaluate: (req) => evaluateDodo(shell, req, n[req.split]),
    async dossier({ championRuns }) {
      const lines = ["## Failure modes (champion, dev; per scenario, failed runs)", ""];
      const fails = new Map<string, Map<string, number>>();
      for (const r of championRuns) {
        const mode = r.metrics?.failure_mode;
        if (r.score >= 1 || typeof mode !== "string") continue;
        const m = fails.get(r.scenarioId) ?? new Map<string, number>();
        m.set(mode, (m.get(mode) ?? 0) + 1);
        fails.set(r.scenarioId, m);
      }
      if (fails.size === 0) lines.push("(none recorded)");
      for (const [id, m] of [...fails].sort()) lines.push(`- ${id}: ${[...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} x${v}`).join(", ")}`);
      lines.push("", "## Sim vs real (champion, dev)", "");
      const real = championRuns.filter((r) => typeof r.metrics?.real === "number");
      if (real.length === 0) lines.push("No real-robot evals yet: every score is sim success and the sim-to-real gap is unmeasured.");
      else {
        lines.push("| scenario | sim | real | gap |", "|---|---|---|---|");
        for (const r of real) lines.push(`| ${r.scenarioId} | ${(r.metrics?.sim as number).toFixed(3)} | ${(r.metrics?.real as number).toFixed(3)} | ${(r.metrics?.gap as number).toFixed(3)} |`);
      }
      return lines.join("\n");
    },
    lint: (candidate) => Object.entries(candidate).flatMap(([path, text]) => sealedProblems(path, editableText(path, text))),
    scriptedDraft,
  };
}

export default function pack(): Pack {
  return dodoPack({
    labDir: process.env.DODO_LAB_DIR,
    python: process.env.DODO_PYTHON,
    seedPolicy: process.env.DODO_SEED_POLICY,
    seedValRuns: process.env.JERMA_SEED_VAL_RUNS?.split(",").filter(Boolean),
  });
}
