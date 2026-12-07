import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../core/drafter.ts";
import { climb, finalPass, loadState, makeContext } from "../core/loop.ts";
import type { RunScore } from "../core/pack.ts";
import { toyPack } from "./toy-pack.ts";

// R2-AS4-S1 v2 (overseer ruling b + Astra's duplicate case): an INCOMPLETE final carries no per-arm average of its
// valid held-out rows, a duplicated key is never a valid pair, and a COMPLETE final is byte-identical to v1's.
type Fault = "none" | "invalid" | "duplicate" | "ambiguous" | "unexpected";

async function run(fault: Fault) {
  const pack = await toyPack({ categories: true });
  pack.exam = {
    ...pack.exam,
    heldout: ["H-a", "H-b"],
    strictHeldoutParts: { known: { "H-a": 3, "H-b": 3 } },
    strictHeldoutLabels: { known: { cells: "paired static cells", level: "K (static known)" } },
  };
  const evaluate = pack.evaluate.bind(pack);
  pack.evaluate = async (req) => {
    const rows = (await evaluate(req)).map((r) => ({ ...r, rep: r.rep - 1, part: "known" }) as RunScore);
    if (req.tag === "final-champ-heldout" && fault === "invalid")   // v3: the class the stage writes, explicit
      rows[0] = { ...rows[0], valid: false, metrics: { ...rows[0].metrics, invalid_class: "apparatus" } };
    if (req.tag === "final-champ-heldout" && fault === "duplicate") rows.push({ ...rows[0], runId: `${rows[0].runId}-dup` });
    if (req.tag === "final-champ-heldout" && fault === "ambiguous")
      rows[0] = { ...rows[0], valid: false, metrics: { ...rows[0].metrics, invalid_class: "ambiguous" } };
    if (req.tag === "final-champ-heldout" && fault === "unexpected") rows.push({ ...rows[0], rep: 7, runId: "x" });   // an out-of-range rep (a foreign scenario is refused earlier)
    return rows;
  };
  const runDir = await mkdtemp(join(tmpdir(), "hegemon-sl2-"));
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
  return { f: JSON.parse(text), text: text.split(runDir).join("<RUN>").replace(/"registeredAt": "[^"]*"/, '"registeredAt": "<T>"') };
}

describe("an incomplete final carries no per-arm held-out average (R2-AS4-S1 v2)", () => {
  it("invalid cell: arms.*-heldout score / categories / partial means are null; no category level", async () => {
    const { f } = await run("invalid");
    expect(f.adopt).toBe(false);
    for (const a of ["champ-heldout", "seed-heldout"]) {
      expect(f.arms[a].score).toBeNull();
      expect(f.arms[a].categories).toBeNull();
      expect(f.arms[a].objective).toBeNull();
      expect(f.arms[a].incomplete.known.partialMean).toBeNull();
    }
    expect(f.heldoutIncomplete.known.candPartialMean).toBeNull();
    expect(f.heldoutIncomplete.known.seedPartialMean).toBeNull();
    expect(f.criteria.heldout_categories).toEqual({ pass: false, detail: "not evaluated: final incomplete" });
    for (const k of ["heldout_score", "heldout_categories"]) expect(f.criteria[k].detail).not.toMatch(/\d\.\d/);
    expect(f.criteria.heldout_score.detail).toContain("n-cell values withheld; NOT the K (static known) level");
    // the dev and guard arms are not held-out rows: unchanged (numbers)
    expect(typeof f.arms["champ-dev"].score).toBe("number");
  });
  it("duplicate cell: the duplicated key is not a valid pair (5 of 6, never 6 of 6)", async () => {
    const { f } = await run("duplicate");
    expect(f.adopt).toBe(false);
    expect(f.heldoutIncomplete.known.label).toBe("incomplete (5 of 6 paired static cells; 1 duplicate row)");
    expect(f.heldoutIncomplete.known.validPairedCells).toBe(5);
    expect(f.heldoutIncomplete.known.reasons).toEqual(["candidate: duplicate row H-a#0"]);
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (5 of 6 paired cells; 1 duplicate row), ambiguous 1");
    expect(f.arms["champ-heldout"].score).toBeNull();
  });
  it("an apparatus-class invalid row keeps v1's label; an ambiguous one is named, never called apparatus", async () => {
    expect((await run("invalid")).f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (5 of 6 paired cells), apparatus");
    const { f } = await run("ambiguous");
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (5 of 6 paired cells), ambiguous 1");
    expect(f.heldoutIncomplete.known.lostByClass).toEqual({ apparatus: 0, ambiguous: 1, learner: 0 });
  });
  it("an unexpected row is named in the label (Fable point 5: never a bare 6 of 6)", async () => {
    const { f } = await run("unexpected");
    expect(f.adopt).toBe(false);
    expect(f.heldoutIncomplete.known.label).toBe("incomplete (6 of 6 paired static cells; 1 unexpected row)");
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (6 of 6 paired cells; 1 unexpected row)");
  });
  it("complete final: numbers as before (byte-identical to v1: HEG_DUMP writes it for the cross-core check)", async () => {
    const { f, text } = await run("none");
    expect(f.heldoutIncomplete).toBeUndefined();
    expect(typeof f.arms["champ-heldout"].score).toBe("number");
    expect(typeof f.arms["seed-heldout"].categories.a).toBe("number");
    if (process.env.HEG_DUMP) await writeFile(process.env.HEG_DUMP, text);
  });
});
