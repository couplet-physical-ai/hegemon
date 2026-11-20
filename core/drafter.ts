/**
 * The drafter: one SKILL.md per domain, Claude Opus 5.5 on Bedrock.
 *
 * system = the domain's SKILL.md + the pack objective + the JSON response contract
 * user   = the champion's artifact files + the dossier (dev evidence only)
 *
 * Every drafted candidate is validated (allowlist, domain fairness, exam
 * leakage); invalid slots get at most `repairRounds` repair requests carrying
 * only the errors and the invalid drafts (never the dossier), then authoring
 * fails closed. Bedrock request shape, content-filter re-sends and the
 * authoring/repair flow come from site-ems-ui hegemon/src/drafter.ts.
 */

import { createHash } from "node:crypto";
import { BedrockRuntimeClient, ConverseStreamCommand, type ConverseStreamOutput } from "@aws-sdk/client-bedrock-runtime";
import { filesDigest } from "./fairness.ts";
import type { DraftedCandidate, DraftMeta, Files } from "./pack.ts";
import { recordConverseUsage, type TokenLedger } from "./spend.ts";

export const DEFAULT_MODEL_ID = "global.anthropic.claude-opus-5-5";
/** high, not xhigh: xhigh drafts get content-filtered (lineage 15-21). */
export const DEFAULT_EFFORT = "high";
export const DEFAULT_MAX_TOKENS = 128_000;
export const FILTER_RESENDS = 5;
export const MAX_REPAIR_ROUNDS = 2;

export type Effort = "low" | "medium" | "high" | "xhigh";
export type ModelRequest = (system: string, user: string) => Promise<string>;

/** Hegemon drafts and writes code with Opus 5.5 only. Fable is refused. */
export function assertDrafterModel(modelId: string): void {
  if (/fable/i.test(modelId)) throw new Error(`refusing drafter model ${modelId}: never Fable for drafting (AGENTS.md)`);
}

/** Opus 5.5 always thinks (adaptive) and takes output_config.effort as its only
 * reasoning control; thinking/budget_tokens/temperature are HTTP 400 on Converse. */
export function reasoningRequestFields(
  modelId: string,
  effort: Effort,
  maxTokens: number,
): { inferenceConfig: { maxTokens: number; temperature?: number }; additionalModelRequestFields: Record<string, { [key: string]: string }> } {
  if (modelId.includes("claude-opus-5-5")) {
    return { inferenceConfig: { maxTokens }, additionalModelRequestFields: { output_config: { effort } } };
  }
  return {
    inferenceConfig: { maxTokens, temperature: 1 },
    additionalModelRequestFields: { thinking: { type: "adaptive" }, output_config: { effort } },
  };
}

/** Re-sends a request whose output Bedrock filtered (stopReason content_filtered);
 * a draft that stays filtered throws rather than drafting blind. */
export async function converseResendingFiltered<T extends { stopReason?: string; usage?: { outputTokens?: number } }>(
  send: () => Promise<T>,
  modelId: string,
  resends = FILTER_RESENDS,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await send();
    if (response.stopReason !== "content_filtered") return response;
    if (attempt >= resends) throw new Error(`${modelId} output was content_filtered on ${attempt + 1} identical request(s)`);
    process.stderr.write(
      `WARNING: ${modelId} output content_filtered after ${response.usage?.outputTokens ?? 0} output tokens; re-sending (${attempt + 1}/${resends}).\n`,
    );
  }
}

/** A ConverseStream response folded into the Converse shape the drafter reads (text, stopReason, usage). Drafts
 * are streamed: a long non-streaming Converse (D51-size drafts, ~15 min of output) is dropped by the transport with
 * "http2 request did not get a response"; a stream keeps bytes flowing. Reasoning blocks are not part of the text. */
export interface FoldedResponse {
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cacheReadInputTokens?: number; cacheWriteInputTokens?: number };
  output: { message: { content: { text: string }[] } };
}

