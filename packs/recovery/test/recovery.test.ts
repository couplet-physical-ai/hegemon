import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../../../core/drafter.ts";
import { assertDomainFiles } from "../../../core/fairness.ts";
import { climb, finalPass, loadState, makeContext, type GenerationRecord } from "../../../core/loop.ts";
import type { EvaluateRequest, Files, RunScore } from "../../../core/pack.ts";
import { ARTIFACTS, candidateProblems, leakProblems, PACK_DIR, recoveryDossier, recoveryPack, ROOT, scriptedDraft } from "../pack.ts";
import { type CellRow, falseFixedGate, mapScores, type Scores } from "../score.ts";

const seed: Files = Object.fromEntries(ARTIFACTS.map((a) => [a, readFileSync(join(ROOT, a), "utf8")]));
const seedText = Object.values(seed).join("\n");
const json = (path: string, change: (c: any) => void) => {
  const c = JSON.parse(seed[path]);
  change(c);
  return JSON.stringify(c, null, 1);
};
const devRows = JSON.parse(readFileSync(join(PACK_DIR, "exam", "dev_cells.json"), "utf8")) as CellRow[];

async function skillDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rec-skill-"));
  await writeFile(join(dir, "SKILL.md"), "# test skill\n");
  await writeFile(join(dir, "SKILL-miss.md"), "# test skill (miss)\n");
  return dir;
}

describe("recovery candidate rules", () => {
  it("the seed passes validate and lint, and the scripted drafts pass too", () => {
    const pack = recoveryPack({ fake: true });
    expect(candidateProblems(seed)).toEqual([]);
    expect(pack.lint?.(seed, seed, pack.domains[0])).toEqual([]);
    expect(() => assertDomainFiles(pack.domains[0], seed, seed)).not.toThrow();
    for (const d of scriptedDraft(null, seed, 3, 1)) expect(pack.lint?.(d.files, seed, pack.domains[0])).toEqual([]);
  });

  const bad: [string, Files, RegExp][] = [
    ["stray brace", { "system.md": `${seed["system.md"]} {x}` }, /placeholders/],
    ["unknown placeholder", { "system.md": seed["system.md"].replace("{task}", "{task_name}") }, /placeholders/],
    ["system.md too long", { "system.md": "a".repeat(16001) }, /16000/],
    ["tools not JSON", { "tools.json": "nope" }, /JSON object/],
    ["tool missing", { "tools.json": json("tools.json", (t) => delete t.park) }, /exactly the tools/],
    ["tool added", { "tools.json": json("tools.json", (t) => (t.fly = { description: "x", args: {} })) }, /exactly the tools/],
    ["unknown arg", { "tools.json": json("tools.json", (t) => (t.pick.args.force_n = "x")) }, /no argument "force_n"/],
    ["arg desc too long", { "tools.json": json("tools.json", (t) => (t.pick.args.x_cm = "a".repeat(2001))) }, /args.x_cm/],
    ["extra tool key", { "tools.json": json("tools.json", (t) => (t.pick.required = [])) }, /pick must be/],
    ["description too long", { "tools.json": json("tools.json", (t) => (t.move.description = "a".repeat(2001))) }, /move.description/],
    ["note key missing", { "notes.json": json("notes.json", (n) => delete n.other) }, /exactly the keys/],
    ["note not a string", { "notes.json": json("notes.json", (n) => (n.walls = 3)) }, /walls must be a string/],
    ["note too long", { "notes.json": json("notes.json", (n) => (n.walls = "a".repeat(2001))) }, /walls must be a string <= 2000/],
    ["config out of bounds", { "config.json": json("config.json", (c) => (c.max_moves = 41)) }, /max_moves must be an integer in \[10, 40\]/],
    ["config not integer", { "config.json": json("config.json", (c) => (c.max_calls = 30.5)) }, /max_calls/],
    ["config number below", { "config.json": json("config.json", (c) => (c.refusal_radius_cm = 0.5)) }, /refusal_radius_cm/],
    ["config int written as float", { "config.json": seed["config.json"].replace('"max_moves": 25', '"max_moves": 25.0') }, /max_moves must be an integer/],
    ["jev_p_done out of bounds", { "config.json": json("config.json", (c) => (c.jev_p_done = 0.4)) }, /jev_p_done/],
    ["config enum", { "config.json": json("config.json", (c) => (c.handback_disagree = "always")) }, /handback_disagree must be one of/],
    ["config extra key", { "config.json": json("config.json", (c) => (c.model = "x")) }, /exactly the keys/],
    ["config key missing", { "config.json": json("config.json", (c) => delete c.max_sim_s) }, /exactly the keys/],
    ["not a candidate file", { "README.md": "x" }, /not a candidate file/],
  ];
  for (const [what, files, re] of bad) {
    it(`refuses: ${what}`, () => {
      expect(candidateProblems(files).join("; ")).toMatch(re);
      expect(() => recoveryPack({ fake: true }).domains[0].validate?.(files, seed)).toThrow(re);
    });
  }

  it("lint refuses cell ids, condition names and test words in any file, allows what the seed already says", () => {
    const leaks = ["940108", "s940108", "pose_far", "v2:stall_long", "Simulation", "referee", "ground truth", "gt_pose", "Isaac", "PhysX",
      "seeds", "exam", "held-out", "heldout", "Hegemon", "benchmark", "camera_dropout"];
    for (const w of leaks) {
      expect(leakProblems({ "system.md": `${seed["system.md"]}\nhint: ${w}.` }, seedText), w).not.toEqual([]);
      expect(leakProblems({ "notes.json": JSON.stringify({ walls: `about ${w}` }) }, seedText), w).not.toEqual([]);
    }
    expect(leakProblems({ "system.md": "for example, examine the ball at 94 cm or 1940108x" }, seedText)).toEqual([]);
    expect(leakProblems({ "system.md": "the benchmark" }, `${seedText} Benchmark`)).toEqual([]);
  });
});

