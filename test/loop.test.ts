import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../core/drafter.ts";
import { climb, evaluateArm, finalPass, loadState, makeContext, propose, runGeneration, startLineage } from "../core/loop.ts";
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
