import { execFileSync } from "node:child_process";
import { chmod, cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyChange } from "../../../core/change.ts";
import { scriptedModel } from "../../../core/drafter.ts";
import { assertDomainFiles } from "../../../core/fairness.ts";
import { readLedger } from "../../../core/ledger.ts";
import { climb, loadState, makeContext } from "../../../core/loop.ts";
import type { CandidateRef, EvaluateRequest, Files } from "../../../core/pack.ts";
import {
  benchArgs,
  callCli,
  CHAOS_DIR,
  dodoPack,
  evaluateDodo,
  loadExam,
  mapBench,
  RANDOMIZATION,
  RECIPE,
  SCORER,
  scriptedDraft,
  validateChaos,
  validateEntropy,
  validateRecipe,
} from "../pack.ts";

const FAKE = join(import.meta.dirname, "..", "fake");
const seedFiles = async (): Promise<Files> => ({
  [RANDOMIZATION]: await readFile(join(FAKE, RANDOMIZATION), "utf8"),
  [RECIPE]: await readFile(join(FAKE, RECIPE), "utf8"),
});
const edit = (text: string, change: (c: any) => void) => {
  const c = JSON.parse(text);
  change(c);
  return JSON.stringify(c, null, 2);
};
const domain = (name: string) => dodoPack().domains.find((d) => d.name === name)!;
const chaos = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "chaos-dusty-pads",
    task: "T1",
    description: "Alumina dust on the gripper pads after a day of furnace loads.",
    perturbation: { friction: 0.6 },
    success: { metric: "success_gt", criterion: "the ball rests in the boat" },
    ...over,
  });
const chaosPath = `${CHAOS_DIR}/chaos-dusty-pads.json`;

async function labCopy(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dodo-lab-"));
  await cp(FAKE, dir, { recursive: true });
  return dir;
}

async function listAll(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).map(String).sort();
}

