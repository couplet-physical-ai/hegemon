/**
 * The dodo pack: OpenYAM arms + the R2-D2 mobile robot in Exowatt's materials lab.
 *
 * Isaac Lab sim data -> post-train a policy -> Felipe's referee, through the
 * arch-bench pipeline's three CLIs (CONTRACT.md). Hegemon edits the configs
 * so trained policies survive real-world variation. Until the real pipeline
 * runs, DODO_LAB_DIR defaults to packs/dodo/fake, a deterministic stand-in.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Domain, DraftedCandidate, EvaluateRequest, Exam, Files, Pack, RunScore } from "../../core/pack.ts";

const PACK_DIR = dirname(fileURLToPath(import.meta.url));
export const RANDOMIZATION = "learning/arch/config/randomization.json";
export const RECIPE = "learning/arch/config/train.json";
export const CHAOS_DIR = "learning/arch/bench/chaos";
export const HELDOUT_SEED = 900000;
/** New chaos scenarios join dev, so their seeds stay in the dev range (CONTRACT.md). */
export const DEV_SEEDS = [100000, 199999];

export const OBJECTIVE = `## Lineage objective (dodo)

The goal is trained policies that survive real-world variation in the materials lab: the light, glare, crucible
textures, bumped cameras, people walking by and worn grippers the robots actually meet. A change earns its place by
making the policy more robust on conditions it was not tuned on, not by moving one number on one scenario.
Today every score is sim success. When real-robot evals exist, the target metric is the sim-to-real gap
(metrics.gap = sim - real): a sim gain that widens the gap is a loss.`;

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

/** [min, max, kind]: num/int = a scalar, range/intrange = [low, high]. */
type Knob = [number, number, "num" | "int" | "range" | "intrange"];
const P: Knob = [0, 1, "num"];

/** Every entropy knob and its physical bounds (CONTRACT.md "randomization.json"). */
export const ENTROPY_KNOBS: Record<string, Record<string, Knob>> = {
  video_aug: { p: P, brightness: [0, 0.9, "num"], contrast: [0, 0.9, "num"], saturation: [0, 0.9, "num"], shift_px: [0, 64, "int"], noise_std: [0, 0.3, "num"] },
  "sim_dr.lighting": { intensity: [0.05, 5, "range"], color_temp_k: [2000, 10000, "range"], glare_p: P },
  "sim_dr.texture": { swap_p: P },
  "sim_dr.camera": { jitter_mm: [0, 50, "num"], jitter_deg: [0, 10, "num"] },
  "sim_dr.distractors": { count: [0, 10, "intrange"] },
  "sim_dr.physics": { friction_scale: [0.1, 3, "range"], mass_scale: [0.5, 2, "range"] },
  "sim_dr.sensor": { motion_blur_p: P, noise_std: [0, 0.3, "num"], occlusion_p: P, frame_drop_p: [0, 0.5, "num"] },
};

function knobProblem(value: unknown, [min, max, kind]: Knob): string | null {
  const int = kind.startsWith("int");
  const ok = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= min && x <= max && (!int || Number.isInteger(x));
  if (kind.endsWith("range")) {
    const good = Array.isArray(value) && value.length === 2 && value.every(ok) && (value[0] as number) <= (value[1] as number);
    return good ? null : `must be [low, high]${int ? " integers" : ""} with ${min} <= low <= high <= ${max}`;
  }
  return ok(value) ? null : `must be ${int ? "an integer" : "a number"} in [${min}, ${max}]`;
}

function checkBlock(where: string, block: unknown, knobs: Record<string, Knob>, problems: string[]): void {
  if (!isObj(block)) {
    problems.push(`${where} must be an object`);
    return;
  }
  for (const [key, value] of Object.entries(block)) {
    if (key === "_doc") {
      if (typeof value !== "string") problems.push(`${where}._doc must be a string`);
    } else if (!(key in knobs)) {
      problems.push(`${where}.${key} is not a known knob (known: ${Object.keys(knobs).join(", ")})`);
    } else {
      const problem = knobProblem(value, knobs[key]);
      if (problem) problems.push(`${where}.${key} ${problem}`);
    }
  }
  for (const key of Object.keys(knobs)) if (!(key in block)) problems.push(`${where}.${key} is missing`);
}

const fail = (domain: string, problems: string[]) => {
  if (problems.length) throw new Error(`${domain}: ${problems.join("; ")}`);
};