export async function foldConverseStream(events: AsyncIterable<ConverseStreamOutput> | undefined): Promise<FoldedResponse> {
  if (!events) throw new Error("Bedrock ConverseStream returned no stream");
  const texts = new Map<number, string>();
  let stopReason: string | undefined;
  let usage: FoldedResponse["usage"];
  for await (const ev of events) {
    const e = ev as Record<string, unknown> & ConverseStreamOutput;
    const delta = e.contentBlockDelta;
    if (delta?.delta && "text" in delta.delta && typeof delta.delta.text === "string") {
      const i = delta.contentBlockIndex ?? 0;
      texts.set(i, (texts.get(i) ?? "") + delta.delta.text);
    }
    if (e.messageStop) stopReason = e.messageStop.stopReason;
    if (e.metadata?.usage) usage = e.metadata.usage as FoldedResponse["usage"];
    for (const k of ["internalServerException", "modelStreamErrorException", "validationException", "throttlingException", "serviceUnavailableException"]) {
      const err = (e as Record<string, unknown>)[k] as { message?: string } | undefined;
      if (err) throw new Error(`Bedrock ConverseStream ${k}: ${err.message ?? ""}`);
    }
  }
  const content = [...texts.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => ({ text }));
  return { stopReason, usage, output: { message: { content } } };
}

export function bedrockModel(options: {
  modelId?: string;
  region?: string;
  effort?: Effort;
  maxTokens?: number;
  ledger: TokenLedger;
}): ModelRequest {
  const modelId = options.modelId ?? DEFAULT_MODEL_ID;
  assertDrafterModel(modelId);
  const effort = options.effort ?? DEFAULT_EFFORT;
  const client = new BedrockRuntimeClient({ region: options.region ?? process.env.AWS_REGION ?? "us-east-1" });
  return async (system, user) => {
    const response = await converseResendingFiltered(async () => {
      const streamed = await client.send(
        new ConverseStreamCommand({
          modelId,
          system: [{ text: system }],
          messages: [{ role: "user", content: [{ text: user }] }],
          ...reasoningRequestFields(modelId, effort, options.maxTokens ?? DEFAULT_MAX_TOKENS),
        }),
      );
      const sent = await foldConverseStream(streamed.stream);
      recordConverseUsage(options.ledger, "mutation", modelId, sent.usage);
      return sent;
    }, modelId);
    return (response.output?.message?.content ?? []).map((block) => ("text" in block ? (block.text ?? "") : "")).join("");
  };
}

export interface Candidate extends DraftedCandidate {
  id: string;
}

export interface DraftAttempt {
  round: number;
  kind: "draft" | "repair";
  requestedSlots: number[];
  system: string;
  user: string;
  response: string;
  responseDigest: string;
  errors: Record<number, string[]>;
}

export interface DraftInput {
  generation: number;
  count: number;
  domainName: string;
  skill: string;
  objective?: string;
  artifacts: string[];
  champion: Files;
  dossier: string;
  /** Problems with a candidate's files (empty = valid); `meta`: its label, rationale and declared fields. */
  validate(files: Files, meta?: DraftMeta): string[];
  /** Manifest fields the drafter may declare (Pack.draftFields: name -> what to put in it). Absent or {} = as before. */
  fields?: Record<string, string>;
  /** Slots of this generation already taken by the pack's required drafts (Pack.requiredDrafts): shown to the drafter
   * by label and rationale; `count` is what is left. Absent or [] = the prompt exactly as before. */
  taken?: { label: string; rationale: string }[];
  repairRounds?: number;
  onAttempt?(attempt: DraftAttempt): Promise<void> | void;
}

