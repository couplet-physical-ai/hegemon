/**
 * The change ledger: one append-only JSONL record of both sides of the loop.
 * Student side: drafts, evaluations, promotions, the held-out touch.
 * Teacher side: proposals, applied changes, reverts (exam digests before/after).
 *
 * <run>/change-ledger.jsonl, one event per line, O_APPEND only. Selected events
 * also mirror one line into the run journal (HEGEMON_RUN_NOTES, default
 * <run>/NOTES.md). Appends are reporting, never control flow: a failed append
 * warns and the operation stands. (From site-ems-ui hegemon/src/change-ledger.ts.)
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const CHANGE_LEDGER_PATH = "change-ledger.jsonl";

export type LedgerSide = "teacher" | "student";
export type LedgerActor = string;

export type LedgerEventKind =
  // Student side (the climbed artifact's lineage).
  | "lineage-started"
  | "candidate-drafted"
  | "candidate-rejected"
  | "candidate-screened-out"
  | "generation-evaluated"
  | "champion-promoted"
  | "champion-retained"
  | "champion-gate-rejected"
  | "heldout-evaluated"
  | "lineage-adopted"
  | "lineage-not-adopted"
  // Teacher side (the measuring instrument and applied changes).
  | "proposal-drafted"
  | "change-applied"
  | "change-reverted"
  | "note";

export interface ChangeLedgerEvent {
  schemaVersion: 1;
  ts: string;
  side: LedgerSide;
  actor: LedgerActor;
  kind: LedgerEventKind;
  /** What the event is about: candidate id, proposal id, change id, report
   * path, scenario id — the primary key of the underlying artifact. */
  subject: string;
  /** One human-readable sentence; the NOTES mirror uses it verbatim. */
  summary: string;
  lineageId?: string;
  generation?: number;
  /** Exam digest around the event (teacher side). */
  examDigestBefore?: string | null;
  examDigestAfter?: string | null;
  /** Evidence tokens (run ids, scenario ids, gen-<n>, finding kinds). */
  evidence?: string[];
  /** Pointers into the underlying artifacts. */
  refs?: {
    changeId?: string;
    proposalId?: string;
    prUrl?: string;
    runIds?: string[];
    objectiveDelta?: number;
    lower?: number;
  };
}

export type NewLedgerEvent = Omit<ChangeLedgerEvent, "schemaVersion" | "ts"> & { ts?: string };

/** Event kinds that also mirror one line into the run NOTES journal. The
 * high-frequency student telemetry (every generation) stays ledger-only;
 * anything that changes WHO the champion is or WHAT the exam is makes the
 * human journal. */
const NOTES_KINDS: ReadonlySet<LedgerEventKind> = new Set<LedgerEventKind>([
  "lineage-started",
  "champion-promoted",
  "champion-gate-rejected",
  "heldout-evaluated",
  "lineage-adopted",
  "lineage-not-adopted",
  "proposal-drafted",
  "change-applied",
  "change-reverted",
]);

export function changeLedgerPath(outDir: string): string {
  return join(outDir, CHANGE_LEDGER_PATH);
}

/** Appends events (one JSONL line each, O_APPEND — never a rewrite) and
 * mirrors NOTES-worthy ones into the run journal. */
export async function appendLedgerEvents(
  outDir: string,
  events: NewLedgerEvent[],
): Promise<ChangeLedgerEvent[]> {
  if (events.length === 0) return [];
  const path = changeLedgerPath(outDir);
  await mkdir(dirname(path), { recursive: true });
  const complete: ChangeLedgerEvent[] = events.map((event) => ({
    schemaVersion: 1,
    ts: event.ts ?? new Date().toISOString(),
    ...event,
  }));
  await appendFile(path, complete.map((event) => `${JSON.stringify(event)}\n`).join(""), "utf8");
  for (const event of complete) {
    if (NOTES_KINDS.has(event.kind)) await appendRunNote(outDir, event);
  }
  return complete;
}

/** Best-effort ledger append for call sites where reporting must never fail
 * the underlying operation. Returns false (and warns) on failure. */
export async function tryAppendLedgerEvents(
  outDir: string,
  events: NewLedgerEvent[],
  log?: (line: string) => void,
): Promise<boolean> {
  try {
    await appendLedgerEvents(outDir, events);
    return true;
  } catch (error) {
    (log ?? ((line: string) => process.stderr.write(`${line}\n`)))(
      `change-ledger append failed (operation unaffected): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

export async function readLedger(outDir: string): Promise<ChangeLedgerEvent[]> {
  let raw: string;
  try {
    raw = await readFile(changeLedgerPath(outDir), "utf8");
  } catch {
    return [];
  }
  const events: ChangeLedgerEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as ChangeLedgerEvent);
    } catch {
      // A torn tail line (crash mid-append) is skipped, never fatal: every
      // complete line before it remains readable.
    }
  }
  return events;
}

export interface LedgerFilter {
  side?: LedgerSide;
  kind?: LedgerEventKind;
  generation?: number;
  since?: string;
}

export function filterLedger(
  events: ChangeLedgerEvent[],
  filter: LedgerFilter,
): ChangeLedgerEvent[] {
  return events.filter(
    (event) =>
      (filter.side === undefined || event.side === filter.side) &&
      (filter.kind === undefined || event.kind === filter.kind) &&
      (filter.generation === undefined || event.generation === filter.generation) &&
      (filter.since === undefined || event.ts >= filter.since),
  );
}

export function renderLedger(events: ChangeLedgerEvent[]): string {
  if (events.length === 0) return "(change ledger is empty)";
  return events
    .map((event) => {
      const gen = event.generation !== undefined ? ` gen-${String(event.generation)}` : "";
      const stack =
        event.examDigestBefore && event.examDigestAfter
          ? event.examDigestBefore === event.examDigestAfter
            ? ` [exam ${event.examDigestAfter}]`
            : ` [exam ${event.examDigestBefore} -> ${event.examDigestAfter}]`
          : "";
      return (
        `${event.ts}  ${event.side.toUpperCase().padEnd(7)} ${event.kind}${gen}` +
        `${stack}\n  ${event.subject}: ${event.summary}` +
        (event.refs?.prUrl ? `\n  PR: ${event.refs.prUrl}` : "") +
        (event.evidence?.length ? `\n  evidence: ${event.evidence.join(", ")}` : "")
      );
    })
    .join("\n");
}

/** Appends one journal line to the run NOTES file. The run supervisors keep
 * NOTES.md one level above the data root by convention; HEGEMON_RUN_NOTES
 * overrides, default <out>/NOTES.md. Missing file is created; failures are
 * swallowed by the caller (tryAppendLedgerEvents). */
async function appendRunNote(outDir: string, event: ChangeLedgerEvent): Promise<void> {
  const notesPath = process.env.HEGEMON_RUN_NOTES ?? join(outDir, "NOTES.md");
  const line =
    `- ${event.ts} — [${event.side}/${event.actor}] ${event.kind}: ${event.summary}` +
    (event.refs?.prUrl ? ` (${event.refs.prUrl})` : "") +
    "\n";
  await mkdir(dirname(notesPath), { recursive: true });
  await appendFile(notesPath, line, "utf8");
}
