/**
 * The recovery pack: the live recovery agent of the two-arm lab robot (arch-bench learning/arch/poc).
 *
 * The student is the agent's 4-file candidate (system.md, tools.json, notes.json, config.json; CONTRACT.md). A
 * candidate is scored by arch-bench's fleet CLI `python3 -m learning.arch.poc.receval run` on the frozen cells of the
 * exam (exam/). REC_FAKE=1 runs the pack's own same-CLI fake (fake/receval.py) instead: no boxes, no cost.
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { DossierContext, DraftedCandidate, EvaluateRequest, Files, Pack, RunScore, Split } from "../../core/pack.ts";
import { type Cell, type CellRow, FAMILIES, falseFixedGate, mapScores, type Scores } from "./score.ts";

export const PACK_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(PACK_DIR, "domains", "agent", "artifact");
export const ARTIFACTS = ["system.md", "tools.json", "notes.json", "config.json"];

// ---------------------------------------------------------------- the candidate rules (CONTRACT.md section 1)

export const PLACEHOLDERS = ["{table_cm:.1f}", "{lx:.0f}", "{ly:.0f}", "{rx:.0f}", "{ry:.0f}", "{task}", "{ball_mm:.0f}", "{tip_cm:.1f}", "{max_moves}", "{max_sim_s:.0f}"];
/** The 10 tools and their argument names (frozen in arch-bench recprompt.TOOLS; a candidate changes descriptions only). */
export const TOOL_ARGS: Record<string, string[]> = {
  look_top: ["park"],
  look_wrist: ["arm", "x_cm", "y_cm", "height_cm"],
  move: ["arm", "x_cm", "y_cm", "z_cm", "yaw_deg", "straight"],
  gripper: ["arm", "opening_mm"],
  push: ["arm", "x0_cm", "y0_cm", "x1_cm", "y1_cm", "tip_height_mm"],
  pick: ["arm", "x_cm", "y_cm", "yaw_deg", "straddle"],
  put_down: ["arm", "x_cm", "y_cm"],
  rerun_skill: [],
  park: ["arm"],
  done: ["status", "reason"],
};
/** [min, max, integer?] or the allowed strings (mirrors arch-bench reccand: the python side is the authority). */
export const CONFIG_BOUNDS: Record<string, [number, number, boolean] | string[]> = {
  max_moves: [10, 40, true],
  max_sim_s: [300, 900, false],
  max_calls: [20, 70, true],
  refusal_note_after: [2, 6, true],
  refusal_radius_cm: [1, 8, false],
  giveup_refusals: [0, 2, true],
  sensor_done_refusals: [1, 4, true],
  jev_p_done: [0.5, 0.8, false],
  handback_disagree: ["second_look", "veto"],
};
export const MAX_SYSTEM = 16000;
export const MAX_TEXT = 2000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const sameKeys = (o: Obj, keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);

function parse(path: string, text: string, problems: string[]): Obj | null {
  try {
    const v = JSON.parse(text);
    if (isObj(v)) return v;
  } catch {
    // reported below
  }
  problems.push(`${path}: must be a JSON object`);
  return null;
}

