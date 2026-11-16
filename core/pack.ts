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
  /** A domain with its own exam / evaluator / rules: these replace the pack's for this domain (makeContext). */
  overrides?: Partial<Pick<Pack, "exam" | "promotion" | "objective" | "frozen" | "evaluate" | "dossier" | "lint" | "screen" | "scriptedDraft" | "finalCriteria">>;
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
}

export interface DossierContext {
  generation: number;
  domain: Domain;
  champion: CandidateRef;
  championRuns: RunScore[];
  memory: MemoryEntry[];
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
  evaluate(request: EvaluateRequest): Promise<RunScore[]>;
  /** Extra evidence for the drafter (dev runs only). */
  dossier?(context: DossierContext): Promise<string>;
  /** Exam leakage or other content checks; returns problems (empty = clean). */
  lint?(candidate: Files, champion: Files, domain: Domain): string[];
  /** Advisory pre-evaluation screen: ids to keep (others skip evaluation). */
  screen?(candidates: CandidateRef[], champion: CandidateRef, generation: number): Promise<string[]>;
  /** Extra adoption criteria for `final` (e.g. no suite drops more than 2 cells on held-out); all must pass. */
  finalCriteria?(arms: { champHeld: RunScore[]; seedHeld: RunScore[] }): Record<string, { pass: boolean; detail: string }>;
  /** Deterministic offline drafts for smoke tests (`--drafter scripted`). */
  scriptedDraft?(domain: Domain, champion: Files, count: number, generation: number): DraftedCandidate[];
}

export interface DraftedCandidate {
  label: string;
  rationale: string;
  files: Files;
}
