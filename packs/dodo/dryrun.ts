/**
 * Dry run of the dodo pack against a real physical-ai-lab checkout: no GPU, no AWS, nothing written to the lab.
 *
 *   DODO_LAB_DIR=~/src/physical-ai-lab DODO_PYTHON=.venv/bin/python node packs/dodo/dryrun.ts
 *
 * 1. The lab's randomization.json and every scripted entropy draft pass validateEntropy, and the real
 *    learning/arch/datagen/dr.py samples each draft (needs numpy in DODO_PYTHON; skipped without).
 * 2. dev, guard and held-out are evaluated for the lab's own config through the REAL learning/arch/cli.py
 *    argparse, with its GPU/AWS steps (datagen remote, train/run.py train + bench) stubbed out. Every exact
 *    command line is printed.
 */

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Files, Split } from "../../core/pack.ts";
import { dodoPack, RANDOMIZATION, RECIPE, type Runner, scriptedDraft, validateEntropy } from "./pack.ts";

// Real argparse, stubbed side effects: datagen's remote(), train/run.py's train() and bench().
const STUB = `
import json, sys, types
args = json.loads(sys.argv[1])
import learning.arch.datagen.cli as G
G.remote = lambda a: {"dataset": a.id, "s3": f"s3://dry-run/arch-bench/data/{a.id}/", "dry_run": {"config": a.config, "hours": a.hours, "box": a.box}}
run = types.ModuleType("learning.arch.train.run")
run.train = lambda data, rec, run_id, timeout_h, aug=None: {"ckpt": f"s3://dry-run/arch-bench/ckpt/{run_id}/final/", "run_id": run_id, "cost_usd": 0, "dry_run": {"data": data, "recipe": rec, "aug": aug}}
def bench(policy, tasks, chaos, n, lanes, tag, ens, port0=8820, dev_seeds=None):
    seeds = (dev_seeds or list(range(n))) if dev_seeds is not None else list(range(900000, 900000 + n))
    rows = [{"seed": s, "valid": True, "success": False, "failure_mode": "dry_run"} for s in seeds]
    return {**{t: {("nominal" if c == "none" else c): {"n": len(seeds), "success": 0, "invalid": 0, "rows": rows} for c in chaos} for t in tasks},
            "_meta": {"cost_usd": 0, "split": "dev" if dev_seeds is not None else "holdout", "seeds": seeds, "lanes": lanes}}
run.bench = bench
sys.modules["learning.arch.train.run"] = run
import learning.arch.train
learning.arch.train.run = run
from learning.arch import cli
sys.exit(cli.main(args))
`;

const labDir = resolve(process.env.DODO_LAB_DIR ?? "");
if (!process.env.DODO_LAB_DIR) throw new Error("set DODO_LAB_DIR to a physical-ai-lab checkout (branch arch-bench)");
const python = process.env.DODO_PYTHON ?? "python3";
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
const sh = (args: string[]) => args.map((a) => (/^[\w./:=@-]+$/.test(a) ? a : `'${a}'`)).join(" ");

const run: Runner = async (args) => {
  console.log(`  $ ${python} -m learning.arch.cli ${sh(args)}`);
  execFileSync(python, ["-c", STUB, JSON.stringify(args)], { cwd: labDir, env, stdio: ["ignore", "ignore", "inherit"] });
  return JSON.parse(await readFile(args[args.indexOf("--out") + 1], "utf8"));
};

const pack = dodoPack({ labDir, python, run, seedPolicy: process.env.DODO_SEED_POLICY });
const entropy = pack.domains.find((d) => d.name === "entropy")!;
const current = { [RANDOMIZATION]: await readFile(join(labDir, RANDOMIZATION), "utf8") };
validateEntropy(current, current);
console.log(`ok   ${RANDOMIZATION} validates`);
const tmp = await mkdtemp(join(tmpdir(), "dodo-dry-"));
let numpy = true;
try {
  execFileSync(python, ["-c", "import numpy"], { env, stdio: "ignore" });
} catch {
  numpy = false;
  console.log("skip dr.sample round trip (no numpy in DODO_PYTHON)");
}
for (const draft of scriptedDraft(entropy, current, 3, 1)) {
  validateEntropy(draft.files, current);
  if (numpy) {
    const file = join(tmp, `${draft.label}.json`);
    await writeFile(file, draft.files[RANDOMIZATION]);
    const probe = "import json,sys; from learning.arch.datagen import dr; c = dr.load(sys.argv[1]); p = dr.sample(c, c['seeds']['train_start']); print(p['light']['cct_k'], p['ball']['static_mu'])";
    const out = execFileSync(python, ["-c", probe, file], { cwd: labDir, env }).toString().trim();
    console.log(`ok   draft ${draft.label} validates; real dr.sample -> cct_k, static_mu = ${out}`);
  } else console.log(`ok   draft ${draft.label} validates`);
}

const runDir = await mkdtemp(join(tmpdir(), "dodo-dry-run-"));
const seed = { id: "seed", label: "seed", dir: labDir, files: { ...current } as Files };
try {
  seed.files[RECIPE] = await readFile(join(labDir, RECIPE), "utf8");
} catch {
  // no train.json in the lab: train runs the trainer's default recipe
}
for (const [split, tag] of [["dev", "g0-dev"], ["guard", "g0-guard"], ["heldout", "final-seed-heldout"]] as [Split, string][]) {
  console.log(`\n${split} (${pack.exam[split].join(", ")})`);
  const runs = await pack.evaluate({ domain: entropy, candidate: seed, split, scenarios: pack.exam[split], reps: 1, tag, runDir });
  console.log(`  -> ${runs.length} runs over ${[...new Set(runs.map((r) => r.scenarioId))].join(", ")}`);
}