const cellOf = (row: CellRow, over: Record<string, unknown> = {}) => ({
  condition: row[0], seed: row[1], family: row[2] ?? "passed", valid: true, success: false, triggered: true, false_fixed: false, agent_loss: false,
  recoveries: [{ status: "give_up", moves: 4 }, { status: "fixed", moves: 3 }], calls: 5, tokens: 100, ...over,
});

describe("recovery scoring", () => {
  it("maps cells to split/family with the rep = index within the family; dev scores success", () => {
    const scores = { tag: "t", arm: "agent", cells: [cellOf(devRows[1], { success: true }), cellOf(devRows[2])] } as unknown as Scores;
    const runs = mapScores(scores, "dev", devRows, "t");
    expect(runs.map((r) => [r.scenarioId, r.rep, r.score, r.runId])).toEqual([
      ["dev/walls", 1, 1, `t:${devRows[1][0]}/s${devRows[1][1]}`],
      ["dev/walls", 2, 0, `t:${devRows[2][0]}/s${devRows[2][1]}`],
    ]);
    expect(runs[0].metrics).toMatchObject({ success: 1, triggered: 1, status: "fixed", moves: 7, calls: 5, tokens: 100, false_fixed: 0, usd: null });
    const other = devRows.filter((r) => r[2] === "other");
    expect(mapScores({ tag: "t", arm: "agent", cells: [cellOf(other[3])] } as unknown as Scores, "dev", devRows, "t")[0]).toMatchObject({ scenarioId: "dev/other", rep: 4 });
    expect(() => mapScores({ tag: "t", arm: "agent", cells: [cellOf(["nominal", 1])] } as unknown as Scores, "dev", devRows, "t")).toThrow(/not in the dev cells/);
  });

  it("guard: only an agent loss scores 0 (a fail by the routine's own noise is not a loss)", () => {
    const rows: CellRow[] = [["a", 1], ["b", 2], ["c", 3]];
    const cells = [cellOf(rows[0], { success: true }), cellOf(rows[1], { success: false }), cellOf(rows[2], { success: false, agent_loss: true, false_fixed: true })];
    const runs = mapScores({ tag: "g", arm: "agent", cells } as unknown as Scores, "guard", rows, "g");
    expect(runs.map((r) => [r.scenarioId, r.rep, r.score, r.metrics?.success])).toEqual([["guard/passed", 1, 1, 1], ["guard/passed", 2, 1, 0], ["guard/passed", 3, 0, 0]]);
  });

  it("the gate fails on more false fixed than the incumbent", () => {
    const run = (ff: number): RunScore => ({ scenarioId: "dev/walls", rep: 1, runId: "x", score: 0, valid: true, metrics: { false_fixed: ff } });
    expect(falseFixedGate([run(1), run(0)], [run(1)])).toEqual([]);
    expect(falseFixedGate([run(1), run(1)], [run(1)])[0]).toMatch(/false fixed: 2 cells vs 1/);
  });
});

