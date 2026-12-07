/**
 * The loop (lineage 21's climb.py, domain-agnostic):
 *
 *   gen 0   the seed (the domain's current artifacts) on dev + guard
 *   gen n   dossier (dev only) -> draft K -> validate -> screen -> dev eval
 *           -> paired bootstrap gate vs the champion's unbiased dev runs
 *           -> best passer's guard gate vs the gen-0 incumbent -> promote
 *           (a promoted champion is re-evaluated once on dev before it
 *           becomes the bar: its promotion runs won a selection)
 *   stop    STOP file, budget, plateau, or the bar on dev
 *   final   the lineage's ONE held-out touch, under a pre-registered
 *           ADOPTION-RULE.md; it decides adoption and never selects.
 *
 * Generations never see held-out: evaluate refuses it outside `final`, and
 * the dossier is checked for held-out ids before it reaches the drafter.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { type Candidate, candidateId, draftCandidates, type DraftAttempt, type ModelRequest } from "./drafter.ts";
import { assertDomainFiles, assertNoHeldout, examDigest, examLeaks, loadDomainFiles } from "./fairness.ts";
import { tryAppendLedgerEvents } from "./ledger.ts";
import type { CandidateRef, Domain, DraftMeta, Files, MemoryEntry, Pack, PromotionRule, RunScore, Split } from "./pack.ts";
import { draftFieldsFor, RESERVED_DRAFT_FIELDS } from "./pack.ts";
import { appendSpend, spendTotal } from "./spend.ts";
import {
  categoryMeans,
  compare,
  DEFAULT_PROMOTION,
  guardGate,
  partObjectives,
  partsGate,
  ruleObjective,
  scoreMean,
  selectionGate,
  type Comparison,
} from "./stats.ts";

export interface State {
  pack: string;
  domain: string;
  examDigest: string;
  seed: CandidateRef & { devRuns: RunScore[]; guardRuns: RunScore[] };
  champion: CandidateRef & { sinceGen: number };
  championRuns: RunScore[];
  incumbentGuard: number;
  needsReeval: boolean;
  promotions: { gen: number; id: string; label: string }[];
  memory: MemoryEntry[];
  streak: number;
  gen: number;
  finalStarted?: string;
}

export interface Context {
  pack: Pack;
  domain: Domain;
  runDir: string;
  rule: PromotionRule;
  log(line: string): void;
}

export function makeContext(pack: Pack, domainName: string, runDir: string, log?: (line: string) => void): Context {
  const domain = pack.domains.find((d) => d.name === domainName);
  if (!domain) throw new Error(`pack ${pack.name} has no domain "${domainName}" (has: ${pack.domains.map((d) => d.name).join(", ")})`);
  return {
    pack,
    domain,
    runDir,
    rule: { ...DEFAULT_PROMOTION, ...pack.promotion },
    log:
      log ??
      ((line) => {
        const stamped = `${new Date().toISOString()} ${line}`;
        process.stderr.write(`${stamped}\n`);
      }),
  };
}

const statePath = (ctx: Context) => join(ctx.runDir, "state.json");

export async function loadState(ctx: Context): Promise<State | null> {
  return existsSync(statePath(ctx)) ? (JSON.parse(await readFile(statePath(ctx), "utf8")) as State) : null;
}

async function saveState(ctx: Context, state: State): Promise<void> {
  await writeJson(statePath(ctx), state);
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(value, null, 1)}\n`);
  await rename(`${path}.tmp`, path);
}

/** The declared manifest fields a candidate.json keeps: only the pack's names (Pack.draftFields), never a core key. */
function declaredFields(declared: Record<string, unknown> | undefined, names: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(declared ?? {}).filter(([k]) => k in names && !RESERVED_DRAFT_FIELDS.includes(k)));
}

async function writeCandidate(dir: string, files: Files, meta: Record<string, unknown>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, relative)), { recursive: true });
    await writeFile(join(dir, relative), content);
  }
  await writeJson(join(dir, "candidate.json"), meta);
}

/** One arm on one split, cached by tag (a crashed lineage resumes without re-running). */
export async function evaluateArm(
  ctx: Context,
  candidate: CandidateRef,
  split: Split,
  tag: string,
  phase: "generation" | "final" = "generation",
): Promise<RunScore[]> {
  if (split === "heldout" && phase !== "final") throw new Error("held-out is touched once, by `final`; a generation may not evaluate it");
  const cache = join(ctx.runDir, "evals", `${tag}.json`);
  if (existsSync(cache)) return JSON.parse(await readFile(cache, "utf8")) as RunScore[];
  const scenarios = ctx.pack.exam[split];
  if (scenarios.length === 0) throw new Error(`exam split ${split} is empty`);
  const runs = await ctx.pack.evaluate({
    domain: ctx.domain,
    candidate,
    split,
    scenarios,
    reps: ctx.pack.exam.reps,
    tag,
    runDir: ctx.runDir,
  });
  const foreign = runs.find((r) => !scenarios.includes(r.scenarioId));
  if (foreign) throw new Error(`${tag}: evaluator returned scenario "${foreign.scenarioId}" outside split ${split}`);
  const usd = runs.reduce((sum, r) => sum + (typeof r.metrics?.usd === "number" ? r.metrics.usd : 0), 0);
  await appendSpend(ctx.runDir, { what: tag, phase: "evaluate", usd });
  await writeJson(cache, runs);
  return runs;
}

const valid = (runs: RunScore[]) => runs.filter((r) => r.valid);
/** The number of runs a complete arm of `split` has: the exam's `expected` count when the pack declares one (uneven
 * reps per scenario), else split length x reps. */
export const expectedRuns = (exam: Context["pack"]["exam"], split: Split): number =>
  exam.expected?.[split] ?? exam[split].length * exam.reps;
/** The share of an arm's expected runs that must be valid for the arm to count (gen 0's seed arms, a candidate's dev arm). */
export const ARM_COMPLETE_FRAC = 0.9;
/** The arm bar: at least ARM_COMPLETE_FRAC of `split`'s expected runs are valid (exported so a pack applies the same bar). */
export const armComplete = (exam: Context["pack"]["exam"], runs: RunScore[], split: Split): boolean =>
  valid(runs).length >= ARM_COMPLETE_FRAC * expectedRuns(exam, split);
const complete = (ctx: Context, runs: RunScore[], split: Split) => armComplete(ctx.pack.exam, runs, split);

export async function startLineage(ctx: Context): Promise<State> {
  const existing = await loadState(ctx);
  if (existing) return existing;
  if (ctx.domain.kind !== "student") {
    throw new Error(`${ctx.domain.name} is an instrument domain: it is proposed (\`propose\`), never climbed against its own score`);
  }
  const files = await loadDomainFiles(ctx.domain);
  const seedDir = join(ctx.runDir, "seed");
  const id = `g0-${ctx.pack.name}-${ctx.domain.name}-seed`;
  await writeCandidate(seedDir, files, { id, label: "seed", rationale: "the domain's current artifacts" });
  const seed: CandidateRef = { id, label: "seed", dir: seedDir, files };
  const devRuns = await evaluateArm(ctx, seed, "dev", "g0-dev");
  const guardRuns = await evaluateArm(ctx, seed, "guard", "g0-guard");
  if (!complete(ctx, devRuns, "dev") || !complete(ctx, guardRuns, "guard")) {
    throw new Error("gen 0 incomplete: fewer than 90% of the seed's dev/guard runs are valid");
  }
  const state: State = {
    pack: ctx.pack.name,
    domain: ctx.domain.name,
    examDigest: await examDigest(ctx.pack),
    seed: { ...seed, devRuns: valid(devRuns), guardRuns: valid(guardRuns) },
    champion: { ...seed, sinceGen: 0 },
    championRuns: valid(devRuns),
    incumbentGuard: scoreMean(valid(guardRuns)),
    needsReeval: false,
    promotions: [],
    memory: [],
    streak: 0,
    gen: 0,
  };
  await saveState(ctx, state);
  ctx.log(
    `gen 0 seed: dev objective ${ruleObjective(state.championRuns, ctx.rule).toFixed(3)}${partsNote(state.championRuns, ctx.rule)}, dev score ${scoreMean(state.championRuns).toFixed(4)}, guard ${state.incumbentGuard.toFixed(4)}`,
  );
  await tryAppendLedgerEvents(ctx.runDir, [
    {
      side: "student",
      actor: "hegemon",
      kind: "lineage-started",
      subject: id,
      summary: `${ctx.pack.name}/${ctx.domain.name} lineage started; exam ${state.examDigest} frozen`,
      generation: 0,
      examDigestAfter: state.examDigest,
    },
  ]);
  return state;
}

/** " (known 0.912, first_time 0.433)" with rule.parts; "" without. */
function partsNote(runs: RunScore[], rule: Context["rule"]): string {
  const p = partObjectives(runs, rule);
  return Object.keys(p).length ? ` (${Object.entries(p).map(([k, v]) => `${k} ${v.toFixed(3)}`).join(", ")})` : "";
}

/** Fail closed: no scenario id of an opaque part reaches the drafter (aggregate numbers only). */
export function assertNoOpaque(rule: Context["rule"], runs: RunScore[], text: string, what: string): void {
  const opaque = new Set(Object.entries(rule.parts ?? {}).filter(([, p]) => p.opaque).map(([k]) => k));
  if (opaque.size === 0) return;
  const hit = [...new Set(runs.filter((r) => r.part !== undefined && opaque.has(r.part)).map((r) => r.scenarioId))].find(
    (id) => id.length >= 4 && text.includes(id),
  );
  if (hit) throw new Error(`${what} carries the opaque-part scenario "${hit}"; refusing to send it to the drafter`);
}