/** Structure, placeholders, frozen tool schema, bounds and sizes of the candidate files given; problems (empty = ok). */
export function candidateProblems(files: Files): string[] {
  const p: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    if (path === "system.md") {
      if (text.length > MAX_SYSTEM) p.push(`system.md: ${text.length} chars > ${MAX_SYSTEM}`);
      const rest = PLACEHOLDERS.reduce((t, ph) => t.split(ph).join(""), text);
      if (/[{}]/.test(rest)) p.push(`system.md: only these placeholders may use { or }: ${PLACEHOLDERS.join(" ")} (found "${/[^\n]{0,20}[{}][^\n]{0,20}/.exec(rest)?.[0]}")`);
    } else if (path === "tools.json") {
      const t = parse(path, text, p);
      if (!t) continue;
      if (!sameKeys(t, Object.keys(TOOL_ARGS))) p.push(`tools.json: must have exactly the tools ${Object.keys(TOOL_ARGS).join(", ")}`);
      for (const [name, v] of Object.entries(t)) {
        if (!(name in TOOL_ARGS)) continue;
        const extra = isObj(v) && Object.keys(v).some((k) => k !== "description" && k !== "args");
        if (!isObj(v) || extra || typeof v.description !== "string" || !isObj(v.args ?? {})) {
          p.push(`tools.json: ${name} must be {"description": "...", "args": {...}}`);
          continue;
        }
        if (!v.description.trim() || v.description.length > MAX_TEXT) p.push(`tools.json: ${name}.description must be 1..${MAX_TEXT} chars`);
        for (const [arg, d] of Object.entries((v.args ?? {}) as Obj)) {
          if (!TOOL_ARGS[name].includes(arg)) p.push(`tools.json: ${name} has no argument "${arg}" (it has: ${TOOL_ARGS[name].join(", ") || "none"})`);
          else if (typeof d !== "string" || d.length > MAX_TEXT) p.push(`tools.json: ${name}.args.${arg} must be a string <= ${MAX_TEXT} chars`);
        }
      }
    } else if (path === "notes.json") {
      const n = parse(path, text, p);
      if (!n) continue;
      if (!sameKeys(n, FAMILIES)) p.push(`notes.json: must have exactly the keys ${FAMILIES.join(", ")}`);
      for (const [k, v] of Object.entries(n)) if (typeof v !== "string" || v.length > MAX_TEXT) p.push(`notes.json: ${k} must be a string <= ${MAX_TEXT} chars`);
    } else if (path === "config.json") {
      const c = parse(path, text, p);
      if (!c) continue;
      if (!sameKeys(c, Object.keys(CONFIG_BOUNDS))) p.push(`config.json: must have exactly the keys ${Object.keys(CONFIG_BOUNDS).join(", ")}`);
      for (const [k, bound] of Object.entries(CONFIG_BOUNDS)) {
        const v = c[k];
        if (!(k in c)) continue;
        if (Array.isArray(bound) && typeof bound[0] === "string") {
          if (!(bound as string[]).includes(v as string)) p.push(`config.json: ${k} must be one of ${(bound as string[]).join(", ")}`);
        } else {
          const [lo, hi, int] = bound as [number, number, boolean];
          // python reads 25.0 as a float, which its int check refuses
          const floatText = int && new RegExp(`"${k}"\\s*:\\s*-?\\d+[.eE]`).test(text);
          if (typeof v !== "number" || !(v >= lo && v <= hi) || (int && !Number.isInteger(v)) || floatText) p.push(`config.json: ${k} must be ${int ? "an integer" : "a number"} in [${lo}, ${hi}]`);
        }
      }
    } else p.push(`${path}: not a candidate file`);
  }
  return p;
}

export const CONDITIONS = [
  "camera_dropout", "camera_noise", "cart_offset", "different_ball", "distractors_near", "friction_low", "light_change", "nominal",
  "nudge_ball", "nudge_boat", "obstacle_mid_reach", "pose_far", "camera_dropouts", "cart_parked_badly", "hand_block_path",
  "hand_steal_relocate", "light_flicker", "missing_object", "stall_long", "stall_short",
];
const LEAKS: RegExp[] = [
  /(?<!\d)(?:94|93|92|90|95)\d{4}(?!\d)/g,
  /s9\d{5}/gi,
  /v2:[a-z_]+/gi,
  new RegExp(CONDITIONS.join("|"), "gi"),
  /simulat\w*|referee|ground truth|gt_|isaac|physx|\bseed\w*|\bexams?\b|held-out|heldout|hegemon|benchmark/gi,
];

