import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../../../core/drafter.ts";
import { assertDomainFiles, loadDomainFiles } from "../../../core/fairness.ts";
import { readLedger } from "../../../core/ledger.ts";
import { climb, loadState, makeContext } from "../../../core/loop.ts";
import type { CandidateRef, EvaluateRequest, Files } from "../../../core/pack.ts";
import {
  CHAOS_DIR,
  dodoPack,
  evaluateDodo,
  mapBench,
  RANDOMIZATION,
  RECIPE,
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
  return JSON.stringify(c, null, 1);
};
const domain = (name: string) => dodoPack().domains.find((d) => d.name === name)!;
const chaos = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "chaos-dusty-pads",
    task: "P4b_A",
    description: "Alumina dust on the gripper pads after a day of furnace loads.",
    perturbation: { friction: 0.6 },
    success: { metric: "success_gt", criterion: "boat on the hearth in the mouth, ball in, door up" },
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
  it("entropy accepts the seed and the real video_aug-only file, rejects out-of-bounds and unknown knobs", async () => {
    const seed = (await seedFiles())[RANDOMIZATION];
    expect(() => validateEntropy({ [RANDOMIZATION]: seed })).not.toThrow();
    const realShape = edit(seed, (c) => delete c.sim_dr);
    expect(() => validateEntropy({ [RANDOMIZATION]: realShape })).not.toThrow();
    const bad: [string, (c: any) => void, RegExp][] = [
      ["probability > 1", (c) => (c.video_aug.p = 1.5), /video_aug.p must be a number in \[0, 1\]/],
      ["low > high", (c) => (c.sim_dr.lighting.intensity = [1.4, 0.6]), /low <= high/],
      ["unknown knob", (c) => (c.sim_dr.sensor.rain = 0.3), /sim_dr.sensor.rain is not a known knob/],
      ["unknown block", (c) => (c.sim_dr.weather = { _doc: "x" }), /unknown block "sim_dr.weather"/],
      ["missing knob", (c) => delete c.sim_dr.camera.jitter_deg, /jitter_deg is missing/],
      ["fractional count", (c) => (c.sim_dr.distractors.count = [0, 2.5]), /integers/],
      ["missing video_aug", (c) => delete c.video_aug, /video_aug block is missing/],
      ["held-out seed", (c) => (c._doc = "tuned on seed 900123"), /held-out/],
    ];
    for (const [what, change, error] of bad) {
      expect(() => validateEntropy({ [RANDOMIZATION]: edit(seed, change) }), what).toThrow(error);
    }
    expect(() => validateEntropy({ [RANDOMIZATION]: "{nope" })).toThrow(/invalid JSON/);
  });

  it("training-recipe checks lr, epochs, policy and that the data mix sums to 1", async () => {
    const seed = (await seedFiles())[RECIPE];
    expect(() => validateRecipe({ [RECIPE]: seed })).not.toThrow();
    const bad: [(c: any) => void, RegExp][] = [
      [(c) => (c.lr = 0), /lr must be/],
      [(c) => (c.epochs = 5000), /epochs must be an integer/],
      [(c) => (c.policy = "gpt"), /policy must be one of/],
      [(c) => (c.data_mix = { felipe_demos: 0.3, sim: 0.6 }), /sum to 0.9/],
      [(c) => (c.data_mix.praxis = 0), /not a known source/],
      [(c) => (c.eval_seeds = [900000, 900019]), /unknown key|held-out/],
    ];
    for (const [change, error] of bad) expect(() => validateRecipe({ [RECIPE]: edit(seed, change) })).toThrow(error);
  });

  it("benchmark scenarios declare success, never set a split, never use held-out seeds", () => {
    expect(() => validateChaos({ [chaosPath]: chaos({ seeds: [150000, 150049] }) })).not.toThrow();
    expect(() => validateChaos({ [chaosPath]: chaos({ split: "guard" }) })).toThrow(/sets a split/);
    expect(() => validateChaos({ [chaosPath]: chaos({ perturbation: { friction: 0.6, split: 1 } }) })).toThrow(/sets a split/);
    expect(() => validateChaos({ [chaosPath]: chaos({ seeds: [900000, 900049] }) })).toThrow(/held-out/);
    expect(() => validateChaos({ [chaosPath]: chaos({ seeds: [5, 9] }) })).toThrow(/seeds must be/);
    expect(() => validateChaos({ [chaosPath]: chaos({ success: { metric: "success_gt" } }) })).toThrow(/success must be/);
    expect(() => validateChaos({ [chaosPath]: chaos({ id: "chaos-other" }) })).toThrow(/id must equal the file name/);
    expect(() => validateChaos({ [chaosPath]: chaos({ perturbation: { gravity: 1 } }) })).toThrow(/not a known axis/);
    // additive-only: an existing scenario may not be edited
    expect(() => assertDomainFiles(domain("benchmark"), { [chaosPath]: chaos() }, { [chaosPath]: "{}" })).toThrow(/additive-only/);
  });

  it("lint rejects held-out mentions and seeds; scripted drafts are valid and clean", async () => {
    const pack = dodoPack();
    expect(pack.lint?.({ [RECIPE]: '{"note": "heldout"}' }, {}, domain("training-recipe"))).toHaveLength(1);
    expect(pack.lint?.({ [RECIPE]: '{"seed": 950000, "lr": 0.0001}' }, {}, domain("training-recipe"))).toHaveLength(1);
    expect(pack.lint?.({ [RECIPE]: '{"seed": 150000, "lr": 0.0001}' }, {}, domain("training-recipe"))).toEqual([]);
    const champion = await seedFiles();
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

  it("exam.json mirrors the fake pipeline's split lists", () => {
    const splits = JSON.parse(
      execFileSync("python3", ["-c", "import json; from learning.arch.cli import SPLITS; print(json.dumps(SPLITS))"], {
        cwd: FAKE,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      }).toString(),
    );
    const { exam } = dodoPack();
    expect({ dev: exam.dev, guard: exam.guard, heldout: exam.heldout }).toEqual(splits);
    expect(exam.reps).toBe(3);
  });
});