export function validateEntropy(files: Files): void {
  const problems: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const cfg = parseObject(path, text);
    problems.push(...sealedProblems(path, text));
    for (const key of Object.keys(cfg)) if (!["_doc", "video_aug", "sim_dr"].includes(key)) problems.push(`unknown block "${key}" (known: video_aug, sim_dr)`);
    if (!("video_aug" in cfg)) problems.push("video_aug block is missing");
    else checkBlock("video_aug", cfg.video_aug, ENTROPY_KNOBS.video_aug, problems);
    if ("sim_dr" in cfg) {
      const dr = cfg.sim_dr;
      if (!isObj(dr)) problems.push("sim_dr must be an object");
      else {
        for (const [key, block] of Object.entries(dr)) {
          const knobs = ENTROPY_KNOBS[`sim_dr.${key}`];
          if (key === "_doc") {
            if (typeof block !== "string") problems.push("sim_dr._doc must be a string");
          } else if (!knobs) problems.push(`unknown block "sim_dr.${key}"`);
          else checkBlock(`sim_dr.${key}`, block, knobs, problems);
        }
      }
    }
  }
  fail("entropy", problems);
}

export const POLICIES = ["act", "diffusion", "groot-n1.7"];
export const DATA_SOURCES = ["felipe_demos", "sim"];

export function validateRecipe(files: Files): void {
  const problems: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const r = parseObject(path, text);
    problems.push(...sealedProblems(path, text));
    const known = ["_doc", "policy", "lr", "batch", "epochs", "chunk", "data_mix"];
    for (const key of Object.keys(r)) if (!known.includes(key)) problems.push(`unknown key "${key}" (known: ${known.join(", ")})`);
    if (r._doc !== undefined && typeof r._doc !== "string") problems.push("_doc must be a string");
    if (!POLICIES.includes(r.policy as string)) problems.push(`policy must be one of ${POLICIES.join(", ")}`);
    const scalars: Record<string, Knob> = { batch: [1, 1024, "int"], epochs: [1, 2000, "int"], chunk: [1, 200, "int"] };
    if (!(typeof r.lr === "number" && r.lr > 0 && r.lr <= 0.01)) problems.push("lr must be a number in (0, 0.01]");
    for (const [key, knob] of Object.entries(scalars)) {
      const problem = knobProblem(r[key], knob);
      if (problem) problems.push(`${key} ${problem}`);
    }
    const mix = r.data_mix;
    if (!isObj(mix) || Object.keys(mix).length === 0) problems.push("data_mix must be an object of source weights");
    else {
      let sum = 0;
      for (const [source, weight] of Object.entries(mix)) {
        if (!DATA_SOURCES.includes(source)) problems.push(`data_mix.${source} is not a known source (known: ${DATA_SOURCES.join(", ")})`);
        if (typeof weight !== "number" || !(weight >= 0 && weight <= 1)) problems.push(`data_mix.${source} must be a weight in [0, 1]`);
        else sum += weight;
      }
      if (Math.abs(sum - 1) > 1e-6) problems.push(`data_mix weights sum to ${round(sum)}, not 1`);
    }
  }
  fail("training-recipe", problems);
}

export const TASKS = ["P4a", "P4b_A", "P4c", "P5", "LOOP"];
export const PERTURBATIONS = ["lighting", "glare", "texture", "camera", "people", "friction", "mass", "blur", "noise", "occlusion", "drops"];
export const SUCCESS_METRICS = ["success", "success_gt", "success_strict"];

function hasKey(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((v) => hasKey(v, key));
  return isObj(value) && Object.entries(value).some(([k, v]) => k === key || hasKey(v, key));
}

export function validateChaos(files: Files): void {
  const problems: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const c = parseObject(path, text);
    const stem = path.slice(path.lastIndexOf("/") + 1, -".json".length);
    problems.push(...sealedProblems(path, text));
    const known = ["_doc", "id", "task", "description", "perturbation", "success", "seeds"];
    for (const key of Object.keys(c)) if (!known.includes(key)) problems.push(`${path}: unknown key "${key}" (known: ${known.join(", ")})`);
    if (hasKey(c, "split")) problems.push(`${path}: sets a split; new scenarios join dev by construction`);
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
    if (c.seeds !== undefined) {
      const problem = knobProblem(c.seeds, [DEV_SEEDS[0], DEV_SEEDS[1], "intrange"]);
      if (problem) problems.push(`${path}: seeds ${problem}`);
    }
  }
  fail("benchmark", problems);
}

// ---------------------------------------------------------------- the adapter

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

interface Shell {
  python: string;
  labDir: string;
}