function table(runs: RunScore[]): string {
  const cats = Object.keys(categoryMeans(runs));
  const lines = [`| scenario | runs | score | ${cats.join(" | ")} |`, `|---|---|---|${cats.map(() => "---|").join("")}`];
  for (const s of [...new Set(runs.map((r) => r.scenarioId))].sort()) {
    const rs = runs.filter((r) => r.scenarioId === s);
    const m = categoryMeans(rs);
    lines.push(`| ${s} | ${rs.length} | ${scoreMean(rs).toFixed(3)} | ${cats.map((c) => m[c].toFixed(2)).join(" | ")} |`);
  }
  return lines.join("\n");
}

export async function buildDossier(ctx: Context, state: State, generation: number): Promise<string> {
  const champ = state.championRuns;
  const opaque = new Set(Object.entries(ctx.rule.parts ?? {}).filter(([, p]) => p.opaque).map(([k]) => k));
  const shown = opaque.size ? champ.filter((r) => !(r.part !== undefined && opaque.has(r.part))) : champ;
  const partLine = Object.keys(ctx.rule.parts ?? {}).length
    ? ` Objective parts: ${Object.entries(partObjectives(champ, ctx.rule)).map(([k, v]) => `${k} ${v.toFixed(3)}${opaque.has(k) ? " (aggregate only)" : ""}`).join(", ")}.`
    : "";
  const parts = [
    `## Champion ${state.champion.id} "${state.champion.label}" (since gen ${state.champion.sinceGen})`,
    "",
    `Dev objective ${ruleObjective(champ, ctx.rule).toFixed(3)}, dev score ${scoreMean(shown).toFixed(4)}.${partLine} Per scenario (means over runs${opaque.size ? `; ${[...opaque].join(", ")} not listed` : ""}):`,
    "",
    table(shown),
    "",
  ];
  if (state.memory.length > 0) {
    parts.push("## Candidate memory (binding: do not re-propose a falsified mechanism without new evidence)", "");
    for (const m of state.memory) {
      parts.push(
        `- gen ${m.gen} ${m.id} "${m.label}": objective ${m.delta >= 0 ? "+" : ""}${m.delta.toFixed(3)} (CI90 ${m.ci[0].toFixed(3)}..${m.ci[1].toFixed(3)}), score ${m.scoreDelta >= 0 ? "+" : ""}${m.scoreDelta.toFixed(4)}` +
          (Object.keys(m.categories).length ? `, ${Object.entries(m.categories).map(([c, d]) => `${c} ${d >= 0 ? "+" : ""}${d.toFixed(2)}`).join(", ")}` : "") +
          (m.parts && Object.keys(m.parts).length ? `, parts ${Object.entries(m.parts).map(([c, d]) => `${c} ${d >= 0 ? "+" : ""}${d.toFixed(3)}`).join(", ")}` : "") +
          `; ${m.verdict}. Hypothesis: ${m.rationale.slice(0, 600)}`,
      );
    }
    parts.push("");
  }
  const extra = ctx.pack.dossier
    ? await ctx.pack.dossier({ generation, domain: ctx.domain, champion: state.champion, championRuns: champ, memory: state.memory, runDir: ctx.runDir })
    : "";
  const dossier = [...parts, extra].join("\n");
  assertNoHeldout(ctx.pack.exam, dossier, "the dossier");
  assertNoOpaque(ctx.rule, champ, dossier, "the dossier");
  return dossier;
}

export interface GenerationOptions {
  count: number;
  model: ModelRequest;
  screen?: (candidates: CandidateRef[], champion: CandidateRef, generation: number) => Promise<string[]>;
}

export interface GenerationRecord {
  gen: number;
  championBefore: string;
  candidates: { id: string; label: string; screenedOut?: boolean; compare?: Comparison; gate?: string[]; passed?: boolean }[];
  guard: { candidate: string; guard: number; incumbent: number; passed: boolean } | null;
  winner: string | null;
  at: string;
  /** Pack.voidGeneration's reason: the generation is void (no promotion, champion not retained, streak unchanged). */
  void?: string;
}

async function reevaluate(ctx: Context, state: State): Promise<void> {
  const n = state.gen + 1;
  const runs = await evaluateArm(ctx, state.champion, "dev", `g${n}-champ`);
  state.championRuns = valid(runs);
  state.needsReeval = false;
  await saveState(ctx, state);
  ctx.log(`gen ${n} champion re-evaluation: dev objective ${ruleObjective(state.championRuns, ctx.rule).toFixed(3)}${partsNote(state.championRuns, ctx.rule)}`);
}

export async function runGeneration(ctx: Context, state: State, options: GenerationOptions): Promise<GenerationRecord> {
  const digest = await examDigest(ctx.pack);
  if (digest !== state.examDigest) {
    throw new Error(`exam drift: digest ${digest} != frozen ${state.examDigest}; an instrument change needs a new lineage`);
  }
  if (state.needsReeval) await reevaluate(ctx, state);
  const n = state.gen + 1;
  const gdir = join(ctx.runDir, "gens", `gen-${n}`);
  const recordPath = join(gdir, "record.json");
  if (existsSync(recordPath)) {
    throw new Error(
      `inconsistent generation state: ${recordPath} already exists while state.json is still at gen ${state.gen} ` +
        `(likely crash between record.json and state.json writes); refusing to re-run, advance, or release final until reconciled`,
    );
  }
  const champion = state.champion;
  const resumed = await resumeDrafted(ctx, gdir);
  if (resumed) return evaluateGeneration(ctx, state, options, n, gdir, recordPath, champion, resumed);
  const dossier = await buildDossier(ctx, state, n);
  await mkdir(gdir, { recursive: true });
  await writeFile(join(gdir, "dossier.md"), dossier);
  const validate = (files: Files, meta?: DraftMeta): string[] => {
    try {
      assertDomainFiles(ctx.domain, files, champion.files, ctx.pack.frozen);
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)];
    }
    return [...examLeaks(ctx.pack.exam, files, champion.files),
      ...((meta ? ctx.pack.lint?.(files, champion.files, ctx.domain, meta) : ctx.pack.lint?.(files, champion.files, ctx.domain)) ?? [])];
  };
  // Pack.draftFields: manifest fields the drafter may declare (absent or {}: the prompt exactly as before)
  const fields = draftFieldsFor(ctx.pack, ctx.domain);
  // The pack's required drafts (Pack.requiredDrafts) take their slots first, linted first; without the hook: [].
  const required = await requiredCandidates(ctx, n, gdir, champion.files, options.count, validate);
  const remaining = options.count - required.length;
  const drafted =
    remaining > 0
      ? await draftCandidates(options.model, {
          generation: n,
          count: remaining,
          domainName: ctx.domain.name,
          skill: await readFile(ctx.domain.skill, "utf8"),
          objective: ctx.pack.objective,
          artifacts: ctx.domain.artifacts,
          champion: champion.files,
          dossier,
          validate,
          ...(Object.keys(fields).length > 0 ? { fields } : {}),
          ...(required.length > 0 ? { taken: required.map((c) => ({ label: c.label, rationale: c.rationale })) } : {}),
          onAttempt: async (attempt: DraftAttempt) => {
            await writeFile(join(gdir, "draft-attempts.jsonl"), `${JSON.stringify(attempt)}\n`, { flag: "a" });
          },
        })
      : [];
  const candidates: (CandidateRef & { rationale: string })[] = [];
  const requiredIds = new Set(required.map((c) => c.id));
  for (const c of [...required, ...drafted.filter((d) => !requiredIds.has(d.id))]) {
    // A candidate carries the whole artifact set: unchanged champion files plus its edits.
    const files = { ...champion.files, ...c.files };
    const dir = join(gdir, "cands", c.id);
    await writeCandidate(dir, files, {
      ...declaredFields(c.fields, fields),
      id: c.id,
      label: c.label,
      rationale: c.rationale,
      changed: Object.keys(c.files),
      ...(requiredIds.has(c.id) ? { required: true } : {}),
    });
    candidates.push({ id: c.id, label: c.label, dir, files, rationale: c.rationale });
  }
  // drafted.json marks the candidate set complete: a lineage that dies after this point resumes the same candidates
  // (their rounds, arms and caches) instead of drafting a new set.
  await writeJson(join(gdir, "drafted.json"), { gen: n, ids: candidates.map((c) => c.id), at: new Date().toISOString() });
  ctx.log(`gen ${n} drafted: ${candidates.map((c) => `${c.id} "${c.label}"${requiredIds.has(c.id) ? " (required by the pack)" : ""}`).join("; ")}`);
  await tryAppendLedgerEvents(
    ctx.runDir,
    candidates.map((c) => ({
      side: "student" as const,
      actor: "hegemon",
      kind: "candidate-drafted" as const,
      subject: c.id,
      summary: `gen ${n} drafted "${c.label}"${requiredIds.has(c.id) ? " (required by the pack)" : ""}`,
      generation: n,
    })),
  );
  return evaluateGeneration(ctx, state, options, n, gdir, recordPath, champion, candidates);
}

/**
 * The pack's required drafts for generation n (Pack.requiredDrafts): each reduced to the files that differ from the
 * champion and validated like a draft, in order, before the drafter runs; a refused or duplicate one is dropped, and at
 * most `count` are kept. Every outcome is recorded in gens/gen-N/required.json. Without the hook (or with []): [] and
 * nothing is written.
 */
