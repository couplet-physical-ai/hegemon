import { describe, expect, it, vi } from "vitest";
import {
  assertDrafterModel,
  converseResendingFiltered,
  draftCandidates,
  draftUserMessage,
  foldConverseStream,
  FILTER_RESENDS,
  reasoningRequestFields,
  responseFormat,
  scriptedModel,
  type DraftAttempt,
  type DraftInput,
} from "../core/drafter.ts";

const input = (over: Partial<DraftInput> = {}): DraftInput => ({
  generation: 3,
  count: 2,
  domainName: "entropy",
  skill: "# skill",
  artifacts: ["config/randomization.json"],
  champion: { "config/randomization.json": '{"lighting":[0.8,1.2]}\n' },
  dossier: "dev evidence",
  validate: (files) => (Object.keys(files).some((p) => p !== "config/randomization.json") ? ["not allowlisted"] : []),
  ...over,
});

describe("Bedrock request shape", () => {
  it("sends Opus 5.5 effort alone (no thinking, no temperature)", () => {
    expect(reasoningRequestFields("global.anthropic.claude-opus-5-5", "high", 128_000)).toEqual({
      inferenceConfig: { maxTokens: 128_000 },
      additionalModelRequestFields: { output_config: { effort: "high" } },
    });
  });

  it("never drafts with Fable", () => {
    expect(() => assertDrafterModel("us.anthropic.claude-fable-5-2")).toThrow(/never Fable/);
    expect(() => assertDrafterModel("global.anthropic.claude-opus-5-5")).not.toThrow();
  });
});

describe("streamed drafts", () => {
  async function* events(evs: unknown[]) {
    for (const e of evs) yield e as never;
  }

  it("folds a ConverseStream into text, stopReason and usage (reasoning deltas are not text)", async () => {
    const out = await foldConverseStream(events([
      { messageStart: { role: "assistant" } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: "thinking..." } } } },
      { contentBlockDelta: { contentBlockIndex: 1, delta: { text: '{"candidates":' } } },
      { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "[]}" } } },
      { messageStop: { stopReason: "end_turn" } },
      { metadata: { usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } } },
    ]));
    expect(out.stopReason).toBe("end_turn");
    expect(out.usage).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    expect(out.output.message.content.map((c) => c.text).join("")).toBe('{"candidates":[]}');
  });

  it("keeps the content-filter stop reason for the re-send loop, and throws on a stream error", async () => {
    const f = await foldConverseStream(events([{ messageStop: { stopReason: "content_filtered" } }, { metadata: { usage: { outputTokens: 3 } } }]));
    expect(f.stopReason).toBe("content_filtered");
    await expect(foldConverseStream(events([{ modelStreamErrorException: { message: "boom" } }]))).rejects.toThrow(/modelStreamErrorException: boom/);
    await expect(foldConverseStream(undefined)).rejects.toThrow(/no stream/);
  });
});

describe("content-filtered drafts", () => {
  const filtered = { stopReason: "content_filtered", usage: { outputTokens: 3906 } };
  const answered = { stopReason: "end_turn", usage: { outputTokens: 17_267 } };

  it("re-sends until the output is not filtered, then fails closed", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const send = vi.fn().mockResolvedValueOnce(filtered).mockResolvedValueOnce(answered);
    await expect(converseResendingFiltered(send, "m")).resolves.toBe(answered);
    const always = vi.fn().mockResolvedValue(filtered);
    await expect(converseResendingFiltered(always, "m")).rejects.toThrow(/content_filtered on 6 identical/);
    expect(always).toHaveBeenCalledTimes(FILTER_RESENDS + 1);
    stderr.mockRestore();
  });
});