/** One pipeline call (no shell); stdout must be exactly one JSON object. */
export function callCli(shell: Shell, args: string[]): Promise<Obj> {
  return new Promise((done, failed) => {
    execFile(
      shell.python,
      ["-m", "learning.arch.cli", ...args],
      { cwd: shell.labDir, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as { code?: unknown }).code;
          failed(new Error(`dodo ${args[0]} failed (exit ${code ?? "?"}): ${String(stderr).trim().split("\n").slice(-5).join(" | ") || error.message}`));
          return;
        }
        try {
          done(parseObject(`dodo ${args[0]} stdout`, String(stdout).trim()));
        } catch (e) {
          failed(e);
        }
      },
    );
  });
}

const usdOf = (o: Obj, what: string): number => {
  if (o.usd === undefined || o.usd === null) return 0;
  if (typeof o.usd !== "number" || !(o.usd >= 0)) throw new Error(`${what}: usd must be a number >= 0`);
  return o.usd;
};

function needString(o: Obj, key: string, what: string): string {
  if (typeof o[key] !== "string" || !(o[key] as string).trim()) throw new Error(`${what}: "${key}" must be a non-empty string`);
  return o[key] as string;
}

/** Runs `make` once per cache file; returns the cached output and whether it ran now. */
async function cached(path: string, make: () => Promise<Obj>): Promise<{ out: Obj; fresh: boolean }> {
  if (existsSync(path)) return { out: JSON.parse(await readFile(path, "utf8")) as Obj, fresh: false };
  const out = await make();
  await writeFile(path, `${JSON.stringify(out, null, 1)}\n`);
  return { out, fresh: true };
}

const share = (x: unknown, what: string): number => {
  if (typeof x !== "number" || !(x >= 0 && x <= 1)) throw new Error(`${what} must be a success rate in [0, 1]`);
  return x;
};

/** Strict mapping of `bench` stdout to RunScore[]; refuses scenarios outside the request. */
export function mapBench(out: Obj, req: Pick<EvaluateRequest, "split" | "scenarios" | "reps">): RunScore[] {
  if (!Array.isArray(out.runs)) throw new Error("dodo bench: \"runs\" must be an array");
  const seen = new Set<string>();
  return out.runs.map((raw: unknown, i: number) => {
    const what = `dodo bench run ${i}`;
    if (!isObj(raw)) throw new Error(`${what}: not an object`);
    const scenario = needString(raw, "scenario", what);
    if (!req.scenarios.includes(scenario)) throw new Error(`${what}: scenario "${scenario}" is not in the requested ${req.split} split; refusing`);
    const rep = raw.rep;
    if (!Number.isInteger(rep) || (rep as number) < 1 || (rep as number) > req.reps) throw new Error(`${what}: rep must be an integer in [1, ${req.reps}]`);
    if (seen.has(`${scenario}#${rep}`)) throw new Error(`${what}: duplicate ${scenario} rep ${rep}`);
    seen.add(`${scenario}#${rep}`);
    const sim = share(raw.sim_success, `${what}: sim_success`);
    const real = raw.real_success === undefined || raw.real_success === null ? null : share(raw.real_success, `${what}: real_success`);
    if (raw.valid !== undefined && typeof raw.valid !== "boolean") throw new Error(`${what}: valid must be a boolean`);
    if (raw.seeds !== undefined) {
      const problem = knobProblem(raw.seeds, [0, Number.MAX_SAFE_INTEGER, "intrange"]);
      if (problem) throw new Error(`${what}: seeds ${problem}`);
      if (req.split !== "heldout" && (raw.seeds as number[])[1] >= HELDOUT_SEED) throw new Error(`${what}: a ${req.split} run used held-out seeds`);
    }
    return {
      scenarioId: scenario,
      rep: rep as number,
      runId: needString(raw, "run_id", what),
      score: real ?? sim,
      valid: raw.valid !== false,
      metrics: { sim, real, gap: real === null ? null : sim - real, usd: usdOf(raw, what) },
    };
  });
}