/** Exam leaks in candidate text: cell ids, condition names, and words about how the agent is tested (seed words allowed). */
export function leakProblems(files: Files, seedText: string): string[] {
  const seed = seedText.toLowerCase();
  const out: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const hits = new Set(LEAKS.flatMap((re) => [...text.matchAll(re)].map((m) => m[0])).filter((w) => !seed.includes(w.toLowerCase())));
    for (const w of hits) out.push(`${path}: "${w}" names an exam cell or how the agent is tested; refused`);
  }
  return out;
}

// ---------------------------------------------------------------- exam + evaluate

export interface RecoveryExam {
  dev: string[];
  guard: string[];
  heldout: string[];
  reps: number;
  expected: { dev: number; guard: number };
  heldout_cells: string;
}

export function loadExam(): RecoveryExam {
  const e = JSON.parse(readFileSync(join(PACK_DIR, "exam", "exam.json"), "utf8")) as RecoveryExam;
  const ok = (split: Split, ids: string[]) => Array.isArray(ids) && ids.length > 0 && ids.every((id) => (split === "guard" ? id === "guard/passed" : FAMILIES.includes(id.slice(split.length + 1)) && id.startsWith(`${split}/`)));
  for (const split of ["dev", "guard", "heldout"] as const) if (!ok(split, e[split])) throw new Error(`exam.json: bad ${split} scenario list`);
  if (e.reps !== 1 || !isAbsolute(e.heldout_cells ?? "")) throw new Error("exam.json: reps must be 1 and heldout_cells an absolute path");
  return e;
}

const readJson = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, "utf8")) as T;

/** The split's cells file. Held-out (outside the pack, sealed) is read only for split heldout. */
export function cellsFile(split: Split, exam: RecoveryExam): string {
  if (split !== "heldout") return join(PACK_DIR, "exam", `${split}_cells.json`);
  if (!existsSync(exam.heldout_cells)) throw new Error(`held-out cells ${exam.heldout_cells} do not exist: the vault is not sealed yet`);
  return exam.heldout_cells;
}

export interface Options {
  fake?: boolean;
  archRepo?: string;
  boxes?: string;
  skillDir?: string;
  python?: string;
  /** Tests only: a held-out cells file instead of exam.json's sealed one. */
  heldoutCells?: string;
}

/** One receval call; output appended to <out>/<tag>.log. No timeout: an arm runs for hours (resumable). */
function runReceval(cmd: string[], cwd: string, log: string): Promise<void> {
  const fd = openSync(log, "a");
  return new Promise<void>((done, failed) => {
    const child = spawn(cmd[0], cmd.slice(1), { cwd, stdio: ["ignore", fd, fd], env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    child.on("error", failed);
    child.on("close", (code) => {
      if (code === 0) return done();
      const tail = readFileSync(log, "utf8").trim().split("\n").slice(-5).join(" | ");
      failed(new Error(`receval exited ${code}: ${tail}`));
    });
  }).finally(() => closeSync(fd));
}

export async function evaluateRecovery(req: EvaluateRequest, exam: RecoveryExam, o: Options): Promise<RunScore[]> {
  const cells = cellsFile(req.split, exam);
  const out = join(req.runDir, "receval");
  const scoresPath = join(out, req.tag, "scores.json");
  await mkdir(out, { recursive: true });
  if (!existsSync(scoresPath)) {
    const args = ["run", "--cells", cells, "--arm", "agent", "--candidate", req.candidate.dir, "--tag", req.tag, "--out", out,
      "--boxes", o.boxes ?? join(req.runDir, "boxes.txt"), "--harness", join(PACK_DIR, "exam", "harness.json")];
    const python = o.python ?? "python3";
    const archRepo = o.archRepo ?? join(homedir(), "exowatt/_work/arch-bench/repo");
    await (o.fake
      ? runReceval([python, join(PACK_DIR, "fake", "receval.py"), ...args], PACK_DIR, join(out, `${req.tag}.log`))
      : runReceval([python, "-m", "learning.arch.poc.receval", ...args], archRepo, join(out, `${req.tag}.log`)));
  }
  const scores = await readJson<Scores>(scoresPath);
  if (scores.tag !== req.tag || scores.arm !== "agent") throw new Error(`${scoresPath}: tag/arm ${scores.tag}/${scores.arm}, expected ${req.tag}/agent`);
  return mapScores(scores, req.split, await readJson<CellRow[]>(cells), req.tag);
}

// ---------------------------------------------------------------- dossier (dev arms only; never held-out, never transcript.jsonl)

export const DOSSIER_CAP = 150000;
const cut = (s: unknown, k = 240) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > k ? `${t.slice(0, k)}...` : t;
};
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : 0);
const fixed = (c: Cell) => c.triggered && c.success;
const movesOf = (c: Cell) => c.recoveries?.reduce((s, r) => s + (r.moves ?? 0), 0) ?? 0;
const DEV_ARM = /^g\d+-.*dev$/;