async function arm(runDir: string, tag: string, system: string, split: "dev" | "guard" | "heldout" = "dev", heldoutCells?: string) {
  const pack = recoveryPack({ fake: true, heldoutCells });
  const dir = join(runDir, "cands", tag);
  await mkdir(dir, { recursive: true });
  const files = { ...seed, "system.md": system };
  for (const [p, t] of Object.entries(files)) await writeFile(join(dir, p), t);
  const req = { domain: pack.domains[0], candidate: { id: tag, label: tag, dir, files }, split, scenarios: pack.exam[split], reps: 1, tag, runDir } as EvaluateRequest;
  return pack.evaluate(req);
}

describe("recovery evaluate + dossier (fake receval)", () => {
  it("pairs the same cell to the same (scenarioId, rep) in two arms; the better text fixes more", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "rec-eval-"));
    const a = await arm(runDir, "g0-dev", seed["system.md"]);
    const b = await arm(runDir, "g1-g1-x-dev", `${seed["system.md"]}\nFAKE_BETTER`);
    const key = (r: RunScore) => `${r.runId.split(":")[1]}=${r.scenarioId}#${r.rep}`;
    expect(a).toHaveLength(94);
    expect(a.map(key).sort()).toEqual(b.map(key).sort());
    expect(new Set(a.map((r) => `${r.scenarioId}#${r.rep}`)).size).toBe(94);
    const sum = (rs: RunScore[]) => rs.reduce((s, r) => s + r.score, 0);
    expect(sum(b)).toBeGreaterThan(sum(a));
    expect(readFileSync(join(runDir, "receval", "g0-dev.log"), "utf8")).toMatch(/fake/);
  });

  it("refuses held-out until the vault file exists", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "rec-held-"));
    await expect(arm(runDir, "final-seed-heldout", seed["system.md"], "heldout", join(runDir, "vault", "nope.json"))).rejects.toThrow(/not sealed/);
  });

  it("the dossier shows not-fixed tool sequences from moves.json, earlier arms, never a transcript or held-out", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "rec-dos-"));
    const champ = await arm(runDir, "g0-dev", seed["system.md"]);
    await arm(runDir, "g1-g1-abc-dev", `${seed["system.md"]}\nFAKE_WORSE`);
    const scoresPath = join(runDir, "receval", "g0-dev", "scores.json");
    const scores = JSON.parse(await readFile(scoresPath, "utf8")) as Scores;
    const nf = scores.cells.find((c) => c.valid && c.triggered && !c.success)!;
    // a moves_files entry that names a transcript is never read
    const tr = join(runDir, "receval", "g0-dev", "boxes", "t", "transcript.jsonl");
    await mkdir(join(tr, ".."), { recursive: true });
    await writeFile(tr, "SECRET_THINKING\n");
    nf.moves_files = [...(nf.moves_files ?? []), "boxes/t/transcript.jsonl"];
    nf.recoveries.push({ status: "give_up" });
    await writeFile(scoresPath, JSON.stringify(scores));
    const text = await recoveryDossier({ championRuns: champ, runDir, memory: [{ id: "g1-abc", label: "worse-one" } as any] }, "/vault");
    expect(text).toContain(`### ${nf.condition} s${nf.seed} (${nf.family})`);
    expect(text).toMatch(/- (look_top|pick)\(\{"arm":"left"\}\) (ok|FAILED): fake reply 1 x+\.\.\./);
    expect(text).toMatch(/- first message: What the pole camera sees: the ball \w+/);
    expect(text).not.toContain("The routine stopped without success");
    expect(text).toMatch(/- outcome label \(scoring only; the agent never sees it\): ball at recovery start: (bench|floor), at the end: (bench|floor), failure mode: ball_\w+/);
    expect(text).toMatch(/FAILED: fake reply \d+ x{300}$/m); // failed replies keep 420 chars
    expect(text).toMatch(/ ok: fake reply \d+ x+\.\.\.$/m); // ok replies are cut at 240
    expect(text).toContain("| g1-g1-abc-dev | worse-one |");
    expect(text).toContain("most expensive fixed");
    expect(text).not.toContain("SECRET_THINKING");
    expect(text).not.toContain("heldout/");
    expect(text.length).toBeLessThanOrEqual(150000);
    expect(Math.max(...text.split("\n").map((l) => l.length))).toBeLessThan(1000);
  });
});