/** gen-data -> train -> bench for one candidate, caching data and policy across splits. */
export async function evaluateDodo(shell: Shell, req: EvaluateRequest): Promise<RunScore[]> {
  const cache = join(req.runDir, "dodo-cache");
  await mkdir(cache, { recursive: true });
  // The candidate's own files, else the lab's current ones (a recipe candidate keeps the lab's entropy).
  const at = (rel: string) => resolve(rel in req.candidate.files ? req.candidate.dir : shell.labDir, rel);
  const config = at(RANDOMIZATION);
  const recipe = at(RECIPE);
  const hasRecipe = existsSync(recipe);
  const dataKey = digest(await readFile(config, "utf8"));
  const gen = await cached(join(cache, `data-${dataKey}.json`), () =>
    callCli(shell, ["gen-data", "--config", config, "--out", join(cache, `data-${dataKey}`)]),
  );
  const data = needString(gen.out, "data", "dodo gen-data");
  const trainKey = digest(`${data}\0${hasRecipe ? await readFile(recipe, "utf8") : "(no recipe)"}`);
  const trained = await cached(join(cache, `train-${trainKey}.json`), () =>
    callCli(shell, ["train", "--data", data, ...(hasRecipe ? ["--recipe", recipe] : []), "--out", join(cache, `train-${trainKey}`)]),
  );
  const policy = needString(trained.out, "policy", "dodo train");
  const chaos = resolve(shell.labDir, CHAOS_DIR);
  const withChaos = req.split === "dev" && chaosIds(shell.labDir).length > 0;
  const out = await callCli(shell, [
    "bench", "--policy", policy, "--split", req.split, "--reps", String(req.reps),
    ...(withChaos ? ["--scenarios", chaos] : []),
    "--out", join(cache, `bench-${req.tag}`),
  ]);
  const runs = mapBench(out, req);
  const upstream = (gen.fresh ? usdOf(gen.out, "dodo gen-data") : 0) + (trained.fresh ? usdOf(trained.out, "dodo train") : 0);
  if (runs.length > 0 && upstream > 0) runs[0].metrics = { ...runs[0].metrics, usd: (runs[0].metrics?.usd as number) + upstream };
  return runs;
}

/** chaos-<id> stems of the lab's applied chaos scenarios (they join dev as chaos/<id>). */
export function chaosIds(labDir: string): string[] {
  const dir = join(labDir, CHAOS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => /^chaos-.+\.json$/.test(n)).sort().map((n) => n.slice(0, -".json".length));
}

function loadExam(labDir: string): Exam {
  const raw = parseObject("packs/dodo/exam.json", readFileSync(join(PACK_DIR, "exam.json"), "utf8"));
  const list = (k: string) => {
    const v = raw[k];
    if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string")) throw new Error(`exam.json: ${k} must be a non-empty list of ids`);
    return v as string[];
  };
  if (!Number.isInteger(raw.reps) || (raw.reps as number) < 1) throw new Error("exam.json: reps must be a positive integer");
  return { dev: [...list("dev"), ...chaosIds(labDir).map((id) => `chaos/${id}`)], guard: list("guard"), heldout: list("heldout"), reps: raw.reps as number };
}

// ---------------------------------------------------------------- offline drafts

const round = (x: number) => Math.round(x * 10000) / 10000;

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
    const text = `${JSON.stringify(c, null, 1)}\n`;
    if (text !== champion[path]) out.push({ label, rationale, files: { [path]: text } });
  }
  return out;
}

