import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../core/drafter.ts";
import { buildDossier, climb, evaluateArm, expectedRuns, finalPass, loadState, makeContext, propose, resumeDrafted, runGeneration, startLineage } from "../core/loop.ts";
import { readLedger } from "../core/ledger.ts";
import { spendTotal } from "../core/spend.ts";
import { toyPack } from "./toy-pack.ts";

async function setup(categories = false) {
  const pack = await toyPack({ categories });
  const runDir = await mkdtemp(join(tmpdir(), "hegemon-run-"));
  const ctx = makeContext(pack, "knob", runDir, () => undefined);
  const model = async (system: string, user: string) => {
    const state = await loadState(ctx);
    return scriptedModel(pack.scriptedDraft?.(ctx.domain, state?.champion.files ?? {}, 2, 1) ?? [])(system, user);
  };
  return { pack, runDir, ctx, model };
}

describe("the loop", () => {
  it("gen 0 scores the seed on dev + guard, then promotes a real gain and rejects a loss", async () => {
    const { pack, runDir, ctx, model } = await setup(true);
    const state = await startLineage(ctx);
    expect(pack.calls.map((c) => c.tag)).toEqual(["g0-dev", "g0-guard"]);
    expect(state.incumbentGuard).toBeCloseTo(0.5, 1);
    const record = await runGeneration(ctx, state, { count: 2, model });
    const [good, bad] = record.candidates;
    expect(good.passed).toBe(true);
    expect(bad.passed).toBe(false);
    expect(record.winner).toBe(good.id);
    expect(record.guard?.passed).toBe(true);
    const after = await loadState(ctx);
    expect(after?.champion.id).toBe(good.id);
    expect(after?.needsReeval).toBe(true);
    expect(after?.memory.map((m) => m.verdict)).toEqual(["PROMOTED", "not promoted"]);
    // Candidate files carry the whole artifact set, so evaluation never mixes in the seed.
    expect(JSON.parse(await readFile(join(good.id ? after!.champion.dir : "", "config.json"), "utf8"))).toEqual({ x: 6 });
    const kinds = (await readLedger(runDir)).map((e) => e.kind);
    expect(kinds).toContain("lineage-started");
    expect(kinds).toContain("champion-promoted");
    expect((await spendTotal(runDir)).byPhase.evaluate).toBeGreaterThan(0);
  });

  it("a lineage that dies after drafting resumes the same candidates (no re-draft, no new dossier)", async () => {
    const { pack, runDir, ctx, model } = await setup(true);
    const state = await startLineage(ctx);
    let drafts = 0;
    const counting = async (system: string, user: string) => {
      drafts += 1;
      return model(system, user);
    };
    // die right after drafting: the first dev evaluation throws
    const evaluate = pack.evaluate.bind(pack);
    pack.evaluate = async () => {
      throw new Error("round process killed");
    };
    await expect(runGeneration(ctx, state, { count: 2, model: counting })).rejects.toThrow(/killed/);
    const drafted = JSON.parse(await readFile(join(runDir, "gens", "gen-1", "drafted.json"), "utf8")) as { ids: string[] };
    expect(drafted.ids).toHaveLength(2);
    const dossier = await readFile(join(runDir, "gens", "gen-1", "dossier.md"), "utf8");
    const nDrafts = drafts;
    pack.evaluate = evaluate;
    await writeFile(join(runDir, "gens", "gen-1", "dossier.md"), dossier + "\n<!-- marker -->\n");
    const record = await runGeneration(ctx, (await loadState(ctx))!, { count: 2, model: counting });
    expect(drafts).toBe(nDrafts);                                         // no second draft
    expect(record.candidates.map((c) => c.id)).toEqual(drafted.ids);       // the same candidates
    expect(record.winner).toBe(drafted.ids[0]);
    expect(await readFile(join(runDir, "gens", "gen-1", "dossier.md"), "utf8")).toContain("<!-- marker -->"); // untouched
    const kinds = (await readLedger(runDir)).filter((e) => e.kind === "candidate-drafted");
    expect(kinds).toHaveLength(2);                                         // drafted once in the ledger
  });

  it("re-evaluates a promoted champion before it becomes the bar, and stops on plateau", async () => {
    const { pack, ctx, model } = await setup();
    const why = await climb(ctx, { generations: 6, count: 2, model });
    expect(pack.calls.some((c) => c.tag === "g2-champ")).toBe(true);
    expect(why).toMatch(/plateau|ran 6/);
  });

  it("never lets a generation touch held-out, and keeps held-out out of the dossier", async () => {
    const { ctx } = await setup();
    const state = await startLineage(ctx);
    await expect(evaluateArm(ctx, state.champion, "heldout", "peek")).rejects.toThrow(/touched once/);
    const dossier = await (await import("../core/loop.ts")).buildDossier(ctx, state, 1);
    expect(dossier).not.toContain("sealed-zz");
  });

  it("fails the next generation when the exam drifts out of band", async () => {
    const { pack, ctx, model } = await setup();
    const state = await startLineage(ctx);
    await writeFile(join(pack.root, "bench/prop-new.toml"), "name = 'sneaky'\n");
    await expect(runGeneration(ctx, state, { count: 2, model })).rejects.toThrow(/exam drift/);
  });

  it("final needs a pre-registered adoption rule and touches held-out exactly once", async () => {
    const { pack, runDir, ctx, model } = await setup(true);
    await climb(ctx, { generations: 1, count: 2, model });
    await expect(finalPass(ctx)).rejects.toThrow(/ADOPTION-RULE/);
    await writeFile(join(runDir, "ADOPTION-RULE.md"), "adopt if every criterion holds\n");
    const result = await finalPass(ctx);
    expect(result.adopt).toBe(true);
    expect(pack.calls.filter((c) => c.split === "heldout").map((c) => c.tag)).toEqual(["final-champ-heldout", "final-seed-heldout"]);
    await expect(finalPass(ctx)).rejects.toThrow(/already touched/);
    expect((await readLedger(runDir)).map((e) => e.kind)).toContain("lineage-adopted");
  });

  it("final decides dev_gain with the gate's own statistic, and runs the pack gate on dev and held-out", async () => {
    const { pack, runDir, ctx, model } = await setup(true);
    const seen: string[] = [];
    pack.gate = (_cand, _inc, gctx) => {
      seen.push(`${gctx.phase}:${gctx.split}`);
      return gctx.split === "heldout" ? ["held-out secondary metric fell"] : [];
    };
    await climb(ctx, { generations: 1, count: 2, model });
    expect(seen.filter((s) => s === "selection:dev").length).toBeGreaterThan(0);
    await writeFile(join(runDir, "ADOPTION-RULE.md"), "adopt if every criterion holds\n");
    const result = await finalPass(ctx);
    const { compare, selectionGate } = await import("../core/stats.ts");
    const state = await loadState(ctx);
    const champDev = JSON.parse(await readFile(join(runDir, "evals", "final-champ-dev.json"), "utf8"));
    const same = selectionGate(compare(champDev, state!.seed.devRuns, ctx.rule), { ...ctx.rule, dropTol: undefined, scoreTol: undefined });
    expect(result.criteria.dev_gain.pass).toBe(same.passed);
    expect(result.criteria.dev_gain.detail).toMatch(/one-sided 90% lower/);
    expect(result.criteria.pack_dev.pass).toBe(true);
    expect(result.criteria.pack_heldout.pass).toBe(false);
    expect(result.adopt).toBe(false);
    expect(seen).toContain("final:heldout");
  });

  it("Pack.voidGeneration: a void generation promotes nobody, is not 'retained', leaves the streak alone, and the loop goes on", async () => {
    const { pack, runDir, ctx, model } = await setup(true);
    const seen: { generation: number; runDir: string; candidates: string[] }[] = [];
    pack.voidGeneration = (c) => {
      seen.push(c);
      return c.generation === 1 ? "the comparison arm was short (rig fault)" : null;
    };
    const state = await startLineage(ctx);
    const record = await runGeneration(ctx, state, { count: 2, model });
    expect(seen).toEqual([{ generation: 1, runDir, candidates: record.candidates.map((c) => c.id) }]);
    expect(record.void).toBe("the comparison arm was short (rig fault)");
    expect(record.winner).toBeNull();
    expect(record.guard).toBeNull();                                        // no guard arm for a void generation
    expect(pack.calls.some((c) => c.split === "guard" && c.tag.startsWith("g1-"))).toBe(false);
    expect(record.candidates[0].passed).toBe(true);                         // the gate's own outcome stays recorded
    const after = (await loadState(ctx))!;
    expect(after.gen).toBe(1);
    expect(after.streak).toBe(0);
    expect(after.champion.id).toBe(state.champion.id);
    expect(after.memory.map((m) => m.verdict)).toEqual(["void: the comparison arm was short (rig fault)", "void: the comparison arm was short (rig fault)"]);
    const led = await readLedger(runDir);
    expect(led.some((e) => e.kind === "champion-retained" || e.kind === "champion-promoted")).toBe(false);
    expect(led.some((e) => e.kind === "note" && /gen 1 void/.test(e.summary))).toBe(true);
    // the next generation runs as usual (null: no void)
    const r2 = await runGeneration(ctx, after, { count: 2, model });
    expect(r2.void).toBeUndefined();
    expect(r2.gen).toBe(2);
  });

  it("Pack.voidGeneration absent or null: the record and the streak exactly as before", async () => {
    const { pack, ctx, model } = await setup(true);
    pack.gate = () => ["assisted success fell"];
    pack.voidGeneration = () => null;
    const state = await startLineage(ctx);
    const record = await runGeneration(ctx, state, { count: 2, model });
    expect("void" in record).toBe(false);
    expect((await loadState(ctx))!.streak).toBe(1);
  });

  it("a pack gate reason fails selection", async () => {
    const { pack, ctx, model } = await setup(true);
    pack.gate = () => ["assisted success fell"];
    const state = await startLineage(ctx);
    const record = await runGeneration(ctx, state, { count: 2, model });
    expect(record.candidates.every((c) => !c.passed)).toBe(true);
    expect(record.candidates[0].gate?.join()).toMatch(/assisted success fell/);
    expect(record.winner).toBeNull();
  });

  it("refuses to climb an instrument domain; proposals are additive and reviewable", async () => {
    const { pack, runDir } = await setup();
    const ictx = makeContext(pack, "bench", runDir, () => undefined);
    await expect(startLineage(ictx)).rejects.toThrow(/instrument domain/);
    const edit = scriptedModel([{ label: "edit-base", rationale: "r", files: { "base.toml": "x" } }]);
    await expect(propose(ictx, { count: 1, model: edit })).rejects.toThrow(/not a mutable artifact/);
    const add = scriptedModel([{ label: "dim-light", rationale: "r", files: { "prop-dim.toml": "name = 'dim'\n" } }]);
    const [p] = await propose(ictx, { count: 1, model: add });
    expect(p.id).toMatch(/^prop-bench-/);
    const leak = scriptedModel([{ label: "leak", rationale: "r", files: { "prop-x.toml": "copy of sealed-zz\n" } }]);
    await expect(propose(ictx, { count: 1, model: leak })).rejects.toThrow(/sealed-zz/);
  });
});