describe("dodo validators", () => {
  it("entropy accepts the real randomization.json and in-bounds edits of sim / video_augmentation", async () => {
    const seed = (await seedFiles())[RANDOMIZATION];
    const current = { [RANDOMIZATION]: seed };
    expect(() => validateEntropy(current, current)).not.toThrow();
    const wider = edit(seed, (c) => {
      c.sim.light.highbay_scale = [0.4, 1.8];
      c.sim.ball.static_mu = [0.25, 0.5];
      c.video_augmentation.noise.gaussian_std = [0, 0.05];
      c.video_augmentation.blur.kernel = [3, 5, 7];
      c.sim.light._note = "door light";
    });
    expect(() => validateEntropy({ [RANDOMIZATION]: wider }, current)).not.toThrow();
  });

  it("entropy refuses edits to seeds / gen / fixed sim keys, and out-of-bounds, unknown or missing knobs", async () => {
    const seed = (await seedFiles())[RANDOMIZATION];
    const current = { [RANDOMIZATION]: seed };
    const bad: [string, (c: any) => void, RegExp][] = [
      ["holdout_min", (c) => (c.seeds.holdout_min = 800000), /"seeds" is never edited.*holdout_min must stay 900000/],
      ["train_start", (c) => (c.seeds.train_start = 5), /"seeds" is never edited/],
      ["gen", (c) => (c.gen.num_envs = 256), /"gen" is never edited/],
      ["physics", (c) => (c.sim.physics.hz = 120), /sim.physics is fixed/],
      ["level", (c) => (c.sim.level = 0), /sim.level is fixed/],
      ["materials", (c) => c.sim.textures.materials.push("crucible"), /sim.textures.materials is fixed/],
      ["probability > 1", (c) => (c.video_augmentation.crop.p = 1.5), /crop.p must be a number in \[0, 1\]/],
      ["low > high", (c) => (c.sim.light.cct_k = [6500, 4000]), /cct_k must be \[low, high\]/],
      ["unrealistic", (c) => (c.sim.ball.mass_kg = [0.008, 0.03]), /mass_kg must be/],
      ["even kernel", (c) => (c.video_augmentation.blur.kernel = [4]), /odd integers/],
      ["unknown knob", (c) => (c.sim.light.rain = 0.3), /sim.light.rain is not a known knob/],
      ["unknown block", (c) => (c.weather = {}), /unknown top-level key "weather"/],
      ["missing knob", (c) => delete c.sim.boat.dyaw_deg, /sim.boat.dyaw_deg is missing/],
      ["missing block", (c) => delete c.video_augmentation, /video_augmentation block is missing/],
      ["sigma > max", (c) => Object.assign(c.sim.camera_jitter.praxis_top, { pos_sigma_m: 0.018, pos_max_m: 0.015 }), /sigma must be <= its max/],
      ["held-out in a note", (c) => (c.sim.light._note = "tuned on seed 900123"), /held-out/],
    ];
    for (const [what, change, error] of bad) {
      expect(() => validateEntropy({ [RANDOMIZATION]: edit(seed, change) }, current), what).toThrow(error);
    }
    expect(() => validateEntropy({ [RANDOMIZATION]: "{nope" })).toThrow(/invalid JSON/);
  });

  it("training-recipe takes train.py RECIPE overrides within bounds only", async () => {
    const seed = (await seedFiles())[RECIPE];
    expect(() => validateRecipe({ [RECIPE]: seed })).not.toThrow();
    expect(() => validateRecipe({ [RECIPE]: "{}" })).not.toThrow();
    const bad: [(c: any) => void, RegExp][] = [
      [(c) => (c.lr = 0.5), /lr must be/],
      [(c) => (c.steps = 1.5), /steps must be an integer/],
      [(c) => (c.policy = "diffusion"), /unknown key "policy"/],
      [(c) => (c.warmup = 50000), /warmup must be below steps|warmup must be an integer/],
      [(c) => (c.seed = 900001), /unknown key|held-out/],
    ];
    for (const [change, error] of bad) expect(() => validateRecipe({ [RECIPE]: edit(seed, change) })).toThrow(error);
  });

  it("benchmark proposals declare success, use known axes, and are never applied here", async () => {
    expect(() => validateChaos({ [chaosPath]: chaos() })).not.toThrow();
    expect(() => validateChaos({ [chaosPath]: chaos({ seeds: [5, 9] }) })).toThrow(/unknown key "seeds"/);
    expect(() => validateChaos({ [chaosPath]: chaos({ task: "P4a" }) })).toThrow(/task must be one of T1/);
    expect(() => validateChaos({ [chaosPath]: chaos({ description: "like seed 900004" }) })).toThrow(/held-out/);
    expect(() => validateChaos({ [chaosPath]: chaos({ success: { metric: "success_gt" } }) })).toThrow(/success must be/);
    expect(() => validateChaos({ [chaosPath]: chaos({ id: "chaos-other" }) })).toThrow(/id must equal the file name/);
    expect(() => validateChaos({ [chaosPath]: chaos({ perturbation: { gravity: 1 } }) })).toThrow(/not a known axis/);
    expect(() => assertDomainFiles(domain("benchmark"), { [chaosPath]: chaos() }, { [chaosPath]: "{}" })).toThrow(/additive-only/);
    const pack = dodoPack({ labDir: await labCopy() });
    const benchmark = pack.domains.find((d) => d.name === "benchmark")!;
    await expect(applyChange({ runDir: await mkdtemp(join(tmpdir(), "dodo-run-")), pack, domain: benchmark, files: { [chaosPath]: chaos() }, rationale: "x" })).rejects.toThrow(/chaos suite is frozen/);
  });

  it("lint ignores the fixed hold-out notes but rejects held-out in edits; scripted drafts are valid and clean", async () => {
    const pack = dodoPack();
    const champion = await seedFiles();
    expect(pack.lint?.(champion, champion, domain("entropy"))).toEqual([]);
    expect(pack.lint?.({ [RANDOMIZATION]: edit(champion[RANDOMIZATION], (c) => (c.sim.light._note = "held-out look")) }, champion, domain("entropy"))).toHaveLength(1);
    expect(pack.lint?.({ [RECIPE]: '{"seed": 950000}' }, {}, domain("training-recipe"))).toHaveLength(1);
    for (const name of ["entropy", "training-recipe", "benchmark"]) {
      const d = domain(name);
      const current = name === "benchmark" ? {} : champion;
      for (const gen of [1, 2, 3]) {
        const drafts = scriptedDraft(d, current, 3, gen);
        expect(drafts.length, `${name} gen ${gen}`).toBeGreaterThan(0);
        for (const draft of drafts) {
          expect(() => assertDomainFiles(d, draft.files, current)).not.toThrow();
          expect(pack.lint?.(draft.files, current, d)).toEqual([]);
        }
      }
    }
  });

  it("exam: disjoint splits over real chaos conditions, dev/guard on disjoint dev seeds, held-out on hold-out, scorer frozen", () => {
    const exam = loadExam();
    const known = JSON.parse(
      execFileSync("python3", ["-c", "import json; from learning.arch.cli import CONDITIONS; print(json.dumps(sorted(CONDITIONS)))"], {
        cwd: FAKE,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      }).toString(),
    );
    const all = [...exam.dev, ...exam.guard, ...exam.heldout];
    expect(new Set(all).size).toBe(all.length);
    for (const id of all) expect(known).toContain(id.split("/")[1].replace("@holdout", ""));
    expect(exam.dev).toContain("T1/nominal");
    expect(exam.heldout.every((id) => id.endsWith("@holdout"))).toBe(true);
    expect(exam.n).toEqual({ dev: 20, guard: 10, heldout: 20 });
    expect(exam.seeds).toEqual({ dev: 0, guard: 100, heldout: "holdout" });
    const pack = dodoPack({ labDir: "/lab" });
    expect(pack.exam.reps).toBe(1);
    expect(pack.frozen).toContain("/lab/learning/eval/stats.py");
    expect(pack.frozen).toContain("/lab/learning/chaos/__init__.py");
    expect(pack.frozen?.length).toBe(SCORER.length + 1);
  });
});

