import { mkdir, mkdtemp, readFile, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyChange, listChanges, revertChange } from "../core/change.ts";
import { appendLedgerEvents, changeLedgerPath, filterLedger, readLedger, renderLedger, tryAppendLedgerEvents, type NewLedgerEvent } from "../core/ledger.ts";
import { commandScreen, parseScreenVerdict } from "../core/screen.ts";
import { spendTotal, appendSpend, TokenLedger } from "../core/spend.ts";
import { toyPack } from "./toy-pack.ts";

let outDir: string;
beforeEach(async () => {
  outDir = await mkdtemp(join(tmpdir(), "hegemon-out-"));
  delete process.env.HEGEMON_RUN_NOTES;
});
afterEach(() => {
  delete process.env.HEGEMON_RUN_NOTES;
});

const student = (over: Partial<NewLedgerEvent> = {}): NewLedgerEvent => ({
  side: "student",
  actor: "hegemon",
  kind: "generation-evaluated",
  subject: "gen-1",
  summary: "generation 1: 2 candidates",
  generation: 1,
  ...over,
});

describe("change ledger", () => {
  it("appends JSONL with schema + timestamp, reads back, tolerates a torn tail", async () => {
    await appendLedgerEvents(outDir, [student()]);
    await appendLedgerEvents(outDir, [student({ kind: "champion-promoted", subject: "g1-x" })]);
    const lines = (await readFile(changeLedgerPath(outDir), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ schemaVersion: 1, side: "student" });
    await appendFile(changeLedgerPath(outDir), '{"torn":');
    expect(await readLedger(outDir)).toHaveLength(2);
    expect(await readLedger(join(outDir, "nothing"))).toEqual([]);
  });

  it("tryAppend never throws; filter and render cover both sides", async () => {
    await writeFile(join(outDir, "blocker"), "file");
    expect(await tryAppendLedgerEvents(join(outDir, "blocker"), [student()], () => undefined)).toBe(false);
    await appendLedgerEvents(outDir, [
      student(),
      { side: "teacher", actor: "hegemon", kind: "change-applied", subject: "chg-1", summary: "applied", examDigestBefore: "aaa", examDigestAfter: "bbb", evidence: ["gen-1"] },
    ]);
    const events = await readLedger(outDir);
    expect(filterLedger(events, { side: "teacher" })).toHaveLength(1);
    expect(filterLedger(events, { generation: 1 })).toHaveLength(1);
    expect(renderLedger(events)).toMatch(/\[exam aaa -> bbb\]/);
  });

  it("mirrors exam- and champion-changing events into NOTES, not routine telemetry", async () => {
    process.env.HEGEMON_RUN_NOTES = join(outDir, "NOTES.md");
    await appendLedgerEvents(outDir, [student(), student({ kind: "champion-promoted", summary: "promoted g1-x" })]);
    const notes = await readFile(join(outDir, "NOTES.md"), "utf8");
    expect(notes).toMatch(/promoted g1-x/);
    expect(notes).not.toMatch(/2 candidates/);
  });
});