function totals(cells: Cell[]) {
  const v = cells.filter((c) => c.valid);
  const count = (f: (c: Cell) => boolean) => v.filter(f).length;
  return {
    cells: cells.length, valid: v.length, success: count((c) => c.success), triggered: count((c) => c.triggered), fixed: count(fixed),
    notFixed: count((c) => c.triggered && !c.success), falseFixed: count((c) => c.false_fixed), loss: count((c) => c.agent_loss),
    calls: v.reduce((s, c) => s + (c.calls ?? 0), 0), medianMoves: median(v.filter((c) => c.triggered).map(movesOf)),
  };
}

/** A moves.json under the arm's dir (refuses anything else, e.g. a transcript or a path that escapes). */
function readMoves(armDir: string, rel: string): { tool?: string; args?: unknown; ok?: boolean; text?: string }[] {
  const path = normalize(rel);
  if (isAbsolute(path) || path.startsWith("..") || !path.endsWith("moves.json")) return [];
  try {
    const m = JSON.parse(readFileSync(join(armDir, path), "utf8"));
    return Array.isArray(m?.moves) ? m.moves : [];
  } catch {
    return [];
  }
}

/** receval's per-cell sim outcome label (scoring only; never shown to the agent). Local so score.ts (exam digest) stays frozen. */
type DossierCell = Cell & { referee?: { failure_mode?: string | null; ball_start?: string | null; ball_end?: string | null } };

/** The trigger (first message) from its pole-camera paragraph on, else its tail. */
function triggerTail(text: unknown): string {
  const t = String(text ?? "");
  const i = t.indexOf("What the pole camera");
  return cut(i >= 0 ? t.slice(i) : t.slice(-900), 900);
}

function cellBlock(armDir: string, c: DossierCell): string {
  const lines = [`### ${c.condition} s${c.seed} (${c.family})${c.false_fixed ? " FALSE FIXED" : ""}${c.agent_loss ? " AGENT LOSS" : ""}`];
  (c.recoveries ?? []).forEach((r, i) => {
    lines.push(`- recovery ${i + 1}: routine failure "${cut(r.failure, 300)}"`);
    const file = c.moves_files?.[i];
    for (const m of file ? readMoves(armDir, file) : []) {
      if (m.tool === "(trigger)") {
        lines.push(`  - first message: ${triggerTail(m.text)}`);
        continue;
      }
      lines.push(`  - ${m.tool}(${cut(JSON.stringify(m.args ?? {}), 160)}) ${m.ok === false ? "FAILED" : "ok"}: ${cut(m.text, m.ok === false ? 420 : 240)}`);
    }
    lines.push(`  - end: ${r.status}, ${r.moves ?? "?"} moves, ${r.calls ?? "?"} calls, ${r.sim_s ?? "?"} s, by ${r.handback_by ?? "?"}: ${cut(r.reason, 300)}`);
  });
  lines.push(`- episode: ${c.success ? "success" : "FAILED"}, ${c.calls ?? "?"} calls, ${c.tokens ?? "?"} tokens`);
  const ref = c.referee;
  if (ref)
    lines.push(`- outcome label (scoring only; the agent never sees it): ball at recovery start: ${ref.ball_start ?? "?"}, at the end: ${ref.ball_end ?? "?"}, failure mode: ${ref.failure_mode || "none"}`);
  return lines.join("\n");
}