export async function requiredCandidates(
  ctx: Context,
  n: number,
  gdir: string,
  champion: Files,
  count: number,
  validate: (files: Files, meta?: DraftMeta) => string[],
): Promise<Candidate[]> {
  if (!ctx.pack.requiredDrafts) return [];
  const raw = (await ctx.pack.requiredDrafts({ generation: n, domain: ctx.domain, champion, runDir: ctx.runDir })) ?? [];
  if (raw.length === 0) return [];
  const out: Candidate[] = [];
  const record: { label: string; id?: string; changed: string[]; kept: boolean; problems: string[] }[] = [];
  for (const r of raw) {
    const files: Files = Object.fromEntries(Object.entries(r.files ?? {}).filter(([path, text]) => champion[path] !== text));
    const id = candidateId(n, files);
    let problems: string[];
    if (!r.label?.trim() || !r.rationale?.trim()) problems = ["a required draft needs a label and a rationale"];
    else if (out.length >= count) problems = [`no slot left (${count} candidate(s) this generation)`];
    else if (out.some((c) => c.id === id)) problems = ["a duplicate of an earlier required draft"];
    else problems = r.fields ? validate(files, { label: r.label, rationale: r.rationale, fields: r.fields }) : validate(files);
    record.push({ label: r.label, id, changed: Object.keys(files), kept: problems.length === 0, problems });
    if (problems.length === 0) out.push({ label: r.label, rationale: r.rationale, files, id, ...(r.fields ? { fields: r.fields } : {}) });
    else ctx.log(`gen ${n} required draft "${r.label}" dropped: ${problems.join("; ")}`);
  }
  await writeJson(join(gdir, "required.json"), { gen: n, candidates: record, at: new Date().toISOString() });
  return out;
}

type Drafted = CandidateRef & { rationale: string };

/** The candidates of a generation whose drafting finished (gens/gen-N/drafted.json), read back from their dirs. */
export async function resumeDrafted(ctx: Context, gdir: string): Promise<Drafted[] | null> {
  const marker = join(gdir, "drafted.json");
  if (!existsSync(marker)) return null;
  const { ids } = JSON.parse(await readFile(marker, "utf8")) as { ids: string[] };
  const out: Drafted[] = [];
  for (const id of ids) {
    const dir = join(gdir, "cands", id);
    const meta = JSON.parse(await readFile(join(dir, "candidate.json"), "utf8")) as { id: string; label: string; rationale?: string };
    const files = await loadDomainFiles({ ...ctx.domain, root: dir });
    if (Object.keys(files).length === 0) throw new Error(`resume: candidate ${id} has no artifact files in ${dir}`);
    out.push({ id: meta.id ?? id, label: meta.label, dir, files, rationale: meta.rationale ?? "" });
  }
  ctx.log(`gen ${gdir.split("gen-").pop()} resumed: ${out.map((c) => `${c.id} "${c.label}"`).join("; ")} (drafted before; not re-drafted)`);
  return out;
}

async function evaluateGeneration(
  ctx: Context,
  state: State,
  options: GenerationOptions,
  n: number,
  gdir: string,
  recordPath: string,
  champion: State["champion"],
  candidates: Drafted[],
): Promise<GenerationRecord> {
  let keep = candidates.map((c) => c.id);
  if (options.screen) {
    try {
      keep = await options.screen(candidates, champion, n);
    } catch (error) {
      ctx.log(`gen ${n} screen failed (${error instanceof Error ? error.message : String(error)}); evaluating every candidate`);
    }
  }
  const record: GenerationRecord = { gen: n, championBefore: champion.id, candidates: [], guard: null, winner: null, at: "" };
  const devRuns = new Map<string, RunScore[]>();
  for (const c of candidates) {
    if (!keep.includes(c.id)) {
      record.candidates.push({ id: c.id, label: c.label, screenedOut: true });
      state.memory.push({ gen: n, id: c.id, label: c.label, rationale: c.rationale, delta: 0, ci: [0, 0], categories: {}, scoreDelta: 0, verdict: "screened out before evaluation" });
      continue;
    }
    const runs = await evaluateArm(ctx, c, "dev", `g${n}-${c.id}-dev`);
    if (!complete(ctx, runs, "dev")) {
      record.candidates.push({ id: c.id, label: c.label, gate: ["fewer than 90% valid dev runs"], passed: false });
      continue;
    }
    devRuns.set(c.id, valid(runs));
    const cmp = compare(valid(runs), state.championRuns, ctx.rule);
    const gate = selectionGate(cmp, ctx.rule);
    const extra = ctx.pack.gate?.(valid(runs), state.championRuns, { phase: "selection", split: "dev", rule: ctx.rule }) ?? [];
    if (extra.length > 0) {
      gate.reasons.push(...extra);
      gate.passed = false;
    }
    record.candidates.push({ id: c.id, label: c.label, compare: cmp, gate: gate.reasons, passed: gate.passed });
    ctx.log(
      `gen ${n} ${c.id}: objective ${cmp.objective.cand} vs ${cmp.objective.champ} (delta ${cmp.objective.delta}, lower ${cmp.objective.lower})` +
        (cmp.parts ? `; ${Object.entries(cmp.parts).map(([k, v]) => `${k} ${v.cand} vs ${v.champ} (delta ${v.delta}, lower ${v.lower})`).join("; ")}` : "") +
        `; ${gate.passed ? "PASS" : `fail (${gate.reasons.join("; ")})`}`,
    );
  }
  // Pack.voidGeneration: an apparatus void is no verdict (absent hook, null or "": exactly as before)
  const voided = ctx.pack.voidGeneration
    ? (await ctx.pack.voidGeneration({ generation: n, runDir: ctx.runDir, candidates: candidates.map((c) => c.id) })) || null
    : null;
  if (voided) return voidGeneration(ctx, state, n, recordPath, champion, candidates, record, voided);
  const passing = record.candidates
    .filter((c) => c.passed && c.compare)
    .sort((a, b) => (b.compare?.objective.delta ?? 0) - (a.compare?.objective.delta ?? 0));
  let winner: (typeof candidates)[number] | undefined;
  for (const p of passing) {
    const c = candidates.find((x) => x.id === p.id) as (typeof candidates)[number];
    const guardRuns = await evaluateArm(ctx, c, "guard", `g${n}-${c.id}-guard`);
    const g = scoreMean(valid(guardRuns));
    const verdict = guardGate(g, state.incumbentGuard, ctx.rule);
    record.guard = { candidate: c.id, guard: g, incumbent: state.incumbentGuard, passed: verdict.passed };
    ctx.log(`gen ${n} guard ${verdict.passed ? "pass" : "FAIL"} ${c.id}: ${g.toFixed(4)} vs incumbent ${state.incumbentGuard.toFixed(4)}`);
    if (verdict.passed) {
      winner = c;
      break;
    }
    await tryAppendLedgerEvents(ctx.runDir, [
      { side: "student", actor: "hegemon", kind: "champion-gate-rejected", subject: c.id, summary: `gen ${n} ${c.id} passed selection, failed the guard gate (${verdict.reasons.join("; ")})`, generation: n },
    ]);
  }
  for (const rc of record.candidates) {
    if (!rc.compare) continue;
    const c = candidates.find((x) => x.id === rc.id) as (typeof candidates)[number];
    state.memory.push({
      gen: n,
      id: c.id,
      label: c.label,
      rationale: c.rationale,
      delta: rc.compare.objective.delta,
      ci: rc.compare.objective.ci90,
      categories: Object.fromEntries(Object.entries(rc.compare.categories).map(([k, v]) => [k, v.delta])),
      scoreDelta: rc.compare.score.delta,
      ...(rc.compare.parts ? { parts: Object.fromEntries(Object.entries(rc.compare.parts).map(([k, v]) => [k, v.delta])) } : {}),
      verdict: winner?.id === c.id ? "PROMOTED" : rc.passed ? "passed selection, failed the guard gate" : "not promoted",
    });
  }
  record.winner = winner?.id ?? null;
  record.at = new Date().toISOString();
  if (winner) {
    state.champion = { id: winner.id, label: winner.label, dir: winner.dir, files: winner.files, sinceGen: n };
    state.championRuns = devRuns.get(winner.id) ?? [];
    state.needsReeval = true;
    state.promotions.push({ gen: n, id: winner.id, label: winner.label });
    state.streak = 0;
  } else {
    state.streak += 1;
  }
  state.gen = n;
  await writeJson(recordPath, record);
  await saveState(ctx, state);
  await tryAppendLedgerEvents(ctx.runDir, [
    winner
      ? { side: "student", actor: "hegemon", kind: "champion-promoted", subject: winner.id, summary: `gen ${n} promoted ${winner.id} "${winner.label}"`, generation: n }
      : { side: "student", actor: "hegemon", kind: "champion-retained", subject: champion.id, summary: `gen ${n} champion ${champion.id} retained (streak ${state.streak})`, generation: n },
  ]);
  ctx.log(`gen ${n} done: ${winner ? `PROMOTED ${winner.id}` : `champion retained (streak ${state.streak})`}`);
  return record;
}

/** A void generation (Pack.voidGeneration): no promotion, no "champion retained", the streak unchanged, state.gen = n. */
async function voidGeneration(
  ctx: Context,
  state: State,
  n: number,
  recordPath: string,
  champion: State["champion"],
  candidates: Drafted[],
  record: GenerationRecord,
  reason: string,
): Promise<GenerationRecord> {
  for (const rc of record.candidates) {
    if (!rc.compare) continue;
    const c = candidates.find((x) => x.id === rc.id) as Drafted;
    state.memory.push({
      gen: n,
      id: c.id,
      label: c.label,
      rationale: c.rationale,
      delta: rc.compare.objective.delta,
      ci: rc.compare.objective.ci90,
      categories: Object.fromEntries(Object.entries(rc.compare.categories).map(([k, v]) => [k, v.delta])),
      scoreDelta: rc.compare.score.delta,
      ...(rc.compare.parts ? { parts: Object.fromEntries(Object.entries(rc.compare.parts).map(([k, v]) => [k, v.delta])) } : {}),
      verdict: `void: ${reason}`,
    });
  }
  record.void = reason;
  record.winner = null;
  record.at = new Date().toISOString();
  state.gen = n;
  await writeJson(recordPath, record);
  await saveState(ctx, state);
  await tryAppendLedgerEvents(ctx.runDir, [
    { side: "student", actor: "hegemon", kind: "note", subject: `gen-${n}`, summary: `gen ${n} void (champion ${champion.id} not retained, streak ${state.streak} unchanged): ${reason}`.slice(0, 600), generation: n },
  ]);
  ctx.log(`gen ${n} done: VOID (${reason}); no promotion, champion not retained, streak ${state.streak} unchanged`);
  return record;
}

