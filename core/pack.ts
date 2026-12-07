/**
 * The Pack interface: everything use-case specific lives behind it.
 *
 * Core runs the loop (draft, screen, evaluate on a frozen exam, gate, promote,
 * ledger, revert, spend). A pack says WHAT is mutable (domains + allowlists +
 * one SKILL.md each), HOW a candidate is scored (evaluate), and WHICH
 * scenarios make up the exam (dev / guard / held-out).
 */

export type Split = "dev" | "guard" | "heldout";

/** Candidate artifact contents keyed by path relative to the domain root. */
export type Files = Record<string, string>;

export interface Exam {
  dev: string[];
  guard: string[];
  /** Touched once per lineage, by `final`, never by a generation or a drafter. */
  heldout: string[];
  /** Runs per scenario per arm. */
  reps: number;
  /**
   * Optional exact number of runs a complete arm of a split has, for a pack whose evaluator runs an uneven number of
   * reps per scenario (e.g. 1 rep on saturated regression scenarios, more on the discriminating ones). The
   * completeness check (>= 90 % valid) uses it instead of `split length x reps`. Absent = `length x reps` (legacy).
   */
  expected?: Partial<Record<Split, number>>;
  /**
   * Optional exact expected held-out cell counts per opaque scenario token for strict parts that cannot use
   * reduced-denominator headlines (R2-AS4-A1: sealed dynamics 3 strata x 16 reps = 48 cells). When set, `finalPass`
   * checks exact paired completeness across both held-out arms; if any paired cell is missing or invalid, marks
   * `final.json` & ledger `"incomplete (n of 48 paired cells)"`, suppresses `K_D` / `OVERALL` headlines, and sets
   * `adopt: false`. Absent on L1-L13 (zero change to historical lineages).
   */
  strictHeldoutParts?: Record<string, Record<string, number>>;
  /**
   * Optional wording per strict part (R2-AS4-S1, a static-only lineage's sealed static parts): `cells` is the label's
   * noun ("incomplete (n of 48 paired static cells)") and `level` the name the n-cell values are never called
   * ("NOT the K (static known) level"). Absent: "paired cells" and "K_D", exactly as before (R2-AS4-A1).
   */
  strictHeldoutLabels?: Record<string, { cells?: string; level?: string }>;
}

export interface Domain {
  name: string;
  /**
   * student: climbed by the loop (selected by score against a frozen exam).
   * instrument: changes the exam itself (scenarios, scoring). Never selected
   * by the score it defines; drafted as a reviewable proposal and applied
   * between lineages, which changes the exam digest.
   */
  kind: "student" | "instrument";
  /** Absolute path of the domain's drafter instructions. */
  skill: string;
  /** Absolute directory the artifact paths resolve against. */
  root: string;
  /** Allowlist: exact relative paths, or patterns with one `*` in the last
   * segment (e.g. `proposals/prop-*.toml`). */
  artifacts: string[];
  /** Only NEW files matching the allowlist; existing files are never edited. */
  additiveOnly?: boolean;
  /** Domain fairness check over candidate content; throws with a reason. */
  validate?(files: Files, current: Files): void;
  /** How an applied change takes effect (shown in REVERT.md). */
  applyNotes?: string;
  /** Set when `apply` must be refused here (e.g. its deeper gates still run elsewhere): the reason. */
  proposeOnly?: string;
}

/** One scored run of one candidate. */
export interface RunScore {
  scenarioId: string;
  rep: number;
  runId: string;
  /** The run's scalar (lane composite, bench success rate, ...). */
  score: number;
  /** Optional per-category scores (e.g. a rubric panel's min over judges). */
  categories?: Record<string, number>;
  valid: boolean;
  /** The objective part this run's scenario belongs to, when the rule has `parts` (a name in `rule.parts`). */
  part?: string;
  /** Free-form extras (usd, sim/real, gap, ...); `usd` is summed into spend. */
  metrics?: Record<string, number | string | null>;
}

export interface CandidateRef {
  id: string;
  label: string;
  /** Directory holding the candidate's files at their domain-relative paths. */
  dir: string;
  files: Files;
}

export interface EvaluateRequest {
  domain: Domain;
  candidate: CandidateRef;
  split: Split;
  scenarios: string[];
  reps: number;
  /** Unique, stable name for this arm's evaluation (resumable caches key on it). */
  tag: string;
  runDir: string;
}

