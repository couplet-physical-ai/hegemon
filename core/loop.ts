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
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  if (existsSync(recordPath)) return JSON.parse(await readFile(recordPath, "utf8")) as GenerationRecord;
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
  arms: Record<string, { score: number; objective: number; categories: Record<string, number>; runs: string[]; parts?: Record<string, number> }>;
  criteria: Record<string, { pass: boolean; detail: string }>;
  adopt: boolean;
  /** Only with rule.parts: the dev and held-out comparisons behind the criteria (each part's delta and lower bound). */
  comparisons?: { dev: Comparison; heldout: Comparison };
}

/**
 * The lineage's one held-out touch: champion on dev + guard + held-out, the
 * seed on held-out, one pass. Requires ADOPTION-RULE.md in the run dir before
 * it starts. Criteria (lineage 21's rule, generic): dev gain CI90 > 0 vs the
 * seed's gen-0 runs; guard >= seed guard - adoptGuardTol; held-out score >=
 * the seed's; no held-out category below the seed's by more than dropTol.
 */
export async function finalPass(ctx: Context, adoptGuardTol?: number): Promise<FinalResult> {
  const state = await loadState(ctx);
  if (!state) throw new Error("no lineage in this run dir");
  const finalPath = join(ctx.runDir, "final.json");
  if (existsSync(finalPath)) throw new Error(`held-out was already touched for this lineage (${finalPath}); it is touched once`);
  const rulePath = join(ctx.runDir, "ADOPTION-RULE.md");
  if (!existsSync(rulePath)) throw new Error("final needs ADOPTION-RULE.md (pre-registered) in the run dir before it starts");
  const ruleText = await readFile(rulePath, "utf8");
  const registeredAt = (await stat(rulePath)).mtime.toISOString();
  if (!state.finalStarted) {
    state.finalStarted = new Date().toISOString();
    await saveState(ctx, state);
  }
  ctx.log(`final start: champion ${state.champion.id} on dev + guard + held-out, seed on held-out; the one held-out touch`);
  const champDev = valid(await evaluateArm(ctx, state.champion, "dev", "final-champ-dev", "final"));
  const champGuard = valid(await evaluateArm(ctx, state.champion, "guard", "final-champ-guard", "final"));
  const champHeld = valid(await evaluateArm(ctx, state.champion, "heldout", "final-champ-heldout", "final"));
  const seedHeld = valid(await evaluateArm(ctx, state.seed, "heldout", "final-seed-heldout", "final"));
  const hasParts = Object.keys(ctx.rule.parts ?? {}).length > 0;
  const arm = (runs: RunScore[]) => ({
    score: scoreMean(runs),
    objective: ruleObjective(runs, ctx.rule),
    categories: categoryMeans(runs),
    runs: runs.map((r) => r.runId),
    ...(hasParts ? { parts: partObjectives(runs, ctx.rule) } : {}),
  });
  const dev = compare(champDev, state.seed.devRuns, ctx.rule);
  const seedGuard = scoreMean(state.seed.guardRuns);
  const tol = adoptGuardTol ?? ctx.rule.guardTol;
  const ch = categoryMeans(champHeld);
  const sh = categoryMeans(seedHeld);
  const dropTol = ctx.rule.dropTol ?? 0;
  // One statistic for gate and final: the same one-sided lower bound at rule.confidence the selection gate uses
  // (the dodo round-2 bug: a one-sided gate passed +0.01, a two-sided final CI90 read -0.021 on the same data).
  const criteria: FinalResult["criteria"] = {
    dev_gain: {
      pass: selectionGate(dev, { ...ctx.rule, dropTol: undefined, scoreTol: undefined, parts: undefined }).passed,
      detail: `delta ${dev.objective.delta}, one-sided ${Math.round(ctx.rule.confidence * 100)}% lower ${dev.objective.lower} (CI90 ${dev.objective.ci90.join("..")})`,
    },
    guard: { pass: scoreMean(champGuard) >= seedGuard - tol, detail: `${scoreMean(champGuard).toFixed(4)} vs seed ${seedGuard.toFixed(4)} - ${tol}` },
    heldout_score: hasParts
      ? {
          // with parts the held-out score is the same combined objective (Σ weight × part objective)
          pass: ruleObjective(champHeld, ctx.rule) >= ruleObjective(seedHeld, ctx.rule),
          detail: `objective ${ruleObjective(champHeld, ctx.rule).toFixed(4)}${partsNote(champHeld, ctx.rule)} vs seed ${ruleObjective(seedHeld, ctx.rule).toFixed(4)}${partsNote(seedHeld, ctx.rule)}`,
        }
      : { pass: scoreMean(champHeld) >= scoreMean(seedHeld), detail: `${scoreMean(champHeld).toFixed(4)} vs seed ${scoreMean(seedHeld).toFixed(4)}` },
    heldout_categories: {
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
    heldCmp = compare(champHeld, seedHeld, ctx.rule);
    const heldParts = partsGate(heldCmp, ctx.rule, "heldout");
    criteria.heldout_parts = {
      pass: heldParts.passed,
      detail: `${Object.entries(heldCmp.parts ?? {}).map(([k, v]) => `${k} delta ${v.delta}, lower ${v.lower}`).join("; ")}${heldParts.passed ? "" : `: ${heldParts.reasons.join("; ")}`}`,
    };
  }
  if (ctx.pack.gate) {
    const devGate = ctx.pack.gate(champDev, state.seed.devRuns, { phase: "final", split: "dev", rule: ctx.rule });
    const heldGate = ctx.pack.gate(champHeld, seedHeld, { phase: "final", split: "heldout", rule: ctx.rule });
    criteria.pack_dev = { pass: devGate.length === 0, detail: devGate.join("; ") || "ok" };
    criteria.pack_heldout = { pass: heldGate.length === 0, detail: heldGate.join("; ") || "ok" };
  }
  const result: FinalResult = {
    rule: { path: rulePath, sha256: createHash("sha256").update(ruleText).digest("hex"), registeredAt },
    arms: { "champ-dev": arm(champDev), "champ-guard": arm(champGuard), "champ-heldout": arm(champHeld), "seed-heldout": arm(seedHeld) },
    criteria,
    adopt: Object.values(criteria).every((c) => c.pass),
    ...(hasParts && heldCmp ? { comparisons: { dev, heldout: heldCmp } } : {}),
  };
  await writeJson(finalPath, result);
  await tryAppendLedgerEvents(ctx.runDir, [
    { side: "student", actor: "hegemon", kind: "heldout-evaluated", subject: state.champion.id, summary: `held-out touched once: champion ${state.champion.id} and seed`, generation: state.gen },
    {
      side: "student",
      actor: "hegemon",
      kind: result.adopt ? "lineage-adopted" : "lineage-not-adopted",
      subject: state.champion.id,
      summary: `adoption ${result.adopt ? "PASSED" : "failed"}: ${Object.entries(criteria).map(([k, v]) => `${k} ${v.pass ? "ok" : "FAIL"}`).join(", ")}`,
      generation: state.gen,
    },
  ]);
  ctx.log(`final done: adopt=${result.adopt}`);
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
