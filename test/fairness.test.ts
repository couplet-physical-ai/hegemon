import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertDomainFiles, assertDomainPath, assertNoHeldout, examDigest, examLeaks, loadDomainFiles } from "../core/fairness.ts";
import type { Domain } from "../core/pack.ts";
import { toyPack } from "./toy-pack.ts";
import { writeFile } from "node:fs/promises";

const domain = (over: Partial<Domain> = {}): Domain => ({
  name: "d",
  kind: "student",
  skill: "/x/SKILL.md",
  root: "/x",
  artifacts: ["prompts/system-prompt.md", "proposals/prop-*.toml"],
  ...over,
});

describe("allowlist", () => {
  it("accepts exact paths and one-star patterns in the last segment only", () => {
    expect(() => assertDomainPath(domain(), "prompts/system-prompt.md")).not.toThrow();
    expect(() => assertDomainPath(domain(), "proposals/prop-dim.toml")).not.toThrow();
    expect(() => assertDomainPath(domain(), "proposals/prop-a/b.toml")).toThrow(/not a mutable artifact/);
    expect(() => assertDomainPath(domain(), "proposals/prop-.toml")).toThrow(/not a mutable artifact/);
    expect(() => assertDomainPath(domain(), "judge.py")).toThrow(/not a mutable artifact/);
  });

  it("refuses absolute paths and traversal", () => {
    expect(() => assertDomainPath(domain(), "/etc/passwd")).toThrow(/absolute/);
    expect(() => assertDomainPath(domain(), "../prompts/system-prompt.md")).toThrow(/escapes/);
    expect(() => assertDomainPath(domain(), "prompts/../prompts/system-prompt.md")).not.toThrow();
  });

  it("enforces additive-only, non-empty content, frozen artifacts and the domain validator", () => {
    const additive = domain({ additiveOnly: true });
    expect(() => assertDomainFiles(additive, { "proposals/prop-a.toml": "x" }, { "proposals/prop-a.toml": "old" })).toThrow(/additive-only/);
    expect(() => assertDomainFiles(additive, { "proposals/prop-b.toml": "x" }, {})).not.toThrow();
    expect(() => assertDomainFiles(domain(), { "prompts/system-prompt.md": "  " }, {})).toThrow(/empty/);
    expect(() => assertDomainFiles(domain(), {}, {})).toThrow(/changes no files/);
    expect(() => assertDomainFiles(domain(), { "prompts/system-prompt.md": "x" }, {}, [join("/x", "prompts/system-prompt.md")])).toThrow(/frozen/);
    const strict = domain({ validate: () => { throw new Error("limits may only tighten"); } });
    expect(() => assertDomainFiles(strict, { "prompts/system-prompt.md": "x" }, {})).toThrow(/tighten/);
  });
});

describe("the frozen exam", () => {
  it("digests splits, instrument artifacts and frozen files, not student artifacts", async () => {
    const pack = await toyPack();
    const d0 = await examDigest(pack);
    await writeFile(join(pack.root, "knob/config.json"), '{"x":5}\n');
    expect(await examDigest(pack)).toBe(d0);
    await writeFile(join(pack.root, "bench/prop-new.toml"), "name = 'n'\n");
    const d1 = await examDigest(pack);
    expect(d1).not.toBe(d0);
    pack.exam.dev.push("dev-c");
    expect(await examDigest(pack)).not.toBe(d1);
    pack.frozen = [join(pack.root, "SKILL.md")];
    expect(await examDigest(pack)).not.toBe(d1);
  });

  it("frozenRoots: the same files digest the same in any checkout directory; legacy digests keep absolute paths", async () => {
    const a = await toyPack();
    const b = await toyPack();
    expect(a.root).not.toBe(b.root);
    for (const p of [a, b]) {
      await writeFile(join(p.root, "judge.py"), "def judge(): return 1\n");
      await writeFile(join(p.root, "physics.py"), "g = 9.81\n");
      p.frozen = [join(p.root, "physics.py"), join(p.root, "judge.py"), "/nonexistent/outside.py"];
    }
    // legacy: the absolute path is part of the digest (frozen lineages keep exactly this)
    const legacyA = await examDigest(a);
    expect(await examDigest(b)).not.toBe(legacyA);
    // with roots: identical across directories
    a.frozenRoots = { repo: a.root };
    b.frozenRoots = { repo: b.root };
    const ra = await examDigest(a);
    expect(await examDigest(b)).toBe(ra);
    expect(ra).not.toBe(legacyA);
    // content still counts
    await writeFile(join(b.root, "judge.py"), "def judge(): return 0\n");
    expect(await examDigest(b)).not.toBe(ra);
    // removing the roots restores the legacy digest exactly
    delete a.frozenRoots;
    expect(await examDigest(a)).toBe(legacyA);
  });

  it("expected run counts and the objective weighting enter the digest only when set (legacy digests unchanged)", async () => {
    const pack = await toyPack();
    const d0 = await examDigest(pack);
    pack.exam.expected = { dev: 5 };
    const d1 = await examDigest(pack);
    expect(d1).not.toBe(d0);
    pack.promotion = { ...pack.promotion, weighting: "scenario" };
    expect(await examDigest(pack)).not.toBe(d1);
    delete pack.exam.expected;
    delete pack.promotion.weighting;
    expect(await examDigest(pack)).toBe(d0);
  });

  it("loads exact and pattern artifacts", async () => {
    const pack = await toyPack();
    await writeFile(join(pack.root, "bench/prop-a.toml"), "a\n");
    expect(Object.keys(await loadDomainFiles(pack.domains[1]))).toEqual(["prop-a.toml"]);
    expect(Object.keys(await loadDomainFiles(pack.domains[0]))).toEqual(["config.json"]);
  });

  it("flags candidates that newly name exam scenarios and dossiers that carry held-out ids", () => {
    const exam = { dev: ["dev-alpha"], guard: ["guard-beta"], heldout: ["sealed-gamma"], reps: 1 };
    expect(examLeaks(exam, { "a.md": "handle dev-alpha like this" }, { "a.md": "" })).toHaveLength(1);
    expect(examLeaks(exam, { "a.md": "dev-alpha" }, { "a.md": "dev-alpha already here" })).toHaveLength(0);
    expect(() => assertNoHeldout(exam, "evidence about sealed-gamma", "dossier")).toThrow(/held-out/);
    expect(() => assertNoHeldout(exam, "dev-alpha only", "dossier")).not.toThrow();
  });
});