/** How a candidate earns promotion. Defaults: core/stats.ts DEFAULT_PROMOTION. */
export interface PromotionRule {
  /** One-sided confidence for the objective gain: lower quantile 1-confidence must be > 0. */
  confidence: number;
  resamples: number;
  seed: number;
  /** Category means above this add nothing (raise weak categories, not strong ones). */
  cap?: number;
  /** No category may fall more than this. */
  dropTol?: number;
  /** Dev run-score mean may not fall more than this below the champion's. */
  scoreTol?: number;
  /** Guard run-score mean may not fall more than this below the gen-0 incumbent's. */
  guardTol: number;
  /** Generations without a promotion before the lineage stops. */
  plateau: number;
  /**
   * Paired cells: runs are matched by (scenarioId, rep) and resampled together (both arms valid on the same
   * cell). Use when a rep is a shared cell (same seed / world for both arms), not an independent repeat.
   */
  paired?: boolean;
  /**
   * How the objective weighs runs when there are no per-category scores. "cell" (default): the mean over runs, so a
   * scenario weighs by its number of runs. "scenario": the mean of per-scenario means, so every scenario weighs
   * the same whatever its reps (equal to "cell" when every scenario has the same number of runs). Applies to the
   * reported objective and inside `compare`'s bootstrap, in selection and in final alike.
   */
  weighting?: "cell" | "scenario";
  /**
   * Optional parts of the objective (e.g. `known` and `first_time`). Every run carries `part`. The objective is
   * Σ weight × (that part's objective, with `weighting` inside the part); `compare` reports each part's delta and
   * one-sided lower bound from the same resamples, and a part with `tol` is non-inferior only if its lower bound is
   * above −tol (dev; `heldoutTol` in the final's held-out comparison). `bar: true` puts the loop's `--bar` on that
   * part alone. `opaque: true`: the dossier shows that part as an aggregate only (no scenario ids, no per-scenario
   * numbers), checked fail-closed like held-out. Absent = the single objective, byte-identical to before.
   */
  parts?: Record<string, ObjectivePart>;
}

export interface ObjectivePart {
  weight: number;
  tol?: number;
  heldoutTol?: number;
  bar?: boolean;
  opaque?: boolean;
}

/** Where a pack gate is asked: the dev selection gate, or the final's dev / held-out comparison. */
export interface GateContext {
  phase: "selection" | "final";
  split: Split;
  rule: PromotionRule;
}

export interface MemoryEntry {
  gen: number;
  id: string;
  label: string;
  rationale: string;
  delta: number;
  ci: [number, number];
  categories: Record<string, number>;
  scoreDelta: number;
  verdict: string;
  /** With rule.parts: each part's delta (aggregates only). */
  parts?: Record<string, number>;
}

export interface DossierContext {
  generation: number;
  domain: Domain;
  champion: CandidateRef;
  championRuns: RunScore[];
  memory: MemoryEntry[];
  runDir: string;
}

/** What a pack decides its required drafts from (Pack.requiredDrafts). */
export interface RequiredDraftsContext {
  generation: number;
  domain: Domain;
  /** The champion's files this generation's candidates start from. */
  champion: Files;
  runDir: string;
}