describe("uneven reps: exam.expected and rule.weighting", () => {
  /** dev-a runs once (a saturated regression scenario), dev-b runs `reps` times. */
  async function uneven(opts: { expected?: boolean; weighting?: "cell" | "scenario" } = {}) {
    const lines: string[] = [];
    const pack = await toyPack();
    const runDir = await mkdtemp(join(tmpdir(), "hegemon-run-"));
    const evaluate = pack.evaluate.bind(pack);
    pack.evaluate = async (req) => {
      const runs = await evaluate(req);
      // dev-a is saturated (always 1.0) and run once
      return req.split === "dev" ? runs.filter((r) => r.scenarioId !== "dev-a" || r.rep === 1).map((r) => (r.scenarioId === "dev-a" ? { ...r, score: 1 } : r)) : runs;
    };
    if (opts.expected) pack.exam.expected = { dev: 1 + pack.exam.reps };
    if (opts.weighting) pack.promotion = { ...pack.promotion, weighting: opts.weighting };
    const ctx = makeContext(pack, "knob", runDir, (l) => lines.push(l));
    return { pack, ctx, lines };
  }

  it("absent expected: the completeness count is split length x reps (as before)", async () => {
    const { pack, ctx } = await uneven();
    expect(expectedRuns(pack.exam, "dev")).toBe(2 * 3);
    expect(expectedRuns(pack.exam, "guard")).toBe(1 * 3);
    // 4 valid of 6 expected (< 90 %): gen 0 is incomplete, exactly the legacy behaviour
    await expect(startLineage(ctx)).rejects.toThrow(/gen 0 incomplete/);
  });

  it("expected: the pack's exact count decides completeness, per split", async () => {
    const { pack, ctx } = await uneven({ expected: true });
    expect(expectedRuns(pack.exam, "dev")).toBe(4);
    expect(expectedRuns(pack.exam, "guard")).toBe(3);
    const state = await startLineage(ctx);
    expect(state.championRuns.length).toBe(4);
  });

  it("weighting scenario: the logged and final objectives are the scenario-equal mean; cell is the run mean", async () => {
    const { scoreMean } = await import("../core/stats.ts");
    for (const weighting of ["scenario", "cell"] as const) {
      const { ctx, lines } = await uneven({ expected: true, weighting });
      const state = await startLineage(ctx);
      const runs = state.championRuns;
      const want = weighting === "scenario" ? scoreMean(runs) : runs.reduce((s, r) => s + r.score, 0) / runs.length;
      expect(lines.join("\n")).toContain(`dev objective ${want.toFixed(3)}`);
      expect(Math.abs(scoreMean(runs) - runs.reduce((s, r) => s + r.score, 0) / runs.length)).toBeGreaterThan(0.05);
    }
  });
});

