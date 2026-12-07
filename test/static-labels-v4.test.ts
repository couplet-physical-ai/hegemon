import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../core/drafter.ts";
import { climb, finalPass, loadState, makeContext } from "../core/loop.ts";
import type { RunScore } from "../core/pack.ts";
import { toyPack } from "./toy-pack.ts";

// R2-AS4-S1 v4 (Fable, gate4-fable "Static completeness v3", left for v4 item 3): the stage's carrier of a MALFORMED
// lane row (rep 0.75 / true, a token that is not a string: metrics.quarantined "malformed", rep -1) is named
// "1 malformed row" in the core's label, never "duplicate" and never "unexpected"; the carrier of an UNEXPECTED row
// keeps its v3 wording; a foreign scenario handed to the core directly is still refused outside the split.
type Fault = "malformed" | "unexpected" | "both" | "foreign";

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
    const carrier = (q: string, j: number) => ({ scenarioId: "H-a", rep: -1, runId: `lane-${q}:${j}`, score: 0, valid: false, part: "known",
      metrics: { quarantined: q, invalid_class: "ambiguous", invalid_reason: `night 0: a ${q} lane row` } }) as RunScore;
    if (fault === "malformed" || fault === "both") rows.push(carrier("malformed", 0));
    if (fault === "unexpected" || fault === "both") rows.push(carrier("unexpected", 1));
    if (fault === "foreign") rows.push({ ...rows[0], scenarioId: "H-zz", runId: "x" });
    return rows;
  };
  const runDir = await mkdtemp(join(tmpdir(), "hegemon-sl4-"));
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

describe("malformed and unexpected carriers are named; the split guard is unchanged (R2-AS4-S1 v4)", () => {
  it("a malformed carrier: 6 of 6 paired cells; 1 malformed row (v3: 1 unexpected row)", async () => {
    const { f } = await run("malformed");
    expect(f.adopt).toBe(false);
    expect(f.heldoutIncomplete.known.label).toBe("incomplete (3 of 3 paired static cells; 1 malformed row)");
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (6 of 6 paired cells; 1 malformed row)");
    for (const a of ["champ-heldout", "seed-heldout"]) expect(f.arms[a].parts.known).toBeNull();
  });
  it("an unexpected carrier keeps its v3 wording (guard)", async () => {
    const { f } = await run("unexpected");
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (6 of 6 paired cells; 1 unexpected row)");
  });
  it("both: each named once", async () => {
    const { f } = await run("both");
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (6 of 6 paired cells; 1 malformed row, 1 unexpected row)");
  });
  it("a foreign scenario handed to the core directly is refused outside the split, no final (guard)", async () => {
    await expect(run("foreign")).rejects.toThrow(/outside split heldout/);
  });
});