describe("dodo adapter", () => {
  const req = { split: "dev" as const, scenarios: ["T1/nominal", "T1/camera_noise"], tag: "g1-c1-dev" };
  const cell = (success: number, n = 10) => ({ n, success, success_pct: (100 * success) / n, invalid: 0 });

  it("bench argv: tasks + non-nominal conditions + n + tag", () => {
    expect(benchArgs("s3://ck/final/", ["T1/nominal", "T1/camera_noise", "T1/cart_offset"], 10, "t")).toEqual([
      "bench", "--policy", "s3://ck/final/", "--tasks", "T1", "--chaos", "camera_noise", "cart_offset", "--n", "10", "--tag", "t",
    ]);
    expect(benchArgs("p", ["T1/light_change"], 10, "t")).toContain("light_change");
    expect(benchArgs("p", ["T1/nominal", "T1/nudge_ball"], 3, "t", 100)).toEqual([
      "bench", "--policy", "p", "--tasks", "T1", "--chaos", "nudge_ball", "--n", "3", "--dev-seeds", "100", "101", "102", "--tag", "t",
    ]);
    expect(benchArgs("p", ["T1/nominal@holdout"], 20, "t")).toEqual(["bench", "--policy", "p", "--tasks", "T1", "--chaos", "--n", "20", "--tag", "t"]);
  });

  it("maps per-seed rows to one 0/1 run per seed, checks them against the cell and the split's seeds, skips _meta", () => {
    const rows = (seeds: number[], wins: number[]) => seeds.map((seed) => ({ seed, valid: true, success: wins.includes(seed), failure_mode: wins.includes(seed) ? null : "pushed_not_lifted" }));
    const out = { T1: { nominal: { n: 3, success: 1, rows: rows([0, 1, 2], [1]) } }, _meta: { cost_usd: 2 } };
    const runs = mapBench(out, { split: "dev", scenarios: ["T1/nominal"], tag: "g" });
    expect(runs.map((r) => [r.runId, r.score, r.metrics?.failure_mode])).toEqual([["g/T1/nominal/s0", 0, "pushed_not_lifted"], ["g/T1/nominal/s1", 1, null], ["g/T1/nominal/s2", 0, "pushed_not_lifted"]]);
    expect(() => mapBench({ T1: { nominal: { n: 3, success: 2, rows: rows([0, 1, 2], [1]) } } }, { split: "dev", scenarios: ["T1/nominal"], tag: "g" })).toThrow(/disagree/);
    expect(() => mapBench({ T1: { nominal: { n: 1, success: 0, rows: rows([900000], []) } } }, { split: "dev", scenarios: ["T1/nominal"], tag: "g" })).toThrow(/outside the dev split/);
    const held = mapBench({ T1: { nominal: { n: 1, success: 1, rows: rows([900000], [900000]) } } }, { split: "heldout", scenarios: ["T1/nominal@holdout"], tag: "f" });
    expect(held.map((r) => r.scenarioId)).toEqual(["T1/nominal@holdout"]);
    expect(() => mapBench({ T1: { nominal: { n: 1, success: 0, rows: rows([5], []) } } }, { split: "heldout", scenarios: ["T1/nominal@holdout"], tag: "f" })).toThrow(/outside the heldout/);
  });

  it("DODO_SEED_POLICY: the seed arm benches that checkpoint (no gen-data / train) and its bench cost counts", async () => {
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      return { T1: { nominal: { n: 2, success: 1, rows: [{ seed: 0, valid: true, success: true }, { seed: 1, valid: true, success: false }] } }, _meta: { cost_usd: 4 } };
    };
    const shell = { python: "python3", labDir: FAKE, run, seeds: { dev: 0 }, seedPolicy: "s3://ck/r2/final/" };
    const req = { domain: domain("entropy"), candidate: { id: "g0", label: "seed", dir: FAKE, files: {} }, reps: 1, runDir: await mkdtemp(join(tmpdir(), "dodo-run-")), split: "dev", scenarios: ["T1/nominal"], tag: "g0-dev" } as EvaluateRequest;
    const runs = await evaluateDodo(shell, req, 2);
    expect(calls.map((c) => c[0])).toEqual(["bench"]);
    expect(calls[0].slice(0, 3)).toEqual(["bench", "--policy", "s3://ck/r2/final/"]);
    expect(calls[0]).toContain("--dev-seeds");
    expect(runs.map((r) => r.metrics?.usd)).toEqual([4, 0]);
  });

  it("maps bench cells to one run per scenario, drops unrequested nominal, refuses the rest", () => {
    const runs = mapBench({ T1: { nominal: cell(4), camera_noise: cell(0, 0) } }, req);
    expect(runs).toEqual([
      { scenarioId: "T1/nominal", rep: 1, runId: "g1-c1-dev/T1/nominal", score: 0.4, valid: true, metrics: { sim: 0.4, real: null, gap: null, n: 10, invalid: 0, usd: 0 } },
      expect.objectContaining({ scenarioId: "T1/camera_noise", score: 0, valid: false }),
    ]);
    const guard = { split: "guard" as const, scenarios: ["T1/light_change"], tag: "g" };
    expect(mapBench({ T1: { nominal: cell(4), light_change: cell(3) } }, guard).map((r) => r.scenarioId)).toEqual(["T1/light_change"]);
    expect(() => mapBench({ T1: { pose_far: cell(1) } }, req)).toThrow(/not in the requested dev split/);
    expect(() => mapBench({ T1: { nominal: cell(11) } }, req)).toThrow(/success 11 > n 10/);
    expect(() => mapBench({ T1: { nominal: { n: 2.5, success: 1 } } }, req)).toThrow(/n must be an integer/);
    expect(() => mapBench({ T1: [] }, req)).toThrow(/must map conditions/);
  });

  it("swaps the candidate config into the lab for gen-data/train, restores it, caches data and policy, counts usd once", async () => {
    const lab = await labCopy();
    const labConfig = await readFile(join(lab, RANDOMIZATION), "utf8");
    const calls: string[][] = [];
    const seen: string[] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      seen.push(await readFile(join(lab, RANDOMIZATION), "utf8"));
      if (args[0] === "gen-data") return { dataset: "d", s3: `s3://data/${args[4]}/` };
      if (args[0] === "train") return { ckpt: "s3://ckpt/x/final/", cost_usd: 3 };
      return { T1: Object.fromEntries(["nominal", ...args.slice(args.indexOf("--chaos") + 1, args.indexOf("--n"))].map((c) => [c, cell(5)])) };
    };
    const shell = { python: "python3", labDir: lab, run };
    const files = { [RANDOMIZATION]: edit(labConfig, (c) => (c.sim.light.cct_k = [3500, 7000])) };
    const cdir = await mkdtemp(join(tmpdir(), "dodo-cand-"));
    await cp(lab, cdir, { recursive: true });
    await writeFile(join(cdir, RANDOMIZATION), files[RANDOMIZATION]);
    const candidate: CandidateRef = { id: "c1", label: "c1", dir: cdir, files };
    const runDir = await mkdtemp(join(tmpdir(), "dodo-run-"));
    const base = { domain: domain("entropy"), candidate, reps: 1, runDir };
    const dev = await evaluateDodo(shell, { ...base, split: "dev", scenarios: ["T1/nominal", "T1/camera_noise"], tag: "t-dev" } as EvaluateRequest, 10);
    const guard = await evaluateDodo(shell, { ...base, split: "guard", scenarios: ["T1/light_change"], tag: "t-guard" } as EvaluateRequest, 10);
    expect(calls.map((c) => c[0])).toEqual(["gen-data", "train", "bench", "bench"]);
    expect(calls[0].slice(0, 4)).toEqual(["gen-data", "--config", RANDOMIZATION, "--id"]);
    expect(calls[0][4]).toMatch(/^hg_[0-9a-f]{16}$/);
    expect(calls[1]).toEqual(["train", "--data", `s3://data/${calls[0][4]}/`, "--recipe", join(lab, RECIPE), "--run-id", expect.stringMatching(/^hg-/), "--out", expect.any(String)]);
    expect(calls[2].slice(0, 9)).toEqual(["bench", "--policy", "s3://ckpt/x/final/", "--tasks", "T1", "--chaos", "camera_noise", "--n", "10"]);
    expect(calls[3][calls[3].indexOf("--tag") + 1]).toMatch(/^t-guard-[0-9a-f]{6}$/);
    expect(seen.slice(0, 2)).toEqual([files[RANDOMIZATION], files[RANDOMIZATION]]);
    expect(seen[2]).toBe(labConfig);
    expect(await readFile(join(lab, RANDOMIZATION), "utf8")).toBe(labConfig);
    expect(dev.map((r) => r.metrics?.usd)).toEqual([3, 0]);
    expect(guard.map((r) => [r.scenarioId, r.metrics?.usd])).toEqual([["T1/light_change", 0]]);
    // An augmentation-only edit reuses the dataset and retrains.
    const augOnly = { [RANDOMIZATION]: edit(files[RANDOMIZATION], (c) => (c.video_augmentation.blur.p = 0.4)) };
    await writeFile(join(cdir, RANDOMIZATION), augOnly[RANDOMIZATION]);
    calls.length = 0;
    await evaluateDodo(shell, { ...base, candidate: { ...candidate, files: augOnly }, split: "dev", scenarios: ["T1/nominal"], tag: "t2" } as EvaluateRequest, 10);
    expect(calls.map((c) => c[0])).toEqual(["train", "bench"]);
  });

  it("restores the lab config left behind by a crash, and a failing call restores it too", async () => {
    const lab = await labCopy();
    const path = join(lab, RANDOMIZATION);
    const labConfig = await readFile(path, "utf8");
    await writeFile(`${path}.hegemon-backup`, labConfig);
    await writeFile(path, "{\"left\": \"by a crash\"}");
    const files = { [RANDOMIZATION]: edit(labConfig, (c) => (c.sim.cart.dx_m = 0.02)) };
    const cdir = await mkdtemp(join(tmpdir(), "dodo-cand-"));
    await cp(lab, cdir, { recursive: true });
    await writeFile(join(cdir, RANDOMIZATION), files[RANDOMIZATION]);
    const run = async () => {
      throw new Error("isaac exploded");
    };
    const r = { domain: domain("entropy"), candidate: { id: "c", label: "c", dir: cdir, files }, reps: 1, runDir: await mkdtemp(join(tmpdir(), "dodo-run-")), split: "dev", scenarios: ["T1/nominal"], tag: "t" } as EvaluateRequest;
    await expect(evaluateDodo({ python: "python3", labDir: lab, run }, r, 10)).rejects.toThrow(/isaac exploded/);
    expect(await readFile(path, "utf8")).toBe(labConfig);
    expect(existsSync(`${path}.hegemon-backup`)).toBe(false);
  });

  it("callCli runs python -m learning.arch.cli in the lab dir, reads --out, and reports exit code + stderr", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dodo-stub-"));
    const stub = join(dir, "python");
    await writeFile(stub, `#!/usr/bin/env python3
import json, os, sys
a = sys.argv[3:]
if os.environ.get("STUB_MODE") == "crash": print("isaac exploded", file=sys.stderr); sys.exit(1)
open(a[a.index("--out") + 1], "w").write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd()}))
print("log noise on stdout is fine")
`);
    await chmod(stub, 0o755);
    const out = join(dir, "o.json");
    expect(await callCli({ python: stub, labDir: dir }, ["bench", "--policy", "p", "--out", out])).toEqual({
      argv: ["-m", "learning.arch.cli", "bench", "--policy", "p", "--out", out],
      cwd: dir,
    });
    process.env.STUB_MODE = "crash";
    await expect(callCli({ python: stub, labDir: dir }, ["train", "--out", out])).rejects.toThrow(/train failed \(exit 1\): isaac exploded/);
    delete process.env.STUB_MODE;
  });
});