describe("objective parts (rule.parts): known + first-time", () => {
  async function twoPart() {
    const lines: string[] = [];
    const pack = await toyPack();
    pack.exam = { dev: ["dev-a", "dev-b", "T301/nominal/reg", "T302/nominal/reg"], guard: ["guard-a"], heldout: ["sealed-zz", "ftok-77"], reps: 3 };
    const ft = (s: string) => s.startsWith("T3") || s.startsWith("ftok-");
    const evaluate = pack.evaluate.bind(pack);
    pack.evaluate = async (req) => (await evaluate(req)).map((r) => ({ ...r, part: ft(r.scenarioId) ? "first_time" : "known" }));
    pack.promotion = {
      ...pack.promotion,
      paired: true,
      weighting: "scenario",
      parts: { known: { weight: 0.5, tol: 0.05, heldoutTol: 0.06, bar: true }, first_time: { weight: 0.5, tol: 0.08, heldoutTol: 0.1, opaque: true } },
    };
    const runDir = await mkdtemp(join(tmpdir(), "hegemon-run-"));
    const ctx = makeContext(pack, "knob", runDir, (l) => lines.push(l));
    const model = async (system: string, user: string) => {
      const state = await loadState(ctx);
      return scriptedModel(pack.scriptedDraft?.(ctx.domain, state?.champion.files ?? {}, 2, 1) ?? [])(system, user);
    };
    return { pack, ctx, runDir, lines, model };
  }

  it("logs both parts, keeps first-time scenarios out of the dossier, and gates on both parts in selection and final", async () => {
    const { ctx, runDir, lines, model } = await twoPart();
    const state = await startLineage(ctx);
    expect(lines.join("\n")).toMatch(/gen 0 seed: dev objective [0-9.]+ \(known [0-9.]+, first_time [0-9.]+\)/);
    const dossier = await buildDossier(ctx, state, 1);
    expect(dossier).not.toContain("T301");
    expect(dossier).toMatch(/first_time [0-9.]+ \(aggregate only\)/);
    expect(dossier).toContain("dev-a");
    const record = await runGeneration(ctx, state, { count: 2, model });
    const promoted = record.candidates.find((c) => c.passed);
    expect(promoted?.compare?.parts?.first_time).toBeDefined();
    expect(lines.join("\n")).toMatch(/known [0-9.]+ vs [0-9.]+ \(delta [-0-9.]+, lower [-0-9.]+\); first_time/);
    await writeFile(join(runDir, "ADOPTION-RULE.md"), "adopt if every criterion holds\n");
    const result = await finalPass(ctx);
    expect(Object.keys(result.criteria)).toEqual(expect.arrayContaining(["dev_gain", "dev_parts", "heldout_score", "heldout_parts"]));
    expect(result.criteria.heldout_score.detail).toMatch(/objective .*\(known .*first_time/);
    expect(result.comparisons?.heldout.parts?.first_time).toBeDefined();
    expect(result.arms["champ-heldout"].parts?.first_time).toBeTypeOf("number");
    expect(result.adopt).toBe(true);
  });

  it("an opaque scenario id that reaches the dossier fails closed", async () => {
    const { pack, ctx } = await twoPart();
    const state = await startLineage(ctx);
    pack.dossier = async () => "per-scenario note: T302/nominal/reg went 0/3";
    await expect(buildDossier(ctx, state, 1)).rejects.toThrow(/opaque-part scenario "T302\/nominal\/reg"/);
  });

  it("parts enter the exam digest only when set", async () => {
    const { examDigest } = await import("../core/fairness.ts");
    const { pack } = await twoPart();
    const withParts = await examDigest(pack);
    const parts = pack.promotion?.parts;
    delete pack.promotion?.parts;
    const without = await examDigest(pack);
    expect(without).not.toBe(withParts);
    pack.promotion = { ...pack.promotion, parts };
    expect(await examDigest(pack)).toBe(withParts);
  });
});

describe("required drafts (Pack.requiredDrafts): slots the pack itself fills", () => {
  const nine = { label: "pinned-nine", rationale: "a pre-registered candidate the operator requires", files: { "config.json": `${JSON.stringify({ x: 9 })}\n` } };

  async function recordingSetup(hook?: (c: { generation: number; champion: Record<string, string> }) => typeof nine[]) {
    const { pack, runDir, ctx } = await setup(true);
    const prompts: { system: string; user: string }[] = [];
    const linted: string[] = [];
    pack.lint = (files) => {
      linted.push(files["config.json"] ?? "");
      return files["config.json"]?.includes('"x":0}') ? ["x of 0 is refused"] : [];
    };
    if (hook) pack.requiredDrafts = (c) => hook(c);
    const model = async (system: string, user: string) => {
      prompts.push({ system, user });
      const count = Number(/Exactly (\d+) candidate/.exec(system)?.[1] ?? 0);
      const state = await loadState(ctx);
      return scriptedModel(pack.scriptedDraft?.(ctx.domain, state?.champion.files ?? {}, count, 1) ?? [])(system, user);
    };
    return { pack, runDir, ctx, model, prompts, linted };
  }

  it("absent or []: the drafter's prompt and the generation are exactly as before", async () => {
    const a = await recordingSetup();
    const b = await recordingSetup(() => []);
    const ra = await runGeneration(a.ctx, await startLineage(a.ctx), { count: 2, model: a.model });
    const rb = await runGeneration(b.ctx, await startLineage(b.ctx), { count: 2, model: b.model });
    expect(a.prompts).toEqual(b.prompts);
    expect(a.prompts[0].user).not.toMatch(/already taken/);
    expect(ra.candidates.map((c) => c.id)).toEqual(rb.candidates.map((c) => c.id));
    expect(existsSync(join(b.runDir, "gens", "gen-1", "required.json"))).toBe(false);
  });

  it("puts the required candidate first, lints it first, asks the drafter for the rest and names the taken slot", async () => {
    const seen: number[] = [];
    const { runDir, ctx, model, prompts, linted } = await recordingSetup((c) => {
      seen.push(c.generation);
      return [{ ...nine, files: { ...c.champion, ...nine.files } }];   // the whole set: only the changed file is kept
    });
    const record = await runGeneration(ctx, await startLineage(ctx), { count: 2, model });
    expect(seen).toEqual([1]);
    expect(record.candidates).toHaveLength(2);
    expect(record.candidates[0].label).toBe("pinned-nine");
    expect(linted[0]).toBe(nine.files["config.json"]);                 // linted like a draft, before any draft
    expect(prompts).toHaveLength(1);
    expect(prompts[0].system).toMatch(/Exactly 1 candidate\(s\)/);
    expect(prompts[0].user).toMatch(/Draft exactly 1 candidate/);
    expect(prompts[0].user).toContain(`- "pinned-nine": ${nine.rationale}`);
    const meta = JSON.parse(await readFile(join(runDir, "gens", "gen-1", "cands", record.candidates[0].id, "candidate.json"), "utf8"));
    expect(meta).toMatchObject({ label: "pinned-nine", changed: ["config.json"], required: true });
    const other = JSON.parse(await readFile(join(runDir, "gens", "gen-1", "cands", record.candidates[1].id, "candidate.json"), "utf8"));
    expect(other.required).toBeUndefined();
    const req = JSON.parse(await readFile(join(runDir, "gens", "gen-1", "required.json"), "utf8"));
    expect(req.candidates).toEqual([{ label: "pinned-nine", id: record.candidates[0].id, changed: ["config.json"], kept: true, problems: [] }]);
    const ledger = (await readLedger(runDir)).filter((e) => e.kind === "candidate-drafted").map((e) => e.summary);
    expect(ledger[0]).toMatch(/required by the pack/);
    // it resumes like any drafted candidate
    const resumed = await resumeDrafted(ctx, join(runDir, "gens", "gen-1"));
    expect(resumed?.map((c) => c.id)).toEqual(record.candidates.map((c) => c.id));
  });

  it("a required draft the lint refuses is dropped and recorded; the drafter drafts every slot", async () => {
    const { runDir, ctx, model, prompts } = await recordingSetup(() => [{ ...nine, files: { "config.json": `${JSON.stringify({ x: 0 })}\n` } }]);
    const record = await runGeneration(ctx, await startLineage(ctx), { count: 2, model });
    expect(record.candidates.map((c) => c.label)).toEqual(["toward-seven", "away"]);
    expect(prompts[0].user).not.toMatch(/already taken/);
    const req = JSON.parse(await readFile(join(runDir, "gens", "gen-1", "required.json"), "utf8"));
    expect(req.candidates[0]).toMatchObject({ kept: false, problems: ["x of 0 is refused"] });
  });

  it("no slot left: the drafter is not called; extra required drafts beyond the count are dropped", async () => {
    const ten = { ...nine, label: "pinned-ten", files: { "config.json": `${JSON.stringify({ x: 10 })}\n` } };
    const { runDir, ctx, model, prompts } = await recordingSetup(() => [nine, ten, nine]);
    const record = await runGeneration(ctx, await startLineage(ctx), { count: 1, model });
    expect(prompts).toHaveLength(0);
    expect(record.candidates.map((c) => c.label)).toEqual(["pinned-nine"]);
    const req = JSON.parse(await readFile(join(runDir, "gens", "gen-1", "required.json"), "utf8"));
    expect(req.candidates.map((c: { kept: boolean }) => c.kept)).toEqual([true, false, false]);
  });
});

describe("manifest fields (Pack.draftFields)", () => {
  it("are asked for, kept in candidate.json and passed to lint; absent = as before", async () => {
    const { pack, runDir, ctx } = await setup(true);
    const metas: unknown[] = [];
    pack.draftFields = () => ({ combines: "the earlier candidate ids this candidate stacks" });
    pack.lint = (_files, _champion, _domain, meta) => {
      metas.push(meta);
      return [];
    };
    const prompts: string[] = [];
    const model = async (system: string, user: string) => {
      prompts.push(system);
      const count = Number(/Exactly (\d+) candidate/.exec(system)?.[1] ?? 0);
      const state = await loadState(ctx);
      const drafts = (pack.scriptedDraft?.(ctx.domain, state?.champion.files ?? {}, count, 1) ?? [])
        .map((d, i) => (i === 0 ? { ...d, combines: ["g0-x", "g0-y"], id: "not-kept" } : d));
      return scriptedModel(drafts)(system, user);
    };
    const record = await runGeneration(ctx, await startLineage(ctx), { count: 2, model });
    expect(prompts[0]).toContain('"combines":<combines>,');
    const meta0 = JSON.parse(await readFile(join(runDir, "gens", "gen-1", "cands", record.candidates[0].id, "candidate.json"), "utf8"));
    expect(meta0.combines).toEqual(["g0-x", "g0-y"]);
    expect(meta0.id).toBe(record.candidates[0].id);
    const meta1 = JSON.parse(await readFile(join(runDir, "gens", "gen-1", "cands", record.candidates[1].id, "candidate.json"), "utf8"));
    expect(meta1.combines).toBeUndefined();
    expect(metas).toHaveLength(2);
    expect((metas[0] as { fields: unknown }).fields).toEqual({ combines: ["g0-x", "g0-y"] });
  });

  it("a reserved name is refused", async () => {
    const { pack, ctx } = await setup(true);
    pack.draftFields = () => ({ label: "x" });
    await expect(runGeneration(ctx, await startLineage(ctx), { count: 1, model: scriptedModel([]) })).rejects.toThrow(/reserved/);
  });
});