describe("dodo adapter", () => {
  const req = { split: "dev" as const, scenarios: ["P4a/nominal", "P4a/light_change"], reps: 3 };
  const run = (over: Record<string, unknown> = {}) => ({ scenario: "P4a/nominal", rep: 1, run_id: "r1", sim_success: 0.8, ...over });

  it("maps bench JSON: score = real when present, else sim; metrics carry sim, real, gap, usd", () => {
    const [a, b] = mapBench(
      { runs: [run({ real_success: 0.5, usd: 1.5 }), run({ scenario: "P4a/light_change", run_id: "r2", valid: false })] },
      req,
    );
    expect(a).toEqual({ scenarioId: "P4a/nominal", rep: 1, runId: "r1", score: 0.5, valid: true, metrics: { sim: 0.8, real: 0.5, gap: 0.30000000000000004, usd: 1.5 } });
    expect(b.score).toBe(0.8);
    expect(b.valid).toBe(false);
    expect(b.metrics).toMatchObject({ real: null, gap: null, usd: 0 });
  });

  it("refuses foreign scenarios, bad values, duplicates and held-out seeds on dev", () => {
    expect(() => mapBench({ runs: [run({ scenario: "heldout/P4a/chaos" })] }, req)).toThrow(/not in the requested dev split/);
    expect(() => mapBench({ runs: [run({ sim_success: 1.2 })] }, req)).toThrow(/sim_success/);
    expect(() => mapBench({ runs: [run({ rep: 4 })] }, req)).toThrow(/rep must be/);
    expect(() => mapBench({ runs: [run(), run()] }, req)).toThrow(/duplicate/);
    expect(() => mapBench({ runs: [run({ seeds: [899990, 900039] })] }, req)).toThrow(/held-out seeds/);
    expect(() => mapBench({ runs: [run({ valid: "yes" })] }, req)).toThrow(/valid must be a boolean/);
    expect(() => mapBench({ result: [] }, req)).toThrow(/"runs" must be an array/);
  });

  it("caches gen-data and train across dev and guard, counts their usd once, and fails on bad JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dodo-stub-"));
    const log = join(dir, "calls.jsonl");
    const stub = join(dir, "python");
    // Stand-in for `python -m learning.arch.cli`: logs argv, prints canned JSON (STUB_MODE varies it).
    await writeFile(
      stub,
      `#!/usr/bin/env python3
import json, os, sys
args = sys.argv[3:]
open(${JSON.stringify(log)}, "a").write(json.dumps(args) + "\\n")
mode = os.environ.get("STUB_MODE", "")
if mode == "garbage": print("not json"); sys.exit(0)
if mode == "crash": print("isaac exploded", file=sys.stderr); sys.exit(1)
cmd = args[0]
if cmd == "gen-data": print(json.dumps({"data": "s3://d/1", "usd": 2}))
elif cmd == "train": print(json.dumps({"policy": "s3://p/1", "usd": 3}))
else:
  split = args[args.index("--split") + 1]
  sid = "alien/x" if mode == "foreign" else ("P4a/nominal" if split == "dev" else "P5/nominal")
  print(json.dumps({"runs": [{"scenario": sid, "rep": r, "run_id": f"{split}-{r}", "sim_success": 0.5, "usd": 0.5} for r in (1, 2)]}))
`,
    );
    await chmod(stub, 0o755);
    const lab = await labCopy();
    const runDir = await mkdtemp(join(tmpdir(), "dodo-run-"));
    const shell = { python: stub, labDir: lab };
    const candidate: CandidateRef = { id: "c1", label: "c1", dir: lab, files: await seedFiles() };
    const pack = dodoPack({ labDir: lab });
    const base = { domain: pack.domains[0], candidate, reps: 3, runDir };
    const dev = await evaluateDodo(shell, { ...base, split: "dev", scenarios: ["P4a/nominal"], tag: "t-dev" } as EvaluateRequest);
    const guard = await evaluateDodo(shell, { ...base, split: "guard", scenarios: ["P5/nominal"], tag: "t-guard" } as EvaluateRequest);
    const calls = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as string[]);
    expect(calls.map((c) => c[0])).toEqual(["gen-data", "train", "bench", "bench"]);
    expect(calls[0][calls[0].indexOf("--config") + 1]).toBe(join(lab, RANDOMIZATION));
    expect(calls[1]).toContain("--recipe");
    expect(calls[2].slice(calls[2].indexOf("--split"), calls[2].indexOf("--split") + 4)).toEqual(["--split", "dev", "--reps", "3"]);
    expect(dev.map((r) => r.metrics?.usd)).toEqual([5.5, 0.5]);
    expect(guard.map((r) => r.metrics?.usd)).toEqual([0.5, 0.5]);
    const fresh = { ...base, runDir: await mkdtemp(join(tmpdir(), "dodo-run-")), split: "dev", scenarios: ["P4a/nominal"], tag: "t" } as EvaluateRequest;
    process.env.STUB_MODE = "foreign";
    await expect(evaluateDodo(shell, fresh)).rejects.toThrow(/"alien\/x" is not in the requested dev split/);
    process.env.STUB_MODE = "garbage";
    await expect(evaluateDodo(shell, { ...fresh, runDir: await mkdtemp(join(tmpdir(), "dodo-run-")) })).rejects.toThrow(/invalid JSON/);
    process.env.STUB_MODE = "crash";
    await expect(evaluateDodo(shell, { ...fresh, runDir: await mkdtemp(join(tmpdir(), "dodo-run-")) })).rejects.toThrow(/gen-data failed \(exit 1\): isaac exploded/);
    delete process.env.STUB_MODE;
  });

  it("an applied chaos scenario joins dev and the fake bench runs it", async () => {
    const lab = await labCopy();
    await mkdir(join(lab, CHAOS_DIR), { recursive: true });
    await writeFile(join(lab, chaosPath), chaos());
    const pack = dodoPack({ labDir: lab });
    expect(pack.exam.dev).toContain("chaos/chaos-dusty-pads");
    expect(Object.keys(await loadDomainFiles(pack.domains[2]))).toEqual([chaosPath]);
    const runs = await pack.evaluate({
      domain: pack.domains[0],
      candidate: { id: "seed", label: "seed", dir: lab, files: await seedFiles() },
      split: "dev",
      scenarios: pack.exam.dev,
      reps: 3,
      tag: "chaos-dev",
      runDir: await mkdtemp(join(tmpdir(), "dodo-run-")),
    });
    expect(runs.filter((r) => r.scenarioId === "chaos/chaos-dusty-pads")).toHaveLength(3);
    expect(runs).toHaveLength(pack.exam.dev.length * 3);
  });
});

describe("dodo e2e", () => {
  it("climbs one entropy generation against the fake CLI; a decision is recorded and held-out never runs", async () => {
    const lab = await labCopy();
    const before = await listAll(lab);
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
    const state = await loadState(ctx);
    expect(state?.promotions.map((p) => p.label)).toEqual(["sensor-noise-occlusion"]);
    expect((await listAll(join(runDir, "evals"))).some((f) => f.includes("heldout"))).toBe(false);
    // gen-data ran once per distinct config: seed + 2 candidates
    expect((await readdir(join(runDir, "dodo-cache"))).filter((f) => /^data-.*\.json$/.test(f))).toHaveLength(3);
    expect(await listAll(lab)).toEqual(before);
  });
});