describe("bounded candidate authoring", () => {
  it("accepts valid drafts, stringifies JSON objects and ids candidates by content", async () => {
    const model = scriptedModel([
      { label: "wider-light", rationale: "r1", files: { "config/randomization.json": { lighting: [0.5, 1.5] } as unknown as string } },
      { label: "blur", rationale: "r2", files: { "config/randomization.json": '{"motion_blur":0.2}\n' } },
    ]);
    const out = await draftCandidates(model, input());
    expect(out.map((c) => c.label)).toEqual(["wider-light", "blur"]);
    expect(out[0].files["config/randomization.json"]).toBe('{\n  "lighting": [\n    0.5,\n    1.5\n  ]\n}\n');
    expect(out[0].id).toMatch(/^g3-[0-9a-f]{16}$/);
  });

  it("repairs only the invalid slot, without the dossier, then fails closed", async () => {
    const attempts: DraftAttempt[] = [];
    const responses = [
      { candidates: [{ label: "ok", rationale: "r", files: { "config/randomization.json": "{}\n" } }, { label: "bad", rationale: "r", files: { "judge.py": "x" } }] },
      { candidates: [{ slot: 1, label: "fixed", rationale: "r", files: { "config/randomization.json": '{"a":1}\n' } }] },
    ];
    const model = vi.fn(async () => JSON.stringify(responses.shift()));
    const out = await draftCandidates(model, input({ onAttempt: (a) => void attempts.push(a) }));
    expect(out.map((c) => c.label)).toEqual(["ok", "fixed"]);
    expect(attempts.map((a) => [a.kind, a.requestedSlots])).toEqual([["draft", [0, 1]], ["repair", [1]]]);
    expect(attempts[1].user).not.toContain("dev evidence");
    const stubborn = scriptedModel([{ label: "bad", rationale: "r", files: { "judge.py": "x" } }]);
    await expect(draftCandidates(stubborn, input({ count: 1 }))).rejects.toThrow(/failed closed after 2 repair/);
  });

  it("rejects a candidate identical to the champion", async () => {
    const same = scriptedModel([{ label: "same", rationale: "r", files: { "config/randomization.json": '{"lighting":[0.8,1.2]}\n' } }]);
    await expect(draftCandidates(same, input({ count: 1, repairRounds: 0 }))).rejects.toThrow(/identical to the champion/);
  });
});

describe("taken slots (Pack.requiredDrafts)", () => {
  it("without taken slots the user message is exactly the legacy one", () => {
    const legacy =
      "Generation 3, domain entropy. Draft exactly 2 candidate mutation(s) of the champion below.\n\n" +
      "Treat any falsified-hypothesis memory in the evidence as binding: do not re-propose the same lever and " +
      "mechanism unless your rationale cites new evidence.\n\n" +
      "# Evidence (dev runs only)\n\ndev evidence\n\n# Champion files\n\n--- FILE: config/randomization.json ---\n" +
      '{"lighting":[0.8,1.2]}\n';
    expect(draftUserMessage(input())).toBe(legacy);
    expect(draftUserMessage(input({ taken: [] }))).toBe(legacy);
  });

  it("names each taken slot by label and rationale, and the remaining count", () => {
    const msg = draftUserMessage(input({ count: 1, taken: [{ label: "pinned", rationale: "required by a decision" }] }));
    expect(msg).toContain("Draft exactly 1 candidate");
    expect(msg).toContain('1 slot(s) of this generation are already taken');
    expect(msg).toContain('- "pinned": required by a decision');
    expect(msg.indexOf("already taken")).toBeLessThan(msg.indexOf("# Evidence"));
  });
});

describe("manifest fields (Pack.draftFields)", () => {
  const draft = (extra: Record<string, unknown>) => ({
    label: "wider-lighting", rationale: "dev shows glare misses",
    files: { "config/randomization.json": '{"lighting":[0.5,1.5]}\n' }, ...extra,
  });

  it("absent or {}: the response format is exactly as before", () => {
    const before = responseFormat(2, ["a.json"], [1]);
    expect(responseFormat(2, ["a.json"], [1], {})).toBe(before);
    expect(responseFormat(2, ["a.json"], [1], undefined)).toBe(before);
    expect(before).not.toMatch(/manifest field/);
  });

  it("asks for the declared fields, keeps them and hands them to validate; undeclared keys are dropped", async () => {
    const seen: unknown[] = [];
    const prompts: string[] = [];
    const model = async (system: string) => {
      prompts.push(system);
      return JSON.stringify({ candidates: [draft({ combines: ["g1-a", "g1-b"], other: 1 }), draft({ label: "no-fields", files: { "config/randomization.json": '{"lighting":[0.7,1.1]}\n' } })] });
    };
    const out = await draftCandidates(model, input({
      fields: { combines: "the earlier candidate ids this candidate stacks" },
      validate: (_files, meta) => {
        seen.push(meta);
        return [];
      },
    }));
    expect(prompts[0]).toContain('"combines":<combines>,"files"');
    expect(prompts[0]).toContain('- "combines": the earlier candidate ids this candidate stacks');
    expect(out[0].fields).toEqual({ combines: ["g1-a", "g1-b"] });
    expect(out[1].fields).toBeUndefined();
    expect(seen).toEqual([
      { label: "wider-lighting", rationale: "dev shows glare misses", fields: { combines: ["g1-a", "g1-b"] } },
      { label: "no-fields", rationale: "dev shows glare misses", fields: {} },
    ]);
  });

  it("without fields validate is called with the files only, as before", async () => {
    const calls: number[] = [];
    await draftCandidates(scriptedModel([draft({ combines: ["x"] }), draft({ label: "b", files: { "config/randomization.json": "{}\n" } })]), input({
      validate: (...args: unknown[]) => {
        calls.push(args.length);
        return [];
      },
    }));
    expect(calls).toEqual([1, 1]);
  });
});
