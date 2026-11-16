import { existsSync, lstatSync } from "node:fs";
import { cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../../../core/drafter.ts";
import { assertDomainFiles, loadDomainFiles } from "../../../core/fairness.ts";
import { climb, evaluateArm, finalPass, loadState, makeContext } from "../../../core/loop.ts";
import type { CandidateRef, EvaluateRequest, Files, RunScore } from "../../../core/pack.ts";
import { dodoPack } from "../pack.ts";
import { BRAIN, candidateTree, loadJermaExam, mapRows, jermaProblems, jermaScriptedDraft, raceCli, suiteCriteria } from "../jerma.ts";

const PACK = join(import.meta.dirname, "..");
const FAKE = join(PACK, "fake");
const exam = loadJermaExam(join(PACK, "exam-jerma.json"));
const pass = async () => null;

async function labCopy(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jerma-lab-"));
  await cp(FAKE, dir, { recursive: true });
  return dir;
}

async function seedFiles(lab = FAKE): Promise<Files> {
  return loadDomainFiles(dodoPack({ labDir: lab }).domains.find((d) => d.name === "jerma")!);
}

const cell = (id: string, valid = true, success = true) => {
  const [suite, condition, seed] = id.replace("@holdout", "").split("/");
  return { id: id.replace("@holdout", ""), seed: Number(seed), condition, suite, valid, success, failure_mode: success ? null : "pushed_not_lifted" };
};

describe("jerma domain", () => {
  it("exam: Felipe's pools, 21 conditions, one run per cell, held-out marked and disjoint", () => {
    expect([exam.dev.length, exam.guard.length, exam.heldout.length, exam.reps]).toEqual([84, 42, 105, 1]);
    expect(exam.dev).toContain("chaos_v2/v2:stall_long/940003");
    expect(exam.guard).toContain("nominal/nominal/940005");
    expect(exam.heldout.every((id) => id.endsWith("@holdout") && /\/93000[0-4]@holdout$/.test(id))).toBe(true);
    const all = [...exam.dev, ...exam.guard, ...exam.heldout];
    expect(new Set(all).size).toBe(all.length);
    expect(all.some((id) => /\/9[0-2]\d{4}/.test(id))).toBe(false);
  });

  it("the pack exposes jerma with its own exam; the dodo domains keep exam.json", () => {
    const pack = dodoPack();
    expect(makeContext(pack, "jerma", "/tmp/x", () => undefined).pack.exam.dev).toEqual(exam.dev);
    expect(makeContext(pack, "entropy", "/tmp/x", () => undefined).pack.exam.dev).toEqual(pack.exam.dev);
    const d = pack.domains.find((x) => x.name === "jerma")!;
    expect(d.root).toBe(join(FAKE, BRAIN));
    expect(d.overrides?.frozen).toContain(join(FAKE, BRAIN, "race.py"));
    expect(d.overrides?.frozen).not.toContain(join(FAKE, BRAIN, "policy.py"));
  });

  it("static screen: the seed is clean; ground truth, chaos, harness internals, network, spawn and new exam seeds are refused", async () => {
    const seed = await seedFiles();
    expect(jermaProblems(seed, seed)).toEqual([]);
    const add = (line: string) => ({ "policy.py": `${seed["policy.py"]}\n${line}\n` });
    for (const line of ["z = tr.bench.world.ball", "x = ctx.gt", "os.environ['LAB_DEBUG_GT']", "if self.spec['chaos']: pass", "p = spec.get('params')",
      "from learning.eval import referee", "import learning.chaos.v2 as C", "import requests", "import anthropic", "import subprocess",
      "open(Path(out) / 'trace.json')", "eval('1')", "S = 900003", "S = 930002"]) {
      expect(jermaProblems(add(line), seed), line).not.toEqual([]);
    }
    expect(jermaProblems(add("t0 = ctx.t0; s = spec.get('seed'); o = self.spec.get('out')"), seed)).toEqual([]);
    expect(jermaProblems({ "notes.md": "x" }, seed)).not.toEqual([]);
    const d = dodoPack().domains.find((x) => x.name === "jerma")!;
    expect(() => assertDomainFiles(d, { "race.py": "x = 1\n" }, seed)).toThrow(/allowlist/);
    expect(() => assertDomainFiles(d, { "../../eval/batch.py": "x = 1\n" }, seed)).toThrow(/escapes|allowlist/);
    expect(() => assertDomainFiles(d, { "policy.py": "x = 1\n" }, seed)).not.toThrow();
  });

  it("scripted drafts edit the retry budget and pass the screen", async () => {
    const seed = await seedFiles();
    const drafts = jermaScriptedDraft(seed, 2);
    expect(drafts.map((x) => x.label)).toEqual(["look-again-more", "fewer-picks"]);
    expect(drafts[0].files["policy.py"]).toMatch(/^MAX_PICKS, MAX_LOOKS = 3, 5/m);
    for (const x of drafts) expect(jermaProblems(x.files, seed)).toEqual([]);
  });

  it("maps race rows strictly: every requested cell once, nothing foreign, no bake-off seed; usd once", () => {
    const req = { split: "dev" as const, scenarios: exam.dev };
    const out = { cells: exam.dev.map((id, k) => cell(id, k !== 3, k % 2 === 0)), _meta: { tag: "jm-dev-x", cost_usd: 3.5 } };
    const runs = mapRows(out, req);
    expect(runs).toHaveLength(84);
    expect(runs[0]).toMatchObject({ scenarioId: exam.dev[0], score: 1, valid: true, runId: `jm-dev-x/${exam.dev[0]}` });
    expect(runs[0].metrics?.usd).toBe(3.5);
    expect(runs[1].metrics?.usd).toBe(0);
    expect(runs[3].valid).toBe(false);
    expect(() => mapRows({ ...out, cells: out.cells.slice(1) }, req)).toThrow(/distinct cells/);
    expect(() => mapRows({ ...out, cells: [...out.cells.slice(1), cell("nominal/nominal/940004")] }, req)).toThrow(/not in the requested/);
    const held = { split: "heldout" as const, scenarios: exam.heldout };
    expect(mapRows({ cells: exam.heldout.map((id) => cell(id)) }, held)).toHaveLength(105);
    expect(() => mapRows({ cells: [cell("nominal/nominal/900001")] }, { split: "heldout", scenarios: ["nominal/nominal/900001@holdout"] })).toThrow(/bake-off/);
  });

  it("candidate trees: a symlink farm over the lab with a real brain copy carrying the candidate's files; the lab is untouched", async () => {
    const lab = await labCopy();
    const run = await mkdtemp(join(tmpdir(), "jerma-run-"));
    const before = await readFile(join(lab, BRAIN, "policy.py"), "utf8");
    const tree = await candidateTree(lab, run, { "policy.py": "MAX_PICKS, MAX_LOOKS = 2, 2\n" });
    expect(lstatSync(join(tree, "learning/arch/cli.py")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(tree, BRAIN)).isSymbolicLink()).toBe(false);
    expect(await readFile(join(tree, BRAIN, "policy.py"), "utf8")).toBe("MAX_PICKS, MAX_LOOKS = 2, 2\n");
    expect(existsSync(join(tree, BRAIN, "race.py"))).toBe(true);
    expect(await readFile(join(lab, BRAIN, "policy.py"), "utf8")).toBe(before);
    expect(await candidateTree(lab, run, { "policy.py": "MAX_PICKS, MAX_LOOKS = 2, 2\n" })).toBe(tree);
  });

  it("evaluate: bench per split (tag by content, --final on held-out); the seed's held-out row is the pre-registered run", async () => {
    const calls: string[][] = [];
    const race = async (args: string[]) => {
      calls.push(args);
      const split = args[args.indexOf("--split") + 1];
      const ids = split === "val" ? exam.heldout : split === "guard" ? exam.guard : exam.dev;
      return { cells: ids.map((id) => cell(id)), _meta: { cost_usd: 1 } };
    };
    const runDir = await mkdtemp(join(tmpdir(), "jerma-run-"));
    const files = await seedFiles();
    const seed: CandidateRef = { id: "g0-seed", label: "seed", dir: runDir, files };
    const champ: CandidateRef = { ...seed, id: "g1-x", label: "x", files: { ...files, "policy.py": "MAX_PICKS, MAX_LOOKS = 3, 5\n" } };
    const ev = (pack: ReturnType<typeof dodoPack>, candidate: CandidateRef, split: EvaluateRequest["split"]) => {
      const ctx = makeContext(pack, "jerma", runDir, () => undefined);
      return ctx.pack.evaluate({ domain: ctx.domain, candidate, split, scenarios: ctx.pack.exam[split], reps: 1, tag: `t-${split}`, runDir });
    };
    const pack = dodoPack({ race, tester: pass, seedValRuns: ["/runs/vs-val-esv", "/runs/vs-val-esv-2"] });
    expect(await ev(pack, champ, "dev")).toHaveLength(84);
    expect(calls[0].slice(0, 3)).toEqual(["bench", "--tree", join(runDir, "jerma/trees", calls[0][2].split("/").pop()!)]);
    expect(calls[0]).toContain("dev");
    expect(calls[0][calls[0].indexOf("--tag") + 1]).toMatch(/^jm-dev-[0-9a-f]{12}$/);
    await ev(pack, champ, "heldout");
    expect(calls[1]).toContain("--final");
    expect(calls[1][calls[1].indexOf("--split") + 1]).toBe("val");
    await ev(pack, seed, "heldout");
    expect(calls[2]).toEqual(["rows", "--run", "/runs/vs-val-esv", "--run", "/runs/vs-val-esv-2", "--split", "val", "--final", "--out", join(runDir, "jerma/rows/seed-val-prereg.json")]);
    await expect(ev(dodoPack({ race, tester: pass }), seed, "heldout")).rejects.toThrow(/JERMA_SEED_VAL_RUNS/);
  });

  it("screen drops a candidate whose offline tests fail (and one the lint refuses)", async () => {
    const lab = await labCopy();
    const tester = async (tree: string) => ((await readFile(join(tree, BRAIN, "policy.py"), "utf8")).includes("broken") ? "1 failed" : null);
    const pack = dodoPack({ labDir: lab, tester });
    const ctx = makeContext(pack, "jerma", "/tmp/x", () => undefined);
    const files = await seedFiles(lab);
    const c = (id: string, policy: string): CandidateRef => ({ id, label: id, dir: "/tmp/x", files: { ...files, "policy.py": policy } });
    const keep = await ctx.pack.screen!([c("ok", files["policy.py"]), c("bad", "broken\n"), c("gt", "x = ctx.gt\n")], c("champ", files["policy.py"]), 1);
    expect(keep).toEqual(["ok"]);
  });

  it("final criteria: no suite may drop more than 2 cells (paired)", () => {
    const runs = (fail: (id: string) => boolean): RunScore[] =>
      exam.heldout.map((id) => ({ scenarioId: id, rep: 1, runId: id, score: fail(id) ? 0 : 1, valid: true }));
    const seed = runs(() => false);
    const v1 = exam.heldout.filter((id) => id.startsWith("chaos_v1/"));
    expect(suiteCriteria(runs((id) => v1.slice(0, 2).includes(id)), seed).heldout_suites.pass).toBe(true);
    const r = suiteCriteria(runs((id) => v1.slice(0, 3).includes(id)), seed).heldout_suites;
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("chaos_v1 52 vs 55 of 55");
  });

  it("one fake-backed round: gen 0, 2 scripted candidates, promotion, guard, final on held-out once with the pre-registered seed row", async () => {
    const lab = await labCopy();
    const runDir = await mkdtemp(join(tmpdir(), "jerma-round-"));
    const race = raceCli("python3", lab);
    // the "pre-registered" seed validation run (the fake CLI's own run dir)
    const seedTree = await candidateTree(lab, await mkdtemp(join(tmpdir(), "jerma-pre-")), {});
    await race(["bench", "--tree", seedTree, "--split", "val", "--tag", "prereg", "--final", "--out", join(runDir, "prereg.json")]);
    const pack = dodoPack({ labDir: lab, python: "python3", tester: pass, seedValRuns: [join(runDir, "prereg.json.run")] });
    const ctx = makeContext(pack, "jerma", runDir, () => undefined);
    const model = async (system: string, user: string) => {
      const state = await loadState(ctx);
      return scriptedModel(ctx.pack.scriptedDraft!(ctx.domain, state!.champion.files, 2, 1))(system, user);
    };
    await climb(ctx, { generations: 1, count: 2, model, screen: ctx.pack.screen });
    const state = (await loadState(ctx))!;
    expect(state.promotions.map((p) => p.label)).toEqual(["look-again-more"]);
    const record = JSON.parse(await readFile(join(runDir, "gens/gen-1/record.json"), "utf8"));
    expect(record.candidates.map((c: { passed: boolean }) => c.passed)).toEqual([true, false]);
    expect(record.guard.passed).toBe(true);
    const dossier = await readFile(join(runDir, "gens/gen-1/dossier.md"), "utf8");
    expect(dossier).toContain("pushed_not_lifted x");
    expect(dossier).toContain("referee FAIL");
    expect(dossier).not.toMatch(/93000\d/);
    await expect(evaluateArm(ctx, state.champion, "heldout", "peek")).rejects.toThrow(/touched once/);
    await writeFile(join(runDir, "ADOPTION-RULE.md"), "pre-registered (test)\n");
    const result = await finalPass(ctx);
    expect(result.criteria.dev_gain.pass).toBe(true);
    expect(result.criteria.heldout_suites.pass).toBe(true);
    expect(result.adopt).toBe(true);
    expect((await readdir(join(runDir, "jerma/rows"))).sort()).toContain("seed-val-prereg.json");
    await expect(finalPass(ctx)).rejects.toThrow(/already touched/);
  });
});