export interface Pack {
  name: string;
  dir: string;
  domains: Domain[];
  exam: Exam;
  promotion?: Partial<PromotionRule>;
  /** Appended to every SKILL prompt (the lineage objective). */
  objective?: string;
  /** Absolute paths whose bytes are part of the exam (judge code, physics, ...). */
  frozen?: string[];
  /**
   * Optional roots for `frozen` paths: a frozen path under one of these roots is digested by `<label>:<path relative
   * to the root>` instead of its absolute path, so the same commit gives the same exam digest in any checkout
   * directory. Absent = the legacy digest (absolute paths), which keeps every exam frozen before this field existed
   * byte-identical.
   */
  frozenRoots?: Record<string, string>;
  evaluate(request: EvaluateRequest): Promise<RunScore[]>;
  /** Extra evidence for the drafter (dev runs only). */
  dossier?(context: DossierContext): Promise<string>;
  /** Exam leakage or other content checks; returns problems (empty = clean). `meta`: the drafted candidate's label,
   * rationale and declared manifest fields (Pack.draftFields), when the check runs on a draft (absent for packs or
   * callers that predate it). */
  lint?(candidate: Files, champion: Files, domain: Domain, meta?: DraftMeta): string[];
  /**
   * Optional manifest fields the drafter may declare for each candidate in a domain (name -> one line saying what to
   * put in it, e.g. `combines` -> "the earlier candidate ids this candidate stacks"). They are asked for in the
   * response format, kept as JSON values in the candidate's candidate.json (top-level keys) and passed to `lint` as
   * `meta.fields`. Absent or {} = the prompt and candidate.json exactly as before. Names must not be candidate.json's
   * own keys (id, label, rationale, changed, required, domain) or the response's (slot, files).
   */
  draftFields?(domain: Domain): Record<string, string>;
  /**
   * Extra pre-registered gates beyond the objective (e.g. no drop in a secondary metric, a latency ceiling):
   * reasons the candidate fails, empty = pass. Applied in the dev selection gate and again, with the same code,
   * in `final` (champion vs seed on dev and on held-out), so gate and final use one rule.
   */
  gate?(candidate: RunScore[], incumbent: RunScore[], context: GateContext): string[];
  /** Advisory pre-evaluation screen: ids to keep (others skip evaluation). */
  screen?(candidates: CandidateRef[], champion: CandidateRef, generation: number): Promise<string[]>;
  /** Deterministic offline drafts for smoke tests (`--drafter scripted`). */
  scriptedDraft?(domain: Domain, champion: Files, count: number, generation: number): DraftedCandidate[];
  /**
   * Optional candidates the pack itself puts into a generation before the drafter drafts the rest (e.g. a candidate a
   * pre-registered decision requires). Each is kept as the files that differ from the champion, validated and linted
   * like any draft, first, in order (a refused one is dropped and recorded in gens/gen-N/required.json, never
   * repaired); at most `count` are kept. The drafter is asked for the remaining slots and told which slots are taken
   * (label + rationale); with no slot left it is not called. Absent or [] = the generation exactly as before.
   */
  requiredDrafts?(context: RequiredDraftsContext): DraftedCandidate[] | Promise<DraftedCandidate[]>;
  /**
   * Optional apparatus void (e.g. a pre-registered rule that a generation whose comparison arm could not be measured is
   * a rig fault, not a verdict). Called once per generation after every kept candidate's dev arm is scored and gated,
   * before the guard. A non-empty reason voids the generation: nobody is promoted, the champion is not recorded as
   * retained, the plateau streak does not move, gens/gen-N/record.json carries `void` (the reason), each measured
   * candidate's memory verdict is "void: <reason>", and the loop goes on to the next generation. Absent, null or "" =
   * the generation exactly as before.
   */
  voidGeneration?(context: VoidGenerationContext): string | null | Promise<string | null>;
}

/** What a pack decides a generation's void from (Pack.voidGeneration). */
export interface VoidGenerationContext {
  generation: number;
  runDir: string;
  /** the generation's candidate ids (screened-out ones included) */
  candidates: string[];
}

/** This core honours Pack.voidGeneration (a pack may test it with `import * as`; an older core has no such export). */
export const VOID_GENERATION_HOOK = true;

export interface DraftedCandidate {
  label: string;
  rationale: string;
  files: Files;
  /** The declared manifest fields (Pack.draftFields), when any. */
  fields?: Record<string, unknown>;
}

/** What `lint` is told about a drafted candidate besides its files. */
export interface DraftMeta {
  label: string;
  rationale: string;
  fields: Record<string, unknown>;
}

/** candidate.json's and the drafter response's own keys: never a Pack.draftFields name. */
export const RESERVED_DRAFT_FIELDS = ["id", "label", "rationale", "changed", "required", "domain", "slot", "files"];

/** The pack's manifest fields for a domain ({} without the hook); throws on a reserved name. */
export function draftFieldsFor(pack: Pick<Pack, "draftFields">, domain: Domain): Record<string, string> {
  const fields = pack.draftFields?.(domain) ?? {};
  const bad = Object.keys(fields).filter((k) => RESERVED_DRAFT_FIELDS.includes(k) || !/^[a-z][a-z0-9_]*$/.test(k));
  if (bad.length > 0) throw new Error(`Pack.draftFields: reserved or malformed name(s) ${bad.join(", ")}`);
  return fields;
}
