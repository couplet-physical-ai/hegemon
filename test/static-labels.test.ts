import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scriptedModel } from "../core/drafter.ts";
import { climb, finalPass, loadState, makeContext } from "../core/loop.ts";
import type { RunScore } from "../core/pack.ts";
import { toyPack } from "./toy-pack.ts";

// R2-AS4-S1: a strict held-out part may carry its own wording (strictHeldoutLabels); absent = R2-AS4-A1's exactly.
async function run(labels: boolean, promote: boolean) {
  const pack = await toyPack({ categories: true });
  pack.exam = {
    ...pack.exam,
    heldout: ["H-a", "H-b"],
    strictHeldoutParts: { known: { "H-a": 3, "H-b": 3 } },
    ...(labels ? { strictHeldoutLabels: { known: { cells: "paired static cells", level: "K (static known)" } } } : {}),
  };
  const evaluate = pack.evaluate.bind(pack);
  pack.evaluate = async (req) => {
    const rows = (await evaluate(req)).map((r) => ({ ...r, rep: r.rep - 1, part: "known" }) as RunScore);
    // v3: the labelled path reads the class the stage writes (absent = ambiguous there); the unlabelled one: absent
    if (req.tag === "final-champ-heldout")
      rows[0] = { ...rows[0], valid: false, ...(labels ? { metrics: { ...rows[0].metrics, invalid_class: "apparatus" } } : {}) };
    return rows;
  };
  const runDir = await mkdtemp(join(tmpdir(), "hegemon-sl-"));
  const ctx = makeContext(pack, "knob", runDir, () => undefined);
  const model = async (system: string, user: string) => {
    const state = await loadState(ctx);
    const drafts = pack.scriptedDraft?.(ctx.domain, state?.champion.files ?? {}, 2, 1) ?? [];
    return scriptedModel(promote ? drafts : drafts.slice(1))(system, user);
  };
  await climb(ctx, { generations: 1, count: promote ? 2 : 1, model });
  await writeFile(join(runDir, "ADOPTION-RULE.md"), "adopt if every criterion holds\n");
  await finalPass(ctx);
  return JSON.parse(await readFile(join(runDir, "final.json"), "utf8"));
}

describe("strict held-out part wording (R2-AS4-S1)", () => {
  it("absent labels: R2-AS4-A1's wording, unchanged", async () => {
    const f = await run(false, true);
    expect(f.adopt).toBe(false);
    expect(f.heldoutIncomplete.known.label).toBe("incomplete (5 of 6 paired cells)");
    expect(f.criteria.heldout_parts?.detail ?? f.criteria.heldout_score.detail).toContain("NOT K_D level");
    expect(f.finalIncomplete).toBeUndefined();
  });
  it("labels: the part's own noun and level name", async () => {
    const f = await run(true, true);
    expect(f.adopt).toBe(false);
    expect(f.heldoutIncomplete.known.label).toBe("incomplete (5 of 6 paired static cells)");
    expect(f.criteria.heldout_score.detail).toContain("NOT the K (static known) level");
    expect(f.finalIncomplete.label).toBe("NOT ADOPTED: final incomplete (5 of 6 paired cells), apparatus");
  });
  it("a final without a promoted change gains 'incomplete' in its label", async () => {
    const f = await run(true, false);
    expect(f.noPromotedChange).toBe(true);
    expect(f.label).toBe("no promoted change, incomplete");
  });
});