export function scriptedDraft(domain: Domain, champion: Files, count: number, generation: number): DraftedCandidate[] {
  const k = Math.max(1, generation);
  if (domain.name === "entropy") {
    return edits(RANDOMIZATION, champion, [
      ["sensor-noise-occlusion", "Real lab cameras drop frames, get noisy in low light and are blocked by arms and people walking by; the seed barely trains on any of it.", (c) => {
        const s = c.sim_dr.sensor;
        s.noise_std = round(Math.min(0.3, s.noise_std + 0.02 * k));
        s.occlusion_p = round(Math.min(1, s.occlusion_p + 0.2 * k));
        s.frame_drop_p = round(Math.min(0.5, s.frame_drop_p + 0.1 * k));
        c.sim_dr.distractors.count[1] = Math.min(10, c.sim_dr.distractors.count[1] + 2 * k);
      }],
      ["wider-lighting-motion-blur", "Sun through the roll-up door and polished crucibles cause glare, and arm motion blurs the wrist view; widen lighting and add blur.", (c) => {
        const l = c.sim_dr.lighting;
        l.intensity = [round(Math.max(0.05, l.intensity[0] - 0.2 * k)), round(Math.min(5, l.intensity[1] + 0.2 * k))];
        l.color_temp_k = [Math.max(2000, l.color_temp_k[0] - 500 * k), Math.min(10000, l.color_temp_k[1] + 500 * k)];
        l.glare_p = round(Math.min(1, l.glare_p + 0.2 * k));
        c.sim_dr.sensor.motion_blur_p = round(Math.min(1, c.sim_dr.sensor.motion_blur_p + 0.3 * k));
      }],
      ["stronger-video-aug", "Camera mounts get bumped and exposure drifts; more pixel shift and noise in video augmentation.", (c) => {
        const v = c.video_aug;
        v.shift_px = Math.min(64, v.shift_px + 4 * k);
        v.noise_std = round(Math.min(0.3, v.noise_std + 0.02 * k));
      }],
    ]).slice(0, count);
  }
  if (domain.name === "training-recipe") {
    return edits(RECIPE, champion, [
      ["more-felipe-demos", "Teleop demos carry the real lab's look and contact; weight them up in the data mix.", (c) => {
        const f = round(Math.min(0.9, c.data_mix.felipe_demos + 0.1 * k));
        c.data_mix = { felipe_demos: f, sim: round(1 - f) };
      }],
      ["higher-lr", "The seed learning rate is conservative for ACT at this batch size; double it.", (c) => {
        c.lr = round(Math.min(0.01, c.lr * 2 ** k) * 1e6) / 1e6;
      }],
      ["longer-training", "Wider randomization needs more passes to fit; train 50% longer.", (c) => {
        c.epochs = Math.min(2000, Math.round(c.epochs * 1.5 ** k));
      }],
    ]).slice(0, count);
  }
  if (domain.name === "benchmark") {
    const path = `${CHAOS_DIR}/chaos-roll-up-door-glare.json`;
    if (path in champion) return [];
    const scenario = {
      id: "chaos-roll-up-door-glare",
      task: "P4a",
      description: "Afternoon sun through the roll-up door: a moving glare patch on the bench and the boat, light level swinging.",
      perturbation: { glare: 0.7, lighting: 0.4 },
      success: { metric: "success_gt", criterion: "the ball rests in the boat for 2 s (the P4a station ground truth), same as nominal" },
    };
    return [{ label: "roll-up-door-glare", rationale: "No scenario stresses glare on its own; the scripted routine is unaffected by glare, so it stays fair.", files: { [path]: `${JSON.stringify(scenario, null, 1)}\n` } }].slice(0, count);
  }
  return [];
}

// ---------------------------------------------------------------- the pack

export function dodoPack(options: { labDir?: string; python?: string } = {}): Pack {
  const labDir = resolve(options.labDir ?? join(PACK_DIR, "fake"));
  const shell: Shell = { labDir, python: options.python ?? "python3" };
  const skill = (name: string) => join(PACK_DIR, "domains", name, "SKILL.md");
  return {
    name: "dodo",
    dir: PACK_DIR,
    domains: [
      { name: "entropy", kind: "student", skill: skill("entropy"), root: labDir, artifacts: [RANDOMIZATION], validate: validateEntropy,
        applyNotes: "The next gen-data run reads the new randomization.json." },
      { name: "training-recipe", kind: "student", skill: skill("training-recipe"), root: labDir, artifacts: [RECIPE], validate: validateRecipe,
        applyNotes: "The next train run reads the new train.json (train --recipe)." },
      { name: "benchmark", kind: "instrument", skill: skill("benchmark"), root: labDir, artifacts: [`${CHAOS_DIR}/chaos-*.json`], additiveOnly: true,
        validate: validateChaos, applyNotes: "A new chaos scenario joins dev as chaos/<id> (bench --scenarios) from the next lineage on." },
    ],
    exam: loadExam(labDir),
    promotion: { guardTol: 0.03, plateau: 3 },
    objective: OBJECTIVE,
    evaluate: (req) => evaluateDodo(shell, req),
    async dossier({ championRuns }) {
      const lines = ["## Sim vs real (champion, dev)", ""];
      const real = championRuns.filter((r) => typeof r.metrics?.real === "number");
      if (real.length === 0) lines.push("No real-robot evals yet: every score is sim success and the sim-to-real gap is unmeasured.");
      else {
        lines.push("| scenario | sim | real | gap |", "|---|---|---|---|");
        for (const s of [...new Set(real.map((r) => r.scenarioId))].sort()) {
          const rs = real.filter((r) => r.scenarioId === s);
          const mean = (k: string) => rs.reduce((sum, r) => sum + (r.metrics?.[k] as number), 0) / rs.length;
          lines.push(`| ${s} | ${mean("sim").toFixed(3)} | ${mean("real").toFixed(3)} | ${mean("gap").toFixed(3)} |`);
        }
      }
      return lines.join("\n");
    },
    lint: (candidate) => Object.entries(candidate).flatMap(([path, text]) => sealedProblems(path, text)),
    scriptedDraft,
  };
}

export default function pack(): Pack {
  return dodoPack({ labDir: process.env.DODO_LAB_DIR, python: process.env.DODO_PYTHON });
}