export interface ClimbOptions extends GenerationOptions {
  generations: number;
  maxUsd?: number;
  bar?: number;
}

/** Runs generations until a stop condition; returns why it stopped. */
export async function climb(ctx: Context, options: ClimbOptions): Promise<string> {
  let state = await startLineage(ctx);
  for (let i = 0; i < options.generations; i += 1) {
    if (existsSync(join(ctx.runDir, "STOP"))) return `STOP file: ${(await readFile(join(ctx.runDir, "STOP"), "utf8")).trim()}`;
    if (options.maxUsd !== undefined) {
      const spent = await spendTotal(ctx.runDir);
      if (spent.usd >= options.maxUsd) return `budget: $${spent.usd} >= $${options.maxUsd}`;
    }
    if (state.streak >= ctx.rule.plateau) return `plateau: ${state.streak} generations without a promotion`;
    if (options.bar !== undefined && state.promotions.length > 0 && !state.needsReeval && barMet(state.championRuns, options.bar, ctx.rule)) {
      return `bar ${options.bar} met on dev`;
    }
    await runGeneration(ctx, state, options);
    state = (await loadState(ctx)) as State;
  }
  return `ran ${options.generations} generation(s)`;
}

function barMet(runs: RunScore[], bar: number, rule?: Context["rule"]): boolean {
  // With a part marked `bar`, the bar is on that part alone (e.g. the known score; the first-time part is a headline).
  const barPart = Object.entries(rule?.parts ?? {}).find(([, p]) => p.bar)?.[0];
  if (barPart !== undefined) return scoreMean(runs.filter((r) => r.part === barPart)) >= bar;
  const means = categoryMeans(runs);
  return Object.keys(means).length > 0 ? Object.values(means).every((m) => m >= bar) : scoreMean(runs) >= bar;
}

export interface FinalResult {
  rule: { path: string; sha256: string; registeredAt: string };
  arms: Record<string, { score: number | null; objective: number | null; categories: Record<string, number> | null; runs: string[]; parts?: Record<string, number | null>; incomplete?: Record<string, { label: string; validPairedCells: number; expectedCells: number; partialMean: number | null }> }>;
  criteria: Record<string, { pass: boolean; detail: string }>;
  adopt: boolean;
  /** R2-AS2 §2: true when a mandatory final ran with zero promotions (champion === seed); adoption is always false. */
  noPromotedChange?: boolean;
  /** R2-AS2-A1-void: true when g1 ended in a registered apparatus-only selection void verified by a 2-reviewer receipt. */
  selectionNotTested?: boolean;
  /** R2-AS2-A1-void: SHA-256 of the verified RUN/VOID-FINAL-DISPOSITION.json receipt. */
  voidDispositionSha256?: string;
  /** R2-AS2 §2 / R2-AS2-A1-void: explicit human-readable label when noPromotedChange is true. */
  label?: string;
  /** R2-AS2 §2 / Fable #5: registered replicate-spread report form for two sealed reads of the same baseline library. */
  replicateReport?: {
    champHeldoutObjective: number | null;
    seedHeldoutObjective: number | null;
    replicateSpread: number | null;
    headlineLevel: number | null;
    heldoutCriteriaQuoted: false;
  };
  /** R2-AS4-A1: present when a strict held-out part (e.g. sealed dynamics 3x16=48) has missing/invalid paired rows. */
  heldoutIncomplete?: Record<string, { label: string; validPairedCells: number; expectedCells: number; candPartialMean: number | null; seedPartialMean: number | null; reasons: string[]; lostByClass?: Record<string, number>; extraRows?: Record<string, number> }>;
  /** R2-AS4-S1: the final-level apparatus label over every strict part (only with exam.strictHeldoutLabels). */
  finalIncomplete?: { label: string; validPairedCells: number; expectedCells: number };
  /** Only with rule.parts: the dev and held-out comparisons behind the criteria (each part's delta and lower bound). */
  comparisons?: { dev: Comparison; heldout: Comparison };
}

/** R2-AS2-A1-void: frozen whitelist of registered apparatus-only selection void reason codes (never freeform substring matching). */
export const REGISTERED_APPARATUS_VOID_REASONS = Object.freeze([
  "d95_night_gate",
  "d113_repeat_gate",
  "p14_apparatus_void",
  "selection_apparatus_void",
] as const);

export type RegisteredApparatusVoidReason = (typeof REGISTERED_APPARATUS_VOID_REASONS)[number];

export const VOID_FINAL_LABEL = "selection not tested — apparatus void; no promoted change; baseline reference only; NOT ADOPTED";

/**
 * R2-AS2 §1-2: persisted terminal-lineage contract marker (RUN/TERMINAL-FINAL).
 * Absent on L1-L13 (zero impact on historical lineages). When present, enforces
 * that finalPass runs ONLY after the pre-registered required_gen (default 1) has
 * a committed, schema-valid record.json consistent with state.json (gen, winner/champion,
 * promotions) and examDigest, or (when record.void is set) a cryptographically valid
 * 2-reviewer RUN/VOID-FINAL-DISPOSITION.json receipt per R2-AS2-A1-void.
 */
interface TerminalFinalMarker {
  lineage?: number;
  terminal_final_always?: boolean;
  required_gen?: number;
  exam_digest?: string;
}

interface VoidFinalDisposition {
  lineage: number;
  gen: number;
  void_reason_code: string;
  record_sha256: string;
  rule_sha256: string;
  seed_id: string;
  final_student_sha256: string;
  disposition: string;
  reviewers: string[];
}

export const DEFAULT_COUNCIL_ATTESTATIONS_PATH = "/data/jane-hegemon/council/votes.jsonl";
export const VOID_DISPOSITION_MOTION = "R2-AS2-A1-void-disposition";
export const COUNCIL_REVIEWER_ROSTER = new Set<string>(["fable", "astra", "neon"]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function listLibraryFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name === "__pycache__") continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        out.push(full);
      }
    }
  }
  await walk(dir);
  return out;
}