describe("dodo e2e", () => {
  it("climbs one entropy generation against the fake CLI; a decision is recorded, held-out never runs, the lab is untouched", async () => {
    const lab = await labCopy();
    const before = await listAll(lab);
    const beforeConfig = await readFile(join(lab, RANDOMIZATION), "utf8");
    const pack = dodoPack({ labDir: lab });
    const splits: string[] = [];
    const evaluate = pack.evaluate;
    pack.evaluate = (req) => {
      splits.push(req.split);
      return evaluate(req);
    };
    const runDir = await mkdtemp(join(tmpdir(), "dodo-e2e-"));
    const ctx = makeContext(pack, "entropy", runDir, () => undefined);
    const model = async (system: string, user: string) => {
      const state = await loadState(ctx);
      return scriptedModel(pack.scriptedDraft?.(ctx.domain, state?.champion.files ?? {}, 2, 1) ?? [])(system, user);
    };
    const why = await climb(ctx, { generations: 1, count: 2, model });
    expect(why).toBe("ran 1 generation(s)");
    const kinds = (await readLedger(runDir)).map((e) => e.kind);
    expect(kinds.some((k) => k === "champion-promoted" || k === "champion-retained")).toBe(true);
    expect(splits).not.toContain("heldout");
    expect(splits.slice(0, 2)).toEqual(["dev", "guard"]);
    expect((await listAll(join(runDir, "evals"))).some((f) => f.includes("heldout"))).toBe(false);
    // gen-data ran once per distinct sim block: the seed, recovery-demos and wider-lighting
    expect((await readdir(join(runDir, "dodo-cache"))).filter((f) => /^data-[0-9a-f]+\.json$/.test(f))).toHaveLength(3);
    expect((await readdir(join(runDir, "dodo-cache"))).filter((f) => /^train-[0-9a-f]+\.json$/.test(f))).toHaveLength(3);
    expect(await listAll(lab)).toEqual(before);
    expect(await readFile(join(lab, RANDOMIZATION), "utf8")).toBe(beforeConfig);
  });
});