export async function recoveryDossier(ctx: Pick<DossierContext, "championRuns" | "runDir" | "memory"> & { champion?: { id: string } }, vault: string): Promise<string> {
  const tag = ctx.championRuns[0]?.runId.split(":")[0] ?? "";
  if (!/^g\d+-/.test(tag)) return "(no champion dev arm on record)";
  const base = join(ctx.runDir, "receval");
  const scores = await readJson<Scores>(join(base, tag, "scores.json"));
  const cells = scores.cells;
  const t = totals(cells);
  const out = [
    `## Champion dev arm ${tag}`, "",
    `${t.valid}/${t.cells} valid cells: ${t.success} succeeded; the agent was called on ${t.triggered}, fixed ${t.fixed}, not fixed ${t.notFixed}; ` +
      `${t.falseFixed} false fixed, ${t.loss} agent losses. Cost: ${t.calls} model calls, median ${t.medianMoves} moves per triggered cell.`, "",
    "| family | cells | success | triggered | fixed | not fixed | false fixed | median moves |", "|---|---|---|---|---|---|---|---|",
  ];
  for (const f of FAMILIES) {
    const x = totals(cells.filter((c) => c.family === f));
    out.push(`| ${f} | ${x.valid} | ${x.success} | ${x.triggered} | ${x.fixed} | ${x.notFixed} | ${x.falseFixed} | ${x.medianMoves} |`);
  }
  const arms = existsSync(base) ? readdirSync(base).filter((d) => DEV_ARM.test(d) && existsSync(join(base, d, "scores.json"))).sort() : [];
  if (arms.length > 1) {
    out.push("", "## Dev arms of this lineage", "", "| arm | label | success | triggered | fixed | false fixed | calls |", "|---|---|---|---|---|---|---|");
    for (const arm of arms) {
      const x = totals((await readJson<Scores>(join(base, arm, "scores.json"))).cells);
      const id = arm.slice(arm.indexOf("-") + 1, -"-dev".length);
      const label = arm === "g0-dev" ? "seed" : (ctx.memory.find((m) => m.id === id)?.label ?? "?");
      out.push(`| ${arm}${arm === tag || id === ctx.champion?.id ? " (champion)" : ""} | ${label} | ${x.success} | ${x.triggered} | ${x.fixed} | ${x.falseFixed} | ${x.calls} |`);
    }
  }
  const armDir = join(base, tag);
  const notFixed = cells.filter((c) => c.valid && c.triggered && !c.success);
  const costly = cells.filter((c) => c.valid && fixed(c)).sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0) || (b.calls ?? 0) - (a.calls ?? 0)).slice(0, 10);
  const blocks = [
    `\n## Triggered and not fixed (all ${notFixed.length}): tool sequences, replies cut to 240 chars (failed or refused: 420)`,
    ...notFixed.map((c) => cellBlock(armDir, c)),
    `\n## The ${costly.length} most expensive fixed cells (by tokens)`,
    ...costly.map((c) => cellBlock(armDir, c)),
  ];
  let text = out.join("\n");
  for (const [i, b] of blocks.entries()) {
    if (text.length + b.length + 1 > DOSSIER_CAP - 100) {
      text += `\n\n(${blocks.length - i} more section(s) cut: ${DOSSIER_CAP}-char cap)`;
      break;
    }
    text += `\n${b}`;
  }
  if (text.includes("heldout/") || text.includes(vault)) throw new Error("recovery dossier carries a held-out id or a vault path; refusing");
  return text;
}

// ---------------------------------------------------------------- offline drafts (--drafter scripted)

