import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../core/drafter.ts";
import { climb, finalPass, loadState, makeContext } from "../core/loop.ts";
import type { RunScore } from "../core/pack.ts";
import { toyPack } from "./toy-pack.ts";

// R2-AS4-S1 v3 (Astra, astra-g4-static-completeness-v2.md point 1): a REAL two-part toy final (known + first_time,
// 3 + 3 expected cells per arm). An incomplete final carries NO held-out part value on ANY held-out arm (motion
// c160ae82: "the part values ... are null"), whichever part lost the cell; a stage-quarantined lane duplicate /
// identity conflict (metrics.quarantined) is named in the label. The complete two-part final keeps its numbers.
type Fault = "none" | "known-learner" | "ft-invalid" | "no-class" | "unknown-class" | "mixed" | "quarantined-duplicate" | "quarantined-conflict";

async function run(fault: Fault) {
  const pack = await toyPack({ categories: true });
  pack.exam = {
    ...pack.exam,
    heldout: ["H-a", "F-a"],
    strictHeldoutParts: { known: { "H-a": 3 }, first_time: { "F-a": 3 } },
    strictHeldoutLabels: {
      known: { cells: "paired static cells", level: "K (static known)" },
      first_time: { cells: "paired first-time cells", level: "F (first-time)" },
    },
  };
  pack.promotion = {
    ...pack.promotion,
    paired: true,
    weighting: "scenario",
    parts: { known: { weight: 0.5, tol: 0.5, heldoutTol: 0.5 }, first_time: { weight: 0.5, tol: 0.5, heldoutTol: 0.5 } },
  };
  const part = (s: string) => (s.startsWith("F-") || s.startsWith("T3") ? "first_time" : "known");
  const evaluate = pack.evaluate.bind(pack);
  pack.evaluate = async (req) => {
    const rows = (await evaluate(req)).map((r) => ({ ...r, rep: req.split === "heldout" ? r.rep - 1 : r.rep, part: part(r.scenarioId) }) as RunScore);
    if (req.tag !== "final-champ-heldout") return rows;
    const i = rows.findIndex((r) => r.part === (fault === "ft-invalid" ? "first_time" : "known"));
    const bad = (k: number, c?: string) => {
      rows[k] = { ...rows[k], valid: false, metrics: { ...rows[k].metrics, ...(c === undefined ? {} : { invalid_class: c }) } };
    };
    if (fault === "known-learner") bad(i, "learner");
    if (fault === "ft-invalid") bad(i, "apparatus");
    if (fault === "no-class") bad(i);
    if (fault === "unknown-class") bad(i, "infra");
    if (fault === "mixed") {   // one cell of each class: apparatus (first-time), ambiguous and learner-caused (known)
      const ks = rows.flatMap((r, k) => (r.part === "known" ? [k] : []));
      bad(ks[0], "ambiguous");
      bad(ks[1], "learner");
      bad(rows.findIndex((r) => r.part === "first_time"), "apparatus");
    }
    if (fault === "quarantined-duplicate" || fault === "quarantined-conflict")
      rows[i] = { ...rows[i], valid: false, score: 0, metrics: { ...rows[i].metrics, invalid_class: "ambiguous",
        quarantined: fault === "quarantined-duplicate" ? "duplicate" : "conflicting" } };
    return rows;
  };
  const runDir = await mkdtemp(join(tmpdir(), "hegemon-sl3-"));
  const ctx = makeContext(pack, "knob", runDir, () => undefined);
  const model = async (system: string, user: string) => {
    const state = await loadState(ctx);
    const drafts = pack.scriptedDraft?.(ctx.domain, state?.champion.files ?? {}, 2, 1) ?? [];
    return scriptedModel(drafts)(system, user);
  };
  await climb(ctx, { generations: 1, count: 2, model });
  await writeFile(join(runDir, "ADOPTION-RULE.md"), "adopt if every criterion holds\n");
  await finalPass(ctx);
  const text = await readFile(join(runDir, "final.json"), "utf8");
  return { f: JSON.parse(text), text };
}

const HELD = ["champ-heldout", "seed-heldout"];

describe("two-part incomplete final: no held-out part value on any arm (R2-AS4-S1 v3)", () => {
  it("an invalid KNOWN cell (learner class): 5 of 6, learner-caused 1, every part of both held-out arms null", async () => {
    const { f, text } = await run("known-learner");
    expect(f.adopt).toBe(false);
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (5 of 6 paired cells), learner-caused 1");
    for (const a of HELD) {
      expect(Object.keys(f.arms[a].parts).sort()).toEqual(["first_time", "known"]);
      expect(f.arms[a].parts.known).toBeNull();
      expect(f.arms[a].parts.first_time).toBeNull();   // v2: a number (the complete part's average)
      expect(f.arms[a].score).toBeNull();
      expect(f.arms[a].objective).toBeNull();
    }
    expect(f.heldoutIncomplete.first_time).toBeUndefined();   // the first-time part itself is complete (3 of 3)
    // the dev and guard arms are not held-out rows: their parts keep their numbers
    expect(typeof f.arms["champ-dev"].parts.known).toBe("number");
    // no held-out average anywhere in final.json's held-out arms
    expect(JSON.stringify(HELD.map((a) => f.arms[a]))).not.toMatch(/\d\.\d/);
    expect(text).not.toContain("0.8966");
  });
  it("the converse: an invalid FIRST-TIME cell nulls the complete known part too", async () => {
    const { f } = await run("ft-invalid");
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (5 of 6 paired cells), apparatus");
    expect(f.heldoutIncomplete.known).toBeUndefined();
    for (const a of HELD) {
      expect(f.arms[a].parts.known).toBeNull();
      expect(f.arms[a].parts.first_time).toBeNull();
    }
  });
  it("labelled path: a row with NO class, or an unknown class string, counts as AMBIGUOUS (Fable), never apparatus", async () => {
    for (const fault of ["no-class", "unknown-class"] as const) {
      const { f } = await run(fault);
      expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (5 of 6 paired cells), ambiguous 1");
      expect(f.heldoutIncomplete.known.lostByClass).toEqual({ apparatus: 0, ambiguous: 1, learner: 0 });
    }
  });
  it("learner-caused alone and mixed: every class named with its count (the k slot)", async () => {
    expect((await run("known-learner")).f.heldoutIncomplete.known.lostByClass).toEqual({ apparatus: 0, ambiguous: 0, learner: 1 });
    const { f } = await run("mixed");
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (3 of 6 paired cells), apparatus 1, ambiguous 1, learner-caused 1");
    for (const a of HELD) expect(Object.values(f.arms[a].parts)).toEqual([null, null]);
  });
  it("a stage-quarantined lane duplicate / identity conflict is named, ambiguous, never a valid pair", async () => {
    const d = (await run("quarantined-duplicate")).f;
    expect(d.adopt).toBe(false);
    expect(d.heldoutIncomplete.known.label).toBe("incomplete (2 of 3 paired static cells; 1 duplicate row)");
    expect(d.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (5 of 6 paired cells; 1 duplicate row), ambiguous 1");
    const c = (await run("quarantined-conflict")).f;
    expect(c.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (5 of 6 paired cells; 1 conflicting row), ambiguous 1");
    for (const a of HELD) expect(c.arms[a].parts.first_time).toBeNull();
  });
  it("complete two-part final: both parts keep their numbers", async () => {
    const { f } = await run("none");
    expect(f.heldoutIncomplete).toBeUndefined();
    for (const a of HELD) {
      expect(typeof f.arms[a].parts.known).toBe("number");
      expect(typeof f.arms[a].parts.first_time).toBe("number");
    }
  });
});
