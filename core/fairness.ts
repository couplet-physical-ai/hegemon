/**
 * Fairness: the write boundary and the frozen exam.
 *
 * - Every candidate file must sit on its domain's allowlist (exact path or a
 *   one-`*` pattern), never absolute, never escaping the root.
 * - additiveOnly domains may only create files (the exam can grow, never be
 *   rewritten); a candidate never touches a frozen artifact.
 * - The exam digest covers the split lists, every instrument-domain artifact
 *   and every frozen file. A lineage records it at gen 0; any drift fails the
 *   next generation instead of silently changing the exam mid-course.
 * - Candidates may not name exam scenarios (new against the champion), and a
 *   dossier may never carry a held-out id.
 */

import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import type { Domain, Exam, Files, Pack } from "./pack.ts";

function matches(pattern: string, path: string): boolean {
  if (!pattern.includes("*")) return pattern === path;
  const [head, tail] = pattern.split("*", 2);
  return path.startsWith(head) && path.endsWith(tail) && path.length > head.length + tail.length &&
    !path.slice(head.length, path.length - tail.length).includes("/");
}

export function normalizePath(domain: Domain, relative: string): string {
  if (isAbsolute(relative)) throw new Error(`${domain.name} allowlist violation: absolute path "${relative}"`);
  const path = normalize(relative).split(sep).join("/");
  if (path.startsWith("..")) throw new Error(`${domain.name} allowlist violation: "${relative}" escapes the domain root`);
  return path;
}

export function assertDomainPath(domain: Domain, relative: string): void {
  const path = normalizePath(domain, relative);
  if (!domain.artifacts.some((pattern) => matches(pattern, path))) {
    throw new Error(
      `${domain.name} allowlist violation: "${relative}" is not a mutable artifact (allowed: ${domain.artifacts.join(", ") || "nothing"})`,
    );
  }
}

/** Path, emptiness, additive-only and frozen checks, then the domain's own validator. */
export function assertDomainFiles(domain: Domain, files: Files, current: Files, frozen: string[] = []): void {
  const paths = Object.keys(files);
  if (paths.length === 0) throw new Error(`${domain.name} candidate changes no files`);
  for (const path of paths) {
    assertDomainPath(domain, path);
    if (typeof files[path] !== "string" || files[path].trim() === "") {
      throw new Error(`${domain.name} candidate has empty content for "${path}"`);
    }
    if (domain.additiveOnly && path in current) {
      throw new Error(`${domain.name} is additive-only: "${path}" already exists and may not be edited`);
    }
    if (frozen.includes(resolve(domain.root, path))) {
      throw new Error(`${domain.name} candidate touches frozen artifact "${path}"`);
    }
  }
  domain.validate?.(files, current);
}

/** The domain's current artifacts: existing literal paths plus pattern matches. */
export async function loadDomainFiles(domain: Domain): Promise<Files> {
  const files: Files = {};
  for (const pattern of domain.artifacts) {
    if (!pattern.includes("*")) {
      try {
        files[pattern] = await readFile(join(domain.root, pattern), "utf8");
      } catch {
        // Not created yet.
      }
      continue;
    }
    const dir = dirname(pattern);
    let names: string[] = [];
    try {
      names = await readdir(join(domain.root, dir));
    } catch {
      // Directory not created yet.
    }
    for (const name of names.sort()) {
      const relative = dir === "." ? name : `${dir}/${name}`;
      if (matches(pattern, relative)) files[relative] = await readFile(join(domain.root, relative), "utf8");
    }
  }
  return files;
}

export function filesDigest(files: Files): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) hash.update(`${path}\0${files[path]}\0`);
  return hash.digest("hex").slice(0, 16);
}

/** Digest of the measuring instrument: splits (+ expected run counts, objective weighting and parts when set), instrument
 * artifacts, frozen files. */
export async function examDigest(pack: Pack): Promise<string> {
  const hash = createHash("sha256");
  const { dev, guard, heldout, reps, expected } = pack.exam;
  // Optional measurement fields are hashed only when a pack sets them, so every exam frozen before they existed keeps
  // its digest byte-identical: the expected run counts (uneven reps) and the objective's weighting.
  const weighting = pack.promotion?.weighting;
  const parts = pack.promotion?.parts;
  hash.update(
    JSON.stringify({ dev, guard, heldout, reps, ...(expected ? { expected } : {}), ...(weighting ? { weighting } : {}), ...(parts ? { parts } : {}) }),
  );
  for (const domain of pack.domains.filter((d) => d.kind === "instrument").sort((a, b) => a.name.localeCompare(b.name))) {
    hash.update(`\0domain:${domain.name}\0${filesDigest(await loadDomainFiles(domain))}`);
  }
  const roots = Object.entries(pack.frozenRoots ?? {});
  // Legacy (no roots): absolute paths, sorted as strings. With roots: root-relative names, sorted by name, so neither
  // the names nor their order depend on where the checkout lives.
  const named = [...(pack.frozen ?? [])].map((path) => ({ path, name: roots.length > 0 ? frozenName(path, roots) : path }));
  named.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const { path, name } of named) {
    let bytes = "(missing)";
    try {
      bytes = await readFile(path, "utf8");
    } catch {
      // A missing frozen file is part of the identity too.
    }
    hash.update(`\0frozen:${name}\0${bytes}`);
  }
  return hash.digest("hex").slice(0, 16);
}

/** `<label>:<root-relative path>` for a frozen path under one of `roots` (first match, longest root first); else the path. */
function frozenName(path: string, roots: [string, string][]): string {
  const abs = resolve(path);
  for (const [label, root] of [...roots].sort((a, b) => resolve(b[1]).length - resolve(a[1]).length)) {
    const r = resolve(root);
    if (abs === r || abs.startsWith(r + sep)) return `${label}:${abs.slice(r.length + 1).split(sep).join("/")}`;
  }
  return path;
}

/** Exam scenario ids the candidate names that the champion did not. */
export function examLeaks(exam: Exam, candidate: Files, champion: Files): string[] {
  const ids = [...exam.dev, ...exam.guard, ...exam.heldout].filter((id) => id.length >= 4);
  const championText = Object.values(champion).join("\n");
  const leaks: string[] = [];
  for (const [path, text] of Object.entries(candidate)) {
    for (const id of ids) if (text.includes(id) && !championText.includes(id)) leaks.push(`${path}: names exam scenario "${id}"`);
  }
  return leaks;
}

/** Fail closed if a held-out id would reach the drafter. */
export function assertNoHeldout(exam: Exam, text: string, what: string): void {
  const hit = exam.heldout.find((id) => id.length >= 4 && text.includes(id));
  if (hit) throw new Error(`${what} carries held-out scenario "${hit}"; refusing to send it to the drafter`);
}