/** Deterministic full SHA-256 over a kept library directory (matching Gate 6/7 `dir_sha256`). */
export async function hashLibraryDirSha256(dir: string): Promise<string> {
  if (!existsSync(dir)) {
    throw new Error(`library artifact dir does not exist: ${dir}`);
  }
  const st = await stat(dir);
  if (!st.isDirectory()) {
    throw new Error(`library artifact dir is not a directory: ${dir}`);
  }
  const files = await listLibraryFiles(dir);
  if (files.length === 0) {
    throw new Error(`library artifact dir is empty: ${dir}`);
  }
  const relEntries = files
    .map((p) => ({ full: p, rel: relative(dir, p).split(sep).join("/") }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash("sha256");
  for (const { full, rel } of relEntries) {
    hash.update(Buffer.from(rel, "utf8"));
    hash.update(Buffer.from([0]));
    hash.update(await readFile(full));
    hash.update(Buffer.from([0]));
  }
  return hash.digest("hex");
}

async function readNightVoidedIndices(roundDir: string): Promise<Set<number>> {
  const p = join(roundDir, "night-void.json");
  if (!existsSync(p)) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(p, "utf8"));
  } catch (error) {
    throw new Error(`unreadable ${p}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const out = new Set<number>();
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const nights = (parsed as Record<string, unknown>).nights;
    if (nights && typeof nights === "object" && !Array.isArray(nights)) {
      for (const k of Object.keys(nights as Record<string, unknown>)) {
        const idx = Number.parseInt(k, 10);
        if (!Number.isNaN(idx)) out.add(idx);
      }
    }
  }
  return out;
}

/**
 * Resolve the canonical ordered `[[night_idx, dir_sha256], ...]` kept post-night deployed
 * library artifact set from `RUN/rounds/<candId>/round.json` (`library_outs`, fallback `[library_out]`),
 * excluding any D95-voided nights in `night-void.json`. Fails closed if missing or empty.
 */
export async function resolveKeptLibraryArtifacts(runDir: string, candId: string): Promise<[number, string][]> {
  const roundDir = join(runDir, "rounds", candId);
  const roundJsonPath = join(roundDir, "round.json");
  if (!existsSync(roundJsonPath)) {
    throw new Error(`missing ${roundJsonPath} for candidate "${candId}"`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(roundJsonPath, "utf8"));
  } catch (error) {
    throw new Error(`unreadable ${roundJsonPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid ${roundJsonPath}: expected JSON object`);
  }
  const rj = parsed as Record<string, unknown>;
  let rawOuts: unknown[] = [];
  if (Array.isArray(rj.library_outs) && rj.library_outs.length > 0) {
    rawOuts = rj.library_outs;
  } else if (typeof rj.library_out === "string" && rj.library_out.trim()) {
    rawOuts = [rj.library_out];
  }
  if (rawOuts.length === 0) {
    throw new Error(`${roundJsonPath}: missing or empty library_outs / library_out for candidate "${candId}"`);
  }
  const voided = await readNightVoidedIndices(roundDir);
  const kept: [number, string][] = [];
  for (let k = 0; k < rawOuts.length; k++) {
    if (voided.has(k)) continue;
    const rawPath = rawOuts[k];
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      throw new Error(`${roundJsonPath}: kept night ${k} has empty library path for "${candId}"`);
    }
    const libDir = isAbsolute(rawPath) ? rawPath : join(runDir, rawPath);
    kept.push([k, await hashLibraryDirSha256(libDir)]);
  }
  if (kept.length === 0) {
    throw new Error(`${roundJsonPath}: all nights voided (D95) for candidate "${candId}"; no kept artifact set`);
  }
  return kept;
}

/**
 * Canonical SHA-256 of the actual kept post-night deployed library artifact set
 * (`JSON.stringify([[night_idx, dir_sha256], ...])`, matching Gate 6/7 `artifact_set_sha256`).
 */
export async function computeFinalStudentSha256(runDir: string, candId: string): Promise<string> {
  const kept = await resolveKeptLibraryArtifacts(runDir, candId);
  return sha256Hex(JSON.stringify(kept));
}

function resolveAttestationsPath(overridePath?: string): string {
  const fromOverride = typeof overridePath === "string" ? overridePath.trim() : "";
  if (fromOverride) return fromOverride;
  const fromEnv = (process.env.JH_COUNCIL_ATTESTATIONS ?? "").trim();
  if (fromEnv) return fromEnv;
  return DEFAULT_COUNCIL_ATTESTATIONS_PATH;
}

async function verifyCouncilAttestations(params: {
  attestationsPath: string;
  receiptSha256: string;
  expectedReviewers: Set<string>;
  dispPath: string;
}): Promise<string[]> {
  const { attestationsPath, receiptSha256, expectedReviewers, dispPath } = params;
  if (!existsSync(attestationsPath)) {
    throw new Error(
      `terminal final quarantined: council attestations ledger ${attestationsPath} is missing ` +
        `(cannot verify independent 2-reviewer attestations for ${dispPath})`,
    );
  }
  const text = await readFile(attestationsPath, "utf8");
  const wantSha = receiptSha256.toLowerCase();
  if (!SHA256_HEX_RE.test(wantSha)) {
    throw new Error(`terminal final quarantined: invalid expected receipt_sha256 ${JSON.stringify(receiptSha256)}`);
  }
  const latestByMember = new Map<string, Record<string, unknown>>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    const rec = obj as Record<string, unknown>;
    const motion = typeof rec.motion === "string" ? rec.motion.trim() : "";
    if (motion !== VOID_DISPOSITION_MOTION && motion !== "R2-AS2-A1-void") continue;
    if (typeof rec.member !== "string") continue;
    const member = rec.member.trim().toLowerCase();
    if (!COUNCIL_REVIEWER_ROSTER.has(member)) continue;
    const explicitSha = rec.receipt_sha256;
    if (typeof explicitSha !== "string" || !SHA256_HEX_RE.test(explicitSha) || explicitSha !== wantSha) continue;
    latestByMember.set(member, rec);
  }
  const allowed = new Set([...expectedReviewers].filter((m) => COUNCIL_REVIEWER_ROSTER.has(m)));
  const attested = new Set<string>();
  for (const [member, rec] of latestByMember.entries()) {
    const vote = typeof rec.vote === "string" ? rec.vote.trim().toLowerCase() : "";
    if (vote === "yes" && allowed.has(member) && COUNCIL_REVIEWER_ROSTER.has(member)) {
      attested.add(member);
    }
  }
  if (attested.size < 2) {
    throw new Error(
      `terminal final quarantined: ${dispPath} (sha256=${wantSha}) requires >= 2 distinct fixed-roster council ` +
        `reviewers (${JSON.stringify([...COUNCIL_REVIEWER_ROSTER].sort())}) attesting vote=="yes" with explicit ` +
        `receipt_sha256 in ${attestationsPath} ` +
        `(matched ${attested.size}: ${JSON.stringify([...attested].sort())}; expected subset of ${JSON.stringify([...allowed].sort())})`,
    );
  }
  return [...attested].sort();
}

async function readTerminalFinalMarker(runDir: string): Promise<TerminalFinalMarker | null> {
  const markerPath = join(runDir, "TERMINAL-FINAL");
  if (!existsSync(markerPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(markerPath, "utf8"));
  } catch (error) {
    throw new Error(`unreadable ${markerPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid ${markerPath}: expected JSON object`);
  }
  return parsed as TerminalFinalMarker;
}

/**
 * R2-AS2-A1-void: strictly verify RUN/VOID-FINAL-DISPOSITION.json before unsealing
 * a baseline-reference final on a void g1. Returns the SHA-256 of the verified receipt,
 * or throws (quarantine before unseal) on ANY missing/mismatched/tampered field.
 */
async function verifyVoidFinalDisposition(params: {
  runDir: string;
  lineage: number | undefined;
  requiredGen: number;
  recordBytes: Buffer;
  ruleBytes: Buffer;
  state: State;
  attestationsPath?: string;
}): Promise<{ sha256: string; receipt: VoidFinalDisposition }> {
  const { runDir, lineage, requiredGen, recordBytes, ruleBytes, state } = params;
  const dispPath = join(runDir, "VOID-FINAL-DISPOSITION.json");
  if (!existsSync(dispPath)) {
    throw new Error(
      `terminal final quarantined: gens/gen-${requiredGen}/record.json is void and ${dispPath} is missing ` +
        "(R2-AS2-A1-void requires an immutable 2-reviewer pre-unseal disposition receipt; refusing unseal)",
    );
  }
  const rawBytes = await readFile(dispPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch (error) {
    throw new Error(`terminal final quarantined: unreadable ${dispPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`terminal final quarantined: invalid ${dispPath}: expected JSON object`);
  }
  const d = parsed as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(d, "attestations_path")) {
    throw new Error(
      `terminal final quarantined: ${dispPath} MUST NOT contain "attestations_path" ` +
        "(a receipt file must never choose its own authority source)",
    );
  }
  if (typeof d.lineage !== "number" || !Number.isInteger(d.lineage) || (lineage !== undefined && d.lineage !== lineage)) {
    throw new Error(`terminal final quarantined: ${dispPath} lineage=${JSON.stringify(d.lineage)} != expected ${JSON.stringify(lineage)}`);
  }
  if (d.gen !== requiredGen) {
    throw new Error(`terminal final quarantined: ${dispPath} gen=${JSON.stringify(d.gen)} != expected ${requiredGen}`);
  }
  if (d.disposition !== "baseline_reference_final") {
    throw new Error(`terminal final quarantined: ${dispPath} disposition=${JSON.stringify(d.disposition)} != "baseline_reference_final"`);
  }
  if (
    typeof d.void_reason_code !== "string" ||
    !(REGISTERED_APPARATUS_VOID_REASONS as readonly string[]).includes(d.void_reason_code)
  ) {
    throw new Error(
      `terminal final quarantined: ${dispPath} void_reason_code=${JSON.stringify(d.void_reason_code)} is not in ` +
        `REGISTERED_APPARATUS_VOID_REASONS (${REGISTERED_APPARATUS_VOID_REASONS.join(", ")})`,
    );
  }
  if (!Array.isArray(d.reviewers)) {
    throw new Error(
      `terminal final quarantined: ${dispPath} reviewers must be an array of >= 2 distinct fixed-roster council reviewers`,
    );
  }
  const cleanReviewers = new Set<string>();
  for (const r of d.reviewers) {
    if (typeof r !== "string" || !r.trim()) {
      throw new Error(`terminal final quarantined: ${dispPath} contains invalid reviewer entry ${JSON.stringify(r)}`);
    }
    const rl = r.trim().toLowerCase();
    if (!COUNCIL_REVIEWER_ROSTER.has(rl)) {
      throw new Error(
        `terminal final quarantined: ${dispPath} reviewer ${JSON.stringify(r)} is not in fixed council roster ` +
          `${JSON.stringify([...COUNCIL_REVIEWER_ROSTER].sort())}`,
      );
    }
    cleanReviewers.add(rl);
  }
  if (cleanReviewers.size < 2) {
    throw new Error(
      `terminal final quarantined: ${dispPath} requires >= 2 distinct fixed-roster council reviewers, got ${JSON.stringify(d.reviewers)}`,
    );
  }
  const wantRecordSha = sha256Hex(recordBytes);
  if (typeof d.record_sha256 !== "string" || d.record_sha256.toLowerCase() !== wantRecordSha) {
    throw new Error(`terminal final quarantined: ${dispPath} record_sha256 mismatch (got ${JSON.stringify(d.record_sha256)}, actual ${wantRecordSha})`);
  }
  const wantRuleSha = sha256Hex(ruleBytes);
  if (typeof d.rule_sha256 !== "string" || d.rule_sha256.toLowerCase() !== wantRuleSha) {
    throw new Error(`terminal final quarantined: ${dispPath} rule_sha256 mismatch (got ${JSON.stringify(d.rule_sha256)}, actual ${wantRuleSha})`);
  }
  if (typeof d.seed_id !== "string" || !d.seed_id.trim() || d.seed_id !== state.seed.id || d.seed_id !== state.champion.id) {
    throw new Error(
      `terminal final quarantined: ${dispPath} seed_id=${JSON.stringify(d.seed_id)} must match both state.seed.id ` +
        `("${state.seed.id}") and state.champion.id ("${state.champion.id}")`,
    );
  }
  let wantStudentSha: string;
  try {
    wantStudentSha = await computeFinalStudentSha256(runDir, state.seed.id);
  } catch (error) {
    throw new Error(
      `terminal final quarantined: failed to resolve kept library artifact set for seed "${state.seed.id}": ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof d.final_student_sha256 !== "string" || d.final_student_sha256.toLowerCase() !== wantStudentSha) {
    throw new Error(
      `terminal final quarantined: ${dispPath} final_student_sha256 mismatch ` +
        `(got ${JSON.stringify(d.final_student_sha256)}, actual ${wantStudentSha})`,
    );
  }
  const receiptSha = sha256Hex(rawBytes);
  const attestationsPath = resolveAttestationsPath(params.attestationsPath);
  await verifyCouncilAttestations({
    attestationsPath,
    receiptSha256: receiptSha,
    expectedReviewers: cleanReviewers,
    dispPath,
  });
  return { sha256: receiptSha, receipt: d as unknown as VoidFinalDisposition };
}

/** R2-AS4-A1: check exact paired completeness for each strict held-out part (e.g. dyn_known 3x16=48). */
function checkStrictHeldoutParts(
  strictParts: Record<string, Record<string, number>> | undefined,
  champHeldRaw: RunScore[],
  seedHeldRaw: RunScore[],
  labels?: Record<string, { cells?: string; level?: string }>,
): Record<string, { label: string; validPairedCells: number; expectedCells: number; candPartialMean: number | null; seedPartialMean: number | null; reasons: string[]; lostByClass?: Record<string, number>; extraRows?: Record<string, number> }> | undefined {
  if (!strictParts || Object.keys(strictParts).length === 0) return undefined;
  const out: Record<string, { label: string; validPairedCells: number; expectedCells: number; candPartialMean: number | null; seedPartialMean: number | null; reasons: string[]; lostByClass?: Record<string, number>; extraRows?: Record<string, number> }> = {};
  for (const [partName, expected] of Object.entries(strictParts)) {
    const expectedCells = Object.values(expected).reduce((s, n) => s + n, 0);
    const reasons: string[] = [];
    const cls = new Map<string, string>();   // v2: (key) -> class of an invalid row (metrics.invalid_class; absent: apparatus)
    const worst = (a: string | undefined, b: string) =>
      a === "learner" || b === "learner" ? "learner" : a === "ambiguous" || b === "ambiguous" ? "ambiguous" : "apparatus";
    const indexArm = (rows: RunScore[], who: string) => {
      const m = new Map<string, number>();
      const seen = new Set<string>();
      const dup = new Set<string>();
      for (const r of rows) {
        if (r.part !== partName) continue;
        // R2-AS4-S1 v4 (Fable, gate4-fable "Static completeness v3"): the stage's carrier of a MALFORMED lane row (an
        // identity of the wrong JSON type: rep 0.75 / true, a token that is not a string) is named as such, never a
        // duplicate and never a cell (the carrier of an unexpected row keeps its v3 path: out-of-range rep -1)
        if (!r.valid && (r.metrics as Record<string, unknown> | undefined)?.quarantined === "malformed") {
          reasons.push(`${who}: malformed lane row ${r.runId}`);
          continue;
        }
        if (!(r.scenarioId in expected)) {
          reasons.push(`${who}: unexpected scenarioId ${r.scenarioId}`);
          continue;
        }
        const expectedReps = expected[r.scenarioId];
        if (!Number.isInteger(r.rep) || r.rep < 0 || r.rep >= expectedReps) {
          reasons.push(`${who}: unexpected/out-of-range rep ${r.rep} for ${r.scenarioId} (expected 0..${expectedReps - 1})`);
          continue;
        }
        const k = `${r.scenarioId}#${r.rep}`;
        if (seen.has(k)) {
          // R2-AS4-S1 v2: a duplicated key is ambiguous, so neither copy is a valid pair (47 of 48, never n of n)
          if (!dup.has(k)) reasons.push(`${who}: duplicate row ${k}`);
          dup.add(k);
          m.delete(k);
          continue;
        }
        seen.add(k);
        // R2-AS4-S1 v3 (Astra point 2): the stage quarantines a cell whose per-night LANE rows held a duplicate or an
        // identity conflict (found on the raw rows, before the D27 merge's dictionary): an invalid, ambiguous row that
        // names its cause, so the label says "1 duplicate row" / "1 conflicting row" (never a complete n of n)
        const q = (r.metrics as Record<string, unknown> | undefined)?.quarantined;
        if (!r.valid && (q === "duplicate" || q === "conflicting")) {
          reasons.push(`${who}: ${q} row ${k} (lane rows)`);
          cls.set(k, "ambiguous");
          continue;
        }
        if (!r.valid) {
          reasons.push(`${who}: invalid row ${k}`);
          const c = (r.metrics as Record<string, unknown> | undefined)?.invalid_class;
          // v3 (Fable): on the labelled static path an absent or unknown class is AMBIGUOUS (unknown is never
          // apparatus; the stage always writes the class). The unlabelled A1 dynamics path keeps absent = apparatus.
          const known = c === "apparatus" || c === "ambiguous" || c === "learner";
          cls.set(k, worst(cls.get(k), known ? (c as string) : labels ? "ambiguous" : "apparatus"));
          continue;
        }
        if (typeof r.score !== "number" || !Number.isFinite(r.score) || r.score < 0 || r.score > 1) {
          reasons.push(`${who}: non-finite or unlawful score ${String(r.score)} on ${k}`);
          continue;
        }
        m.set(k, r.score);
      }
      for (const [sid, reps] of Object.entries(expected)) {
        for (let rep = 0; rep < reps; rep += 1) {
          const k = `${sid}#${rep}`;
          if (!seen.has(k)) reasons.push(`${who}: missing row ${k}`);
        }
      }
      return m;
    };
    const cm = indexArm(champHeldRaw, "candidate");
    const sm = indexArm(seedHeldRaw, "seed");
    const cVals: number[] = [];
    const sVals: number[] = [];
    for (const [sid, reps] of Object.entries(expected)) {
      for (let rep = 0; rep < reps; rep += 1) {
        const k = `${sid}#${rep}`;
        if (cm.has(k) && sm.has(k)) {
          cVals.push(cm.get(k) as number);
          sVals.push(sm.get(k) as number);
        }
      }
    }
    const validPairedCells = cVals.length;
    if (reasons.length > 0 || validPairedCells !== expectedCells) {
      // v2: every lost cell under its class (an invalid row: its metrics.invalid_class, absent = apparatus as in v1; a
      // missing row: apparatus, R2-AS4-A1; a duplicated or unlawful one: ambiguous), and the rows that are no cell at
      // all named in the label (Fable point 5)
      const lostByClass: Record<string, number> = { apparatus: 0, ambiguous: 0, learner: 0 };
      for (const [sid, reps] of Object.entries(expected)) {
        for (let rep = 0; rep < reps; rep += 1) {
          const k = `${sid}#${rep}`;
          if (cm.has(k) && sm.has(k)) continue;
          const missing = reasons.some((x) => x.endsWith(`: missing row ${k}`));
          const w = cls.has(k) ? (cls.get(k) as string) : missing ? "apparatus" : "ambiguous";
          lostByClass[w] += 1;
        }
      }
      const extraRows: Record<string, number> = {
        conflicting: reasons.filter((x) => x.includes(": conflicting row ")).length,
        duplicate: reasons.filter((x) => x.includes(": duplicate row ")).length,
        malformed: reasons.filter((x) => x.includes(": malformed lane row ")).length,
        unexpected: reasons.filter((x) => x.includes(": unexpected")).length,
      };
      const extraText = Object.entries(extraRows).filter(([, n]) => n > 0).map(([w, n]) => `${n} ${w} row${n === 1 ? "" : "s"}`).join(", ");
      out[partName] = {
        label: `incomplete (${validPairedCells} of ${expectedCells} ${labels?.[partName]?.cells ?? "paired cells"}${extraText ? `; ${extraText}` : ""})`,
        lostByClass,
        extraRows,
        validPairedCells,
        expectedCells,
        // R2-AS4-S1 v2 (overseer ruling b): an incomplete final carries no per-arm average of its valid held-out rows
        candPartialMean: null,
        seedPartialMean: null,
        reasons,
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The lineage's one held-out touch: champion on dev + guard + held-out, the
 * seed on held-out, one pass. Requires ADOPTION-RULE.md in the run dir before
 * it starts. Criteria (lineage 21's rule, generic): dev gain CI90 > 0 vs the
 * seed's gen-0 runs; guard >= seed guard - adoptGuardTol; held-out score >=
 * the seed's; no held-out category below the seed's by more than dropTol.
 */
export async function finalPass(
  ctx: Context,
  adoptGuardTol?: number,
  options?: { councilAttestationsPath?: string },
): Promise<FinalResult> {
  const state = await loadState(ctx);
  if (!state) throw new Error("no lineage in this run dir");
  const nextRecordPath = join(ctx.runDir, "gens", `gen-${state.gen + 1}`, "record.json");
  if (existsSync(nextRecordPath)) {
    throw new Error(
      `inconsistent generation state: ${nextRecordPath} exists while state.json is still at gen ${state.gen} ` +
        `(likely crash between record.json and state.json writes); refusing to unseal final for a possibly stale champion`,
    );
  }
  const finalPath = join(ctx.runDir, "final.json");
  if (existsSync(finalPath)) throw new Error(`held-out was already touched for this lineage (${finalPath}); it is touched once`);
  const rulePath = join(ctx.runDir, "ADOPTION-RULE.md");
  if (!existsSync(rulePath)) throw new Error("final needs ADOPTION-RULE.md (pre-registered) in the run dir before it starts");
  const ruleBytes = await readFile(rulePath);
  const ruleText = ruleBytes.toString("utf8");
  const registeredAt = (await stat(rulePath)).mtime.toISOString();

  let voidDispositionSha256: string | undefined;
  const terminalMarker = await readTerminalFinalMarker(ctx.runDir);
  if (terminalMarker && terminalMarker.terminal_final_always !== false) {
    if (typeof state.seed?.id !== "string" || !state.seed.id.trim()) {
      throw new Error("terminal final refused: state.seed.id is missing or empty");
    }
    if (typeof state.champion?.id !== "string" || !state.champion.id.trim()) {
      throw new Error("terminal final refused: state.champion.id is missing or empty");
    }
    if (
      typeof terminalMarker.exam_digest === "string" &&
      terminalMarker.exam_digest.trim() &&
      state.examDigest &&
      terminalMarker.exam_digest !== state.examDigest
    ) {
      throw new Error(
        `terminal final marker mismatch: TERMINAL-FINAL exam_digest "${terminalMarker.exam_digest}" != state.examDigest "${state.examDigest}"`,
      );
    }
    const requiredGen = typeof terminalMarker.required_gen === "number" ? terminalMarker.required_gen : 1;
    if (state.gen !== requiredGen) {
      throw new Error(
        `terminal final requires committed gen ${requiredGen} (state.json is at gen ${state.gen}); ` +
          "refusing to unseal final before the registered generation completes",
      );
    }
    const reqRecordPath = join(ctx.runDir, "gens", `gen-${requiredGen}`, "record.json");
    if (!existsSync(reqRecordPath)) {
      throw new Error(
        `terminal final requires committed ${reqRecordPath}, which is missing; refusing to unseal final`,
      );
    }
    const recordBytes = await readFile(reqRecordPath);
    let recRaw: unknown;
    try {
      recRaw = JSON.parse(recordBytes.toString("utf8"));
    } catch (error) {
      throw new Error(`terminal final refused: unreadable ${reqRecordPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!recRaw || typeof recRaw !== "object" || Array.isArray(recRaw)) {
      throw new Error(`terminal final refused: invalid ${reqRecordPath}: expected JSON object`);
    }
    const recObj = recRaw as Record<string, unknown>;
    if (recObj.gen !== requiredGen) {
      throw new Error(`terminal final record mismatch: ${reqRecordPath} has gen=${JSON.stringify(recObj.gen)}, expected ${requiredGen}`);
    }
    if (!Object.prototype.hasOwnProperty.call(recObj, "winner")) {
      throw new Error(
        `terminal final schema error: ${reqRecordPath} is missing explicit own property "winner" (must be null or non-empty string)`,
      );
    }
    const winnerVal = recObj.winner;
    if (winnerVal !== null && (typeof winnerVal !== "string" || !winnerVal.trim())) {
      throw new Error(
        `terminal final schema error: ${reqRecordPath} has invalid winner=${JSON.stringify(winnerVal)} (must be null or non-empty string)`,
      );
    }
    const rec = recRaw as GenerationRecord;
    if (rec.void) {
      if (rec.winner !== null) {
        throw new Error(
          `terminal final quarantined: ${reqRecordPath} is void (${rec.void}) but has non-null winner=${JSON.stringify(rec.winner)}`,
        );
      }
      if (state.promotions.length !== 0 || state.champion.id !== state.seed.id) {
        throw new Error(
          `terminal final quarantined: ${reqRecordPath} is void (${rec.void}), but state.json has champion "${state.champion.id}" ` +
            `(seed "${state.seed.id}") and ${state.promotions.length} promotion(s)`,
        );
      }
      const verified = await verifyVoidFinalDisposition({
        runDir: ctx.runDir,
        lineage: typeof terminalMarker.lineage === "number" ? terminalMarker.lineage : undefined,
        requiredGen,
        recordBytes,
        ruleBytes,
        state,
        attestationsPath: options?.councilAttestationsPath,
      });
      voidDispositionSha256 = verified.sha256;
    } else if (rec.winner) {
      if (state.champion.id !== rec.winner || !state.promotions.some((p) => p.gen === requiredGen && p.id === rec.winner)) {
        throw new Error(
          `terminal final state mismatch: ${reqRecordPath} promoted "${rec.winner}", but state.json has champion "${state.champion.id}" ` +
            `and promotions ${JSON.stringify(state.promotions)}; refusing to unseal final`,
        );
      }
    } else if (state.champion.id !== state.seed.id || state.promotions.length !== 0) {
      throw new Error(
        `terminal final state mismatch: ${reqRecordPath} has winner=null, but state.json has champion "${state.champion.id}" ` +
          `(seed "${state.seed.id}") and ${state.promotions.length} promotion(s); refusing to unseal final`,
      );
    }
  }
  if (!state.finalStarted) {
    state.finalStarted = new Date().toISOString();
    await saveState(ctx, state);
  }
  ctx.log(`final start: champion ${state.champion.id} on dev + guard + held-out, seed on held-out; the one held-out touch`);
  const champDev = valid(await evaluateArm(ctx, state.champion, "dev", "final-champ-dev", "final"));
  const champGuard = valid(await evaluateArm(ctx, state.champion, "guard", "final-champ-guard", "final"));
  const champHeldRaw = await evaluateArm(ctx, state.champion, "heldout", "final-champ-heldout", "final");
  const seedHeldRaw = await evaluateArm(ctx, state.seed, "heldout", "final-seed-heldout", "final");
  const champHeld = valid(champHeldRaw);
  const seedHeld = valid(seedHeldRaw);
  const heldoutIncomplete = checkStrictHeldoutParts(ctx.pack.exam.strictHeldoutParts, champHeldRaw, seedHeldRaw,
    ctx.pack.exam.strictHeldoutLabels);
  // R2-AS4-S1 (Fable, gate4-fable 44f62817 point 2): one final-level label over every strict part, apparatus by
  // definition (an invalid or missing row is an apparatus fact; a valid low score is never "incomplete")
  const finalIncomplete = heldoutIncomplete && ctx.pack.exam.strictHeldoutLabels
    ? (() => {
        const sp = ctx.pack.exam.strictHeldoutParts ?? {};
        const expectedCells = Object.values(sp).reduce((s, m) => s + Object.values(m).reduce((a, b) => a + b, 0), 0);
        const lost = Object.values(heldoutIncomplete).reduce((s, i) => s + (i.expectedCells - i.validPairedCells), 0);
        const validPairedCells = expectedCells - lost;
        const sum = (k: "lostByClass" | "extraRows", w: string) =>
          Object.values(heldoutIncomplete).reduce((s, i) => s + (i[k]?.[w] ?? 0), 0);
        const amb = sum("lostByClass", "ambiguous");
        const lrn = sum("lostByClass", "learner");
        const extra = (["conflicting", "duplicate", "malformed", "unexpected"] as const).map((w) => [w, sum("extraRows", w)] as const).filter(([, n]) => n > 0)
          .map(([w, n]) => `${n} ${w} row${n === 1 ? "" : "s"}`).join(", ");
        // v1 wording when every lost cell is apparatus-class; else each class named (overseer, Dec 7)
        const words = amb || lrn || extra
          ? ([["apparatus", sum("lostByClass", "apparatus")], ["ambiguous", amb], ["learner-caused", lrn]] as const)
              .filter(([, n]) => n > 0).map(([w, n]) => `${w} ${n}`).join(", ")
          : "apparatus";
        return { label: `NOT ADOPTED: final incomplete (${validPairedCells} of ${expectedCells} paired cells${extra ? `; ${extra}` : ""})${words ? `, ${words}` : ""}`,
          validPairedCells, expectedCells };
      })()
    : undefined;
  const hasParts = Object.keys(ctx.rule.parts ?? {}).length > 0;
  const arm = (runs: RunScore[], isHeldout = false, who: "cand" | "seed" = "cand") => {
    const rawParts = hasParts ? partObjectives(runs, ctx.rule) : undefined;
    if (isHeldout && heldoutIncomplete) {
      const sanitizedParts: Record<string, number | null> | undefined = rawParts ? { ...rawParts } : undefined;
      const incMeta: Record<string, { label: string; validPairedCells: number; expectedCells: number; partialMean: number | null }> = {};
      // R2-AS4-S1 v3 (Astra, motion c160ae82 "the part values ... are null"): on the labelled static path EVERY
      // held-out part value of EVERY held-out arm is null when the final is incomplete, not only the incomplete part's
      // (a complete first-time part of an incomplete final is still an average of a final that does not count). The
      // unlabelled strict path (R2-AS4-A1 dynamics) keeps nulling only the incomplete part, as before.
      if (sanitizedParts && ctx.pack.exam.strictHeldoutLabels) for (const k of Object.keys(sanitizedParts)) sanitizedParts[k] = null;
      for (const [pName, info] of Object.entries(heldoutIncomplete)) {
        if (sanitizedParts && pName in sanitizedParts) sanitizedParts[pName] = null;
        incMeta[pName] = {
          label: info.label,
          validPairedCells: info.validPairedCells,
          expectedCells: info.expectedCells,
          partialMean: null,
        };
      }
      return {
        score: null,   // R2-AS4-S1 v2 (overseer ruling b): no per-arm average over the valid rows of an incomplete final
        objective: null,
        categories: null,
        runs: runs.map((r) => r.runId),
        ...(sanitizedParts ? { parts: sanitizedParts } : {}),
        incomplete: incMeta,
      };
    }
    return {
      score: scoreMean(runs),
      objective: ruleObjective(runs, ctx.rule),
      categories: categoryMeans(runs),
      runs: runs.map((r) => r.runId),
      ...(rawParts ? { parts: rawParts } : {}),
    };
  };
  const dev = compare(champDev, state.seed.devRuns, ctx.rule);
  const seedGuard = scoreMean(state.seed.guardRuns);
  const tol = adoptGuardTol ?? ctx.rule.guardTol;
  const ch = categoryMeans(champHeld);
  const sh = categoryMeans(seedHeld);
  const dropTol = ctx.rule.dropTol ?? 0;
  const incSummary = heldoutIncomplete
    ? Object.entries(heldoutIncomplete)
        .map(([p, info]) => {
          const level = ctx.pack.exam.strictHeldoutLabels?.[p]?.level;
          return `${p}: ${info.label} (n-cell values withheld; ${level ? `NOT the ${level} level` : "NOT K_D level"})`;
        })
        .join("; ")
    : "";
  // One statistic for gate and final: the same one-sided lower bound at rule.confidence the selection gate uses
  // (the dodo round-2 bug: a one-sided gate passed +0.01, a two-sided final CI90 read -0.021 on the same data).
  const criteria: FinalResult["criteria"] = {
    dev_gain: {
      pass: selectionGate(dev, { ...ctx.rule, dropTol: undefined, scoreTol: undefined, parts: undefined }).passed,
      detail: `delta ${dev.objective.delta}, one-sided ${Math.round(ctx.rule.confidence * 100)}% lower ${dev.objective.lower} (CI90 ${dev.objective.ci90.join("..")})`,
    },
    guard: { pass: scoreMean(champGuard) >= seedGuard - tol, detail: `${scoreMean(champGuard).toFixed(4)} vs seed ${seedGuard.toFixed(4)} - ${tol}` },
    heldout_score: heldoutIncomplete
      ? { pass: false, detail: `OVERALL incomplete: ${incSummary}` }
      : hasParts
        ? {
            // with parts the held-out score is the same combined objective (Σ weight × part objective)
            pass: ruleObjective(champHeld, ctx.rule) >= ruleObjective(seedHeld, ctx.rule),
            detail: `objective ${ruleObjective(champHeld, ctx.rule).toFixed(4)}${partsNote(champHeld, ctx.rule)} vs seed ${ruleObjective(seedHeld, ctx.rule).toFixed(4)}${partsNote(seedHeld, ctx.rule)}`,
          }
        : { pass: scoreMean(champHeld) >= scoreMean(seedHeld), detail: `${scoreMean(champHeld).toFixed(4)} vs seed ${scoreMean(seedHeld).toFixed(4)}` },
    heldout_categories: heldoutIncomplete
      ? { pass: false, detail: "not evaluated: final incomplete" }   // R2-AS4-S1 v2: no number, never a pass
      : {
      pass: Object.keys(ch).every((c) => ch[c] >= sh[c] - dropTol),
      detail: Object.keys(ch).map((c) => `${c} ${ch[c].toFixed(2)} vs ${sh[c].toFixed(2)}`).join(", ") || "(no categories)",
    },
  };
  let heldCmp: Comparison | undefined;
  if (hasParts) {
    // Non-inferiority of every part, the selection gate's own code (partsGate), on dev and on held-out.
    const devParts = partsGate(dev, ctx.rule, "dev");
    criteria.dev_parts = {
      pass: devParts.passed,
      detail: `${Object.entries(dev.parts ?? {}).map(([k, v]) => `${k} delta ${v.delta}, lower ${v.lower}`).join("; ")}${devParts.passed ? "" : `: ${devParts.reasons.join("; ")}`}`,
    };
    if (heldoutIncomplete) {
      criteria.heldout_parts = { pass: false, detail: incSummary };
    } else {
      heldCmp = compare(champHeld, seedHeld, ctx.rule);
      const heldParts = partsGate(heldCmp, ctx.rule, "heldout");
      criteria.heldout_parts = {
        pass: heldParts.passed,
        detail: `${Object.entries(heldCmp.parts ?? {}).map(([k, v]) => `${k} delta ${v.delta}, lower ${v.lower}`).join("; ")}${heldParts.passed ? "" : `: ${heldParts.reasons.join("; ")}`}`,
      };
    }
  }
  if (ctx.pack.gate) {
    const devGate = ctx.pack.gate(champDev, state.seed.devRuns, { phase: "final", split: "dev", rule: ctx.rule });
    // Pass raw held-out rows when strictHeldoutParts is active so invalid rows are explicitly caught & reported
    const heldGate = ctx.pack.gate(
      ctx.pack.exam.strictHeldoutParts ? champHeldRaw : champHeld,
      ctx.pack.exam.strictHeldoutParts ? seedHeldRaw : seedHeld,
      { phase: "final", split: "heldout", rule: ctx.rule },
    );
    criteria.pack_dev = { pass: devGate.length === 0, detail: devGate.join("; ") || "ok" };
    criteria.pack_heldout = { pass: heldGate.length === 0, detail: heldGate.join("; ") || "ok" };
  }
  const selectionNotTested = Boolean(voidDispositionSha256);
  const noPromotedChange = selectionNotTested || state.promotions.length === 0 || state.champion.id === state.seed.id;
  const finalLabel = selectionNotTested ? VOID_FINAL_LABEL : noPromotedChange ? "no promoted change" : undefined;
  if (noPromotedChange) {
    criteria.promoted_candidate = {
      pass: false,
      detail: selectionNotTested
        ? VOID_FINAL_LABEL
        : "no promoted change (champion === seed); terminal reference measurement only",
    };
  }
  const adopt = !noPromotedChange && !heldoutIncomplete && Object.values(criteria).every((c) => c.pass);
  const champHeldArm = arm(champHeld, true, "cand");
  const seedHeldArm = arm(seedHeld, true, "seed");
  const replicateReport = noPromotedChange
    ? {
        champHeldoutObjective: champHeldArm.objective,
        seedHeldoutObjective: seedHeldArm.objective,
        replicateSpread:
          champHeldArm.objective !== null && seedHeldArm.objective !== null
            ? Math.round((champHeldArm.objective - seedHeldArm.objective) * 1e6) / 1e6
            : null,
        headlineLevel:
          champHeldArm.objective !== null && seedHeldArm.objective !== null
            ? Math.min(champHeldArm.objective, seedHeldArm.objective)
            : null,
        heldoutCriteriaQuoted: false as const,
      }
    : undefined;
  const result: FinalResult = {
    rule: { path: rulePath, sha256: createHash("sha256").update(ruleText).digest("hex"), registeredAt },
    arms: {
      "champ-dev": arm(champDev),
      "champ-guard": arm(champGuard),
      "champ-heldout": champHeldArm,
      "seed-heldout": seedHeldArm,
    },
    criteria,
    adopt,
    // R2-AS4-A1 item 3 / R2-AS4-S1: the final without promotion (or after a void) gains "incomplete" in its label
    ...(noPromotedChange ? { noPromotedChange: true, label: heldoutIncomplete ? `${finalLabel}, incomplete` : finalLabel, replicateReport } : {}),
    ...(selectionNotTested ? { selectionNotTested: true, voidDispositionSha256 } : {}),
    ...(heldoutIncomplete ? { heldoutIncomplete } : {}),
    ...(finalIncomplete ? { finalIncomplete } : {}),
    ...(hasParts && heldCmp ? { comparisons: { dev, heldout: heldCmp } } : {}),
  };
  await writeJson(finalPath, result);
  const ledgerPrefix = selectionNotTested
    ? `${VOID_FINAL_LABEL}; `
    : noPromotedChange
      ? "no promoted change; "
      : "";
  const statusTags = [finalLabel, finalIncomplete?.label, incSummary].filter(Boolean).join("; ");
  // Fable C (rev 3): when noPromotedChange is true, exclude ALL heldout_* / pack_heldout criteria lines
  // from the lineage-not-adopted ledger summary — name ONLY promoted_candidate and the explicit label!
  const outcomeSummary = noPromotedChange
    ? `${ledgerPrefix}adoption failed: promoted_candidate FAIL${incSummary ? ` [${finalIncomplete ? `${finalIncomplete.label}; ` : ""}${incSummary}]` : ""}`
    : `adoption ${result.adopt ? "PASSED" : "failed"}${incSummary ? ` [${finalIncomplete ? `${finalIncomplete.label}; ` : ""}${incSummary}]` : ""}: ` +
      `${Object.entries(criteria).map(([k, v]) => `${k} ${v.pass ? "ok" : "FAIL"}`).join(", ")}`;
  await tryAppendLedgerEvents(ctx.runDir, [
    {
      side: "student",
      actor: "hegemon",
      kind: "heldout-evaluated",
      subject: state.champion.id,
      summary: `held-out touched once: champion ${state.champion.id} and seed${statusTags ? ` (${statusTags})` : ""}`,
      generation: state.gen,
    },
    {
      side: "student",
      actor: "hegemon",
      kind: result.adopt ? "lineage-adopted" : "lineage-not-adopted",
      subject: state.champion.id,
      summary: outcomeSummary,
      generation: state.gen,
    },
  ]);
  ctx.log(`final done: adopt=${result.adopt}${statusTags ? ` (${statusTags})` : ""}`);
  return result;
}

export interface Proposal {
  id: string;
  label: string;
  rationale: string;
  dir: string;
  files: Files;
}

/**
 * Instrument domains (scenarios, scoring, benchmark): drafted, gated by the
 * same allowlist / additive-only / frozen checks, and written as reviewable
 * proposals. Never selected by a score; `apply` installs one with a revert
 * bundle, which changes the exam digest and so needs a new lineage.
 */
export async function propose(ctx: Context, options: { count: number; model: ModelRequest; evidence?: string }): Promise<Proposal[]> {
  if (ctx.domain.kind !== "instrument") throw new Error(`${ctx.domain.name} is a student domain: climb it with \`run\``);
  const current = await loadDomainFiles(ctx.domain);
  const dossier = options.evidence ?? "(no evaluation evidence supplied)";
  assertNoHeldout(ctx.pack.exam, dossier, "the proposal evidence");
  const validate = (files: Files): string[] => {
    try {
      assertDomainFiles(ctx.domain, files, current, ctx.pack.frozen);
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)];
    }
    return [...examLeaks({ ...ctx.pack.exam, dev: [], guard: [] }, files, current), ...(ctx.pack.lint?.(files, current, ctx.domain) ?? [])];
  };
  const pdir = join(ctx.runDir, "proposals");
  await mkdir(pdir, { recursive: true });
  const drafted = await draftCandidates(options.model, {
    generation: 0,
    count: options.count,
    domainName: ctx.domain.name,
    skill: await readFile(ctx.domain.skill, "utf8"),
    objective: ctx.pack.objective,
    artifacts: ctx.domain.artifacts,
    champion: current,
    dossier,
    validate,
    onAttempt: async (attempt: DraftAttempt) => {
      await writeFile(join(pdir, "draft-attempts.jsonl"), `${JSON.stringify(attempt)}\n`, { flag: "a" });
    },
  });
  const out: Proposal[] = [];
  for (const c of drafted) {
    const id = `prop-${ctx.domain.name}-${c.id.slice(c.id.indexOf("-") + 1)}`;
    const dir = join(pdir, id);
    await writeCandidate(dir, c.files, { id, label: c.label, rationale: c.rationale, domain: ctx.domain.name, changed: Object.keys(c.files) });
    out.push({ id, label: c.label, rationale: c.rationale, dir, files: c.files });
  }
  await tryAppendLedgerEvents(
    ctx.runDir,
    out.map((p) => ({ side: "teacher" as const, actor: "hegemon", kind: "proposal-drafted" as const, subject: p.id, summary: `${ctx.domain.name} proposal "${p.label}" drafted for review`, refs: { proposalId: p.id } })),
  );
  return out;
}