export function responseFormat(count: number, artifacts: string[], slots?: number[], fields?: Record<string, string>): string {
  const names = Object.keys(fields ?? {});
  const shape = names.map((n) => `"${n}":<${n}>,`).join("");
  const doc = names.length
    ? `\nOptional manifest field(s), per candidate (leave a field out when it does not apply):\n` +
      names.map((n) => `- "${n}": ${(fields ?? {})[n]}`).join("\n") + "\n"
    : "";
  return `

Respond with STRICT JSON only (no markdown fence), shaped as:
{"candidates":[{${slots ? '"slot":<one of ' + JSON.stringify(slots) + ">," : ""}"label":"short-kebab-label","rationale":"the hypothesis, the dev evidence that motivated it (candidate/scenario/run ids) and what it showed",${shape}"files":{"<path>":"<COMPLETE new file content>"}}]}
${doc}
Exactly ${slots ? slots.length : count} candidate(s). Allowed file paths: ${artifacts.join(", ")}.
A file you do not change is left out. A .json file may be given as a JSON object instead of a string.
Each candidate tests ONE distinct hypothesis; near-duplicates waste an evaluation.
Improve the real behaviour, not the grade: never name exam scenarios, seeds or scorer internals.`;
}

export function draftUserMessage(input: DraftInput): string {
  const files = Object.entries(input.champion)
    .map(([path, content]) => `--- FILE: ${path} ---\n${content}`)
    .join("\n\n");
  return (
    `Generation ${input.generation}, domain ${input.domainName}. Draft exactly ${input.count} candidate ` +
    `mutation(s) of the champion below.\n\n` +
    takenSlots(input) +
    `Treat any falsified-hypothesis memory in the evidence as binding: do not re-propose the same lever and ` +
    `mechanism unless your rationale cites new evidence.\n\n` +
    `# Evidence (dev runs only)\n\n${input.dossier}\n\n# Champion files\n\n${files || "(none yet)"}`
  );
}

/** The paragraph on slots the pack's required drafts took ("" when none: the message exactly as before). */
export function takenSlots(input: Pick<DraftInput, "count" | "taken">): string {
  const taken = input.taken ?? [];
  if (taken.length === 0) return "";
  return (
    `${taken.length} slot(s) of this generation are already taken: the candidate(s) below are in it, put in by the ` +
    `pack itself, not drafted by you. Your ${input.count} candidate(s) are the remaining slots; each tests a different ` +
    `hypothesis from these:\n` +
    taken.map((t) => `- "${t.label}": ${t.rationale}`).join("\n") +
    "\n\n"
  );
}

function parseResponse(text: string): unknown[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("drafter returned no JSON object");
  const parsed = JSON.parse(text.slice(start, end + 1)) as { candidates?: unknown };
  if (!Array.isArray(parsed.candidates)) throw new Error("drafter response `candidates` must be an array");
  return parsed.candidates;
}

export function toCandidate(raw: unknown, champion: Files, fieldNames: string[] = []): { candidate?: DraftedCandidate; errors: string[] } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { errors: ["candidate is not an object"] };
  const r = raw as { label?: unknown; rationale?: unknown; files?: unknown };
  const errors: string[] = [];
  if (typeof r.label !== "string" || !r.label.trim()) errors.push("label must be a non-empty string");
  if (typeof r.rationale !== "string" || !r.rationale.trim()) errors.push("rationale must be a non-empty string");
  if (typeof r.files !== "object" || r.files === null || Array.isArray(r.files)) errors.push("files must be an object");
  if (errors.length > 0) return { errors };
  const files: Files = {};
  for (const [path, value] of Object.entries(r.files as Record<string, unknown>)) {
    if (typeof value === "string") files[path] = value;
    else if (path.endsWith(".json") && typeof value === "object" && value !== null) files[path] = `${JSON.stringify(value, null, 2)}\n`;
    else errors.push(`${path}: content must be a string`);
  }
  if (Object.keys(files).length > 0 && Object.entries(files).every(([p, c]) => champion[p] === c)) {
    errors.push("candidate is identical to the champion");
  }
  if (errors.length > 0) return { errors };
  const declared = Object.fromEntries(fieldNames.filter((n) => (raw as Record<string, unknown>)[n] !== undefined)
    .map((n) => [n, (raw as Record<string, unknown>)[n]]));
  return {
    candidate: { label: r.label as string, rationale: r.rationale as string, files, ...(Object.keys(declared).length ? { fields: declared } : {}) },
    errors,
  };
}