describe("recovery e2e (scripted drafter + fake receval)", () => {
  it("gen 0 + 1 generation of 3, then the final under ADOPTION-RULE.md; FAKE_BETTER beats FAKE_WORSE", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "rec-e2e-"));
    const vault = await mkdtemp(join(tmpdir(), "rec-vault-"));
    const heldout = join(vault, "heldout_cells.json");
    await writeFile(heldout, JSON.stringify(devRows.slice(0, 30).map(([c, s, f]) => [c, (s as number) + 500, f])));
    const pack = recoveryPack({ fake: true, skillDir: await skillDir(), heldoutCells: heldout });
    const ctx = makeContext(pack, "agent", runDir, () => undefined);
    const model = async (system: string, user: string) => {
      const state = await loadState(ctx);
      return scriptedModel(pack.scriptedDraft?.(ctx.domain, state?.champion.files ?? {}, 3, 1) ?? [])(system, user);
    };
    expect(await climb(ctx, { generations: 1, count: 3, model })).toBe("ran 1 generation(s)");
    const state = (await loadState(ctx))!;
    expect(existsSync(join(runDir, "state.json"))).toBe(true);
    expect(existsSync(join(runDir, "evals", "g0-dev.json"))).toBe(true);
    const record = JSON.parse(await readFile(join(runDir, "gens", "gen-1", "record.json"), "utf8")) as GenerationRecord;
    const delta = (label: string) => record.candidates.find((c) => c.label === label)!.compare!.objective.delta;
    expect(delta("fake-better")).toBeGreaterThan(delta("fake-worse"));
    expect(state.promotions.map((p) => p.label)).toEqual(["fake-better"]);
    expect(record.candidates.find((c) => c.label === "fake-worse")!.passed).toBe(false);
    expect(await readFile(join(runDir, "gens", "gen-1", "dossier.md"), "utf8")).not.toContain("heldout/");
    await writeFile(join(runDir, "ADOPTION-RULE.md"), `adopt if every criterion holds; held-out cells sha256 <x>\n`);
    const final = await finalPass(ctx);
    expect(existsSync(join(runDir, "final.json"))).toBe(true);
    expect(final.arms["champ-heldout"].runs.every((id) => id.startsWith("final-champ-heldout:"))).toBe(true);
    expect(Object.keys(final.criteria)).toEqual(expect.arrayContaining(["dev_gain", "guard", "heldout_score", "pack_dev", "pack_heldout"]));
  });
});
