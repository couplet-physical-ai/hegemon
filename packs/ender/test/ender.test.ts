import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import enderPack, { examTextLint, frozenStepsCheck } from "../pack.ts";
import { stripAuthorNotes, transcriptOnly } from "../dossier.ts";
import { laneResults } from "../evaluate.ts";

const RUN = process.env.ENDER_RUN ?? join(process.env.HOME ?? "", "exowatt/wt/ems-l21-run");
const L21 = join(process.env.HOME ?? "", "exowatt/_scratch/lineage-21");

describe("ender pack", () => {
  it("declares the seven domains with harness as the only climbed one, and seals held-out from env", async () => {
    const saved = process.env.HEGEMON_HOLDOUT_SCENARIOS;
    process.env.HEGEMON_HOLDOUT_SCENARIOS = "sealed-a,sealed-b";
    const pack = await enderPack();
    process.env.HEGEMON_HOLDOUT_SCENARIOS = saved;
    expect(pack.domains.map((d) => d.name)).toEqual(["harness", "tools", "policy", "simulation", "scoring", "exam-calibration", "promotion-policy"]);
    expect(pack.domains.filter((d) => d.kind === "student").map((d) => d.name)).toEqual(["harness"]);
    expect(pack.domains.find((d) => d.name === "simulation")?.additiveOnly).toBe(true);
    expect(pack.domains.filter((d) => d.proposeOnly).map((d) => d.name)).toEqual(["scoring", "exam-calibration"]);
    expect(pack.exam.heldout).toEqual(["sealed-a", "sealed-b"]);
    expect(pack.exam.dev).toHaveLength(8);
    expect(pack.exam.guard).toHaveLength(12);
    expect(pack.promotion).toMatchObject({ cap: 9.5, dropTol: 0.25, scoreTol: 0.01, guardTol: 0.02, confidence: 0.9 });
    for (const d of pack.domains) expect(existsSync(d.skill)).toBe(true);
  });

  it("keeps the promotion policy's lower bound and tolerances inside their bounds", async () => {
    const domain = (await enderPack()).domains.find((d) => d.name === "promotion-policy");
    const ok = '{"confidence":0.9,"resamples":4000,"seed":7,"guardTol":0.02,"dropTol":0.25}';
    expect(() => domain?.validate?.({ "promotion.json": ok }, {})).not.toThrow();
    expect(() => domain?.validate?.({ "promotion.json": ok.replace("0.9", "0.5") }, {})).toThrow(/confidence/);
    expect(() => domain?.validate?.({ "promotion.json": ok.replace('"guardTol":0.02', '"guardTol":0.2') }, {})).toThrow(/guardTol/);
  });

  it("lints new exam details in prompts and freezes the step budget", () => {
    const champ = { "prompts/system-prompt.md": "hold at t=T0" };
    expect(examTextLint({ "prompts/system-prompt.md": "on prop-rob-comms-dropout at 840 s, hold" }, champ)).toHaveLength(2);
    expect(examTextLint({ "prompts/system-prompt.md": "hold at t=T0, then t=T1" }, champ)).toEqual([]);
    const policy = (steps: number) => ({ "prompts/context-policy.json": JSON.stringify({ maxAgentSteps: steps }) });
    expect(() => frozenStepsCheck(policy(60), policy(80))).toThrow(/frozen at 80/);
    expect(() => frozenStepsCheck(policy(80), policy(80))).not.toThrow();
  });

  it("reads the first valid lane row per scenario+rep (climb.py results())", async () => {
    const work = await mkdtemp(join(tmpdir(), "ender-work-"));
    await mkdir(join(work, "results"));
    const rows = [
      { scenario: "s", rep: 1, composite: null, valid: true, runId: "a" },
      { scenario: "s", rep: 1, composite: 0.9, valid: false, runId: "b" },
      { scenario: "s", rep: 1, composite: 0.8, valid: true, runId: "c" },
      { scenario: "s", rep: 1, composite: 0.7, valid: true, runId: "d" },
      { scenario: "s", rep: 2, composite: 1, valid: true, runId: "e" },
    ];
    await writeFile(join(work, "results", "t.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    expect([...(await laneResults(work, "t")).values()].map((r) => r.runId)).toEqual(["c", "e"]);
  });

  it("strips the exam author's notes but keeps the injected events", () => {
    const bundle = ["# Run", "## Scenario", "name: sneaky", "what scores well: x", "- t=300 fault added", "## Operator transcript", "t=1 read | ok"].join("\n");
    const out = stripAuthorNotes(bundle);
    expect(out).toContain("## Injected plant events (ground truth)");
    expect(out).toContain("- t=300 fault added");
    expect(out).not.toContain("sneaky");
    expect(transcriptOnly(bundle)).toBe("## Operator transcript\nt=1 read | ok");
  });

  it.skipIf(!existsSync(join(RUN, "hegemon/dist/rubric-panel.js")) || !existsSync(join(L21, "climb.py")))(
    "parity: the same candidate/scenario sends the same requests and scores the same through climb.py and the pack",
    () => {
      const out = execFileSync("bash", [join(import.meta.dirname, "..", "parity", "parity.sh")], { encoding: "utf8" });
      expect(out).toContain("PARITY PASS");
    },
    120_000,
  );
});
