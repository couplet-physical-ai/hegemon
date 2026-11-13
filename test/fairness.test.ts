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