describe("change bundles + revert", () => {
  it("round-trips a modified artifact and deletes a created one", async () => {
    const pack = await toyPack();
    const [knob, bench] = pack.domains;
    const before = await readFile(join(pack.root, "knob/config.json"), "utf8");
    const modified = await applyChange({ runDir: outDir, pack, domain: knob, files: { "config.json": '{"x":6}\n' }, rationale: "adopt" });
    expect(modified.files).toEqual({ "config.json": "modified" });
    expect(await readFile(join(outDir, "changes", modified.id, "diff.patch"), "utf8")).toMatch(/\+\{"x":6\}/);
    const created = await applyChange({ runDir: outDir, pack, domain: bench, files: { "prop-dim.toml": "name = 'dim'\n" }, rationale: "new scenario" });
    expect(created.examDigestAfter).not.toBe(created.examDigestBefore);
    expect((await listChanges(outDir)).map((c) => c.id)).toEqual([modified.id, created.id]);
    await revertChange({ runDir: outDir, pack, changeId: modified.id });
    expect(await readFile(join(pack.root, "knob/config.json"), "utf8")).toBe(before);
    await revertChange({ runDir: outDir, pack, changeId: created.id });
    await expect(readFile(join(pack.root, "bench/prop-dim.toml"), "utf8")).rejects.toThrow();
    await expect(revertChange({ runDir: outDir, pack, changeId: created.id })).rejects.toThrow(/already reverted/);
    expect((await readLedger(outDir)).map((e) => e.kind)).toEqual(["change-applied", "change-applied", "change-reverted", "change-reverted"]);
  });

  it("refuses files outside the allowlist and edits to additive-only artifacts", async () => {
    const pack = await toyPack();
    await expect(applyChange({ runDir: outDir, pack, domain: pack.domains[0], files: { "../SKILL.md": "x" }, rationale: "r" })).rejects.toThrow(/escapes/);
    await mkdir(join(pack.root, "bench"), { recursive: true });
    await writeFile(join(pack.root, "bench/prop-a.toml"), "a\n");
    await expect(applyChange({ runDir: outDir, pack, domain: pack.domains[1], files: { "prop-a.toml": "b\n" }, rationale: "r" })).rejects.toThrow(/additive-only/);
    const gated = { ...pack.domains[1], proposeOnly: "its gates run in site-ems-ui" };
    await expect(applyChange({ runDir: outDir, pack, domain: gated, files: { "prop-z.toml": "z\n" }, rationale: "r" })).rejects.toThrow(/gates run in site-ems-ui/);
  });
});

describe("candidate screen", () => {
  it("parses verdicts strictly", () => {
    expect(parseScreenVerdict({ keep: ["a"], meanDeltaVsChampion: { a: 1 } })).toEqual({ keep: ["a"], meanDeltaVsChampion: { a: 1 } });
    expect(() => parseScreenVerdict({ keep: "a" })).toThrow(/keep array/);
    for (const deltas of [{ a: "x" }, { a: null }, [1]]) expect(() => parseScreenVerdict({ keep: [], meanDeltaVsChampion: deltas })).toThrow(/finite/);
  });

  it("hands champion and candidate files to the command and reads verdict.json", async () => {
    const pack = await toyPack();
    const knob = pack.domains[0];
    const check =
      'grep -q 2 "$HEGEMON_SCREEN_DIR/_champion/config.json" && grep -q 6 "$HEGEMON_SCREEN_DIR/g1-a/config.json" && ' +
      '[ "$HEGEMON_SCREEN_CHAMPION_ID" = g0 ] && [ "$HEGEMON_SCREEN_GENERATION" = 1 ]';
    const write = `echo '{"keep":["g1-a"]}' > "$HEGEMON_SCREEN_DIR/verdict.json"`;
    const champion = { id: "g0", label: "seed", dir: "", files: { "config.json": '{"x":2}' } };
    const cands = [
      { id: "g1-a", label: "a", dir: "", files: { "config.json": '{"x":6}' } },
      { id: "g1-b", label: "b", dir: "", files: { "config.json": '{"x":1}' } },
    ];
    expect(await commandScreen(`${check} && ${write}`, knob, outDir)(cands, champion, 1)).toEqual(["g1-a"]);
    await expect(commandScreen("exit 3", knob, outDir)(cands, champion, 1)).rejects.toThrow(/exited 3/);
  });
});

describe("spend", () => {
  it("prices Opus 5.5 tokens, refuses to guess unknown models, and totals the run", async () => {
    const ledger = new TokenLedger();
    ledger.record("mutation", "global.anthropic.claude-opus-5-5", 1_000_000, 100_000);
    expect(ledger.summary().estimatedCostUsd).toBe(6);
    ledger.record("mutation", "some-other-model", 1, 1);
    expect(ledger.summary().estimatedCostUsd).toBeNull();
    await appendSpend(outDir, { what: "draft", phase: "drafter", usd: 1.25 });
    await appendSpend(outDir, { what: "g0-dev", phase: "evaluate", usd: 2 });
    await appendSpend(outDir, { what: "x", phase: "other", usd: null });
    expect(await spendTotal(outDir)).toEqual({ usd: 3.25, unpriced: 1, byPhase: { drafter: 1.25, evaluate: 2, other: 0 } });
  });
});