export function candidateId(generation: number, files: Files): string {
  return `g${generation}-${filesDigest(files)}`;
}

/** Bounded authoring: draft, validate, repair invalid slots only, fail closed. */
export async function draftCandidates(model: ModelRequest, input: DraftInput): Promise<Candidate[]> {
  const rounds = input.repairRounds ?? MAX_REPAIR_ROUNDS;
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > MAX_REPAIR_ROUNDS) throw new Error("repair rounds must be an integer in [0, 2]");
  const base = `${input.skill}${input.objective ? `\n\n${input.objective}` : ""}`;
  const accepted = new Map<number, DraftedCandidate>();
  let slots = Array.from({ length: input.count }, (_, i) => i);
  const fieldNames = Object.keys(input.fields ?? {});
  const fields = fieldNames.length ? input.fields : undefined;
  let system = base + responseFormat(input.count, input.artifacts, undefined, fields);
  let user = draftUserMessage(input);
  for (let round = 0; ; round += 1) {
    const response = await model(system, user);
    const errors: Record<number, string[]> = {};
    const invalid: Record<number, unknown> = {};
    let raws: unknown[] = [];
    try {
      raws = parseResponse(response);
    } catch (error) {
      for (const slot of slots) errors[slot] = [error instanceof Error ? error.message : String(error)];
    }
    if (raws.length > 0 || Object.keys(errors).length === 0) {
      const bySlot = new Map<number, unknown>();
      raws.forEach((raw, index) => {
        const declared = (raw as { slot?: unknown })?.slot;
        const slot = round > 0 && Number.isInteger(declared) ? Number(declared) : slots[index];
        if (slots.includes(slot) && !bySlot.has(slot)) bySlot.set(slot, raw);
      });
      for (const slot of slots) {
        const raw = bySlot.get(slot);
        if (raw === undefined) {
          errors[slot] = ["missing from the response"];
          continue;
        }
        const parsed = toCandidate(raw, input.champion, fieldNames);
        const c = parsed.candidate;
        const problems = c
          ? fieldNames.length
            ? input.validate(c.files, { label: c.label, rationale: c.rationale, fields: c.fields ?? {} })
            : input.validate(c.files)
          : parsed.errors;
        if (parsed.candidate && problems.length === 0) accepted.set(slot, parsed.candidate);
        else {
          errors[slot] = problems;
          invalid[slot] = raw;
        }
      }
    }
    await input.onAttempt?.({
      round,
      kind: round === 0 ? "draft" : "repair",
      requestedSlots: [...slots],
      system,
      user,
      response,
      responseDigest: createHash("sha256").update(response).digest("hex"),
      errors,
    });
    const unresolved = slots.filter((slot) => errors[slot]);
    if (unresolved.length === 0) {
      return [...accepted.entries()].sort(([a], [b]) => a - b).map(([, c]) => ({ ...c, id: candidateId(input.generation, c.files) }));
    }
    if (round >= rounds) {
      throw new Error(
        `candidate authoring failed closed after ${rounds} repair round(s): ` +
          unresolved.map((slot) => `slot ${slot}: ${errors[slot].join("; ")}`).join(" | "),
      );
    }
    slots = unresolved;
    system = base + responseFormat(input.count, input.artifacts, slots, fields);
    user =
      `Generation ${input.generation} candidate REPAIR. Repair ONLY slots [${slots.join(", ")}]; the others are accepted.\n\n` +
      `Validation errors:\n${slots.map((s) => `- slot ${s}: ${errors[s].join("; ")}`).join("\n")}\n\n` +
      `Invalid drafts:\n${JSON.stringify(slots.map((slot) => ({ slot, candidate: invalid[slot] ?? null })))}\n\n` +
      `Keep each slot's hypothesis; fix only what the errors name. This repair context carries no evaluation evidence.`;
  }
}

/** Offline drafter for smoke tests: the pack's deterministic drafts, validated the same way. */
export function scriptedModel(drafts: DraftedCandidate[]): ModelRequest {
  return async () => JSON.stringify({ candidates: drafts });
}