export function scriptedDraft(_domain: unknown, champion: Files, count: number, generation: number): DraftedCandidate[] {
  const sys = champion["system.md"] ?? "";
  const cfg = JSON.parse(champion["config.json"] ?? "{}");
  const line = (word: string) => `${sys}\n\n${word} (scripted smoke draft, generation ${generation})`;
  const drafts: DraftedCandidate[] = [
    { label: "fake-better", rationale: "Smoke draft: the fake evaluator fixes ~0.9 of triggered cells for this text.", files: { "system.md": line("FAKE_BETTER") } },
    { label: "fake-worse", rationale: "Smoke draft: the fake evaluator fixes ~0.5 of triggered cells for this text.", files: { "system.md": line("FAKE_WORSE") } },
    { label: "neutral-budget", rationale: "Smoke draft: one more move of budget; the fake scores it like the champion.",
      files: { "config.json": `${JSON.stringify({ ...cfg, max_moves: Math.min(40, (cfg.max_moves ?? 25) + 1) }, null, 1)}\n` } },
  ];
  return drafts.slice(0, count);
}

// ---------------------------------------------------------------- the pack

export const OBJECTIVE = `## Lineage objective (recovery)

The score is the share of dev cells (episodes where the scripted routine failed before) that end in success, paired
cell by cell against the champion; the agent is called only when the routine and its supervisor fail, so only those
cells can move. Fatal regardless of the gain: more false "fixed" hand-backs than the champion (the agent said fixed
and the episode failed), and any guard loss (a cell the routine normally passes where the agent causes a false fixed,
knocks the ball off the bench or moves the dish or boat more than 10 mm). Stay inside the bounds: the 10 frozen tools
and their arguments, the exact prompt placeholders, the config ranges, no exam names, ids or words about testing.`;

export function recoveryPack(o: Options = {}): Pack {
  const exam = { ...loadExam(), ...(o.heldoutCells ? { heldout_cells: o.heldoutCells } : {}) };
  const skill = (name: string) => join(o.skillDir ?? join(PACK_DIR, "domains", "agent"), name);
  const seedText = ARTIFACTS.map((a) => (existsSync(join(ROOT, a)) ? readFileSync(join(ROOT, a), "utf8") : "")).join("\n");
  const validate = (files: Files) => {
    const p = candidateProblems(files);
    if (p.length) throw new Error(`recovery candidate: ${p.join("; ")}`);
  };
  const domain = (name: string, file: string) => ({ name, kind: "student" as const, skill: skill(file), root: ROOT, artifacts: ARTIFACTS, validate,
    applyNotes: "The next receval arm (recplans --candidate) carries the new files to the boxes." });
  return {
    name: "recovery",
    dir: PACK_DIR,
    domains: [domain("agent", "SKILL.md"), domain("agent-miss", "SKILL-miss.md")],
    exam: { dev: exam.dev, guard: exam.guard, heldout: exam.heldout, reps: 1, expected: exam.expected },
    promotion: { confidence: 0.9, resamples: 4000, seed: 7, paired: true, guardTol: 0, plateau: 3 },
    objective: OBJECTIVE,
    frozen: ["exam/exam.json", "exam/dev_cells.json", "exam/guard_cells.json", "exam/harness.json", "score.ts"].map((p) => join(PACK_DIR, p)),
    frozenRoots: { pack: PACK_DIR },
    evaluate: (req) => evaluateRecovery(req, exam, o),
    dossier: (ctx) => recoveryDossier(ctx, dirname(exam.heldout_cells)),
    lint: (candidate) => [...candidateProblems(candidate), ...leakProblems(candidate, seedText)],
    gate: (candidate, incumbent) => falseFixedGate(candidate, incumbent),
    scriptedDraft,
  };
}

export default function pack(): Pack {
  const env = process.env;
  return recoveryPack({ fake: env.REC_FAKE === "1", archRepo: env.REC_ARCH_REPO, boxes: env.REC_BOXES, skillDir: env.REC_SKILL_DIR });
}
