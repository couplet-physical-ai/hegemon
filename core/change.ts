/**
 * Reversion artifacts (from site-ems-ui hegemon/src/revert.ts): every applied
 * change persists a revert bundle BEFORE the write, so `hegemon revert` can
 * restore the pre-image byte for byte, including deleting files the change
 * created.
 *
 * <run>/changes/<change-id>/
 *   change.json   domain, timestamps, exam digest before/after, rationale, file dispositions
 *   pre/…  post/… pre-image and applied content
 *   diff.patch    unified diff pre -> post
 *   REVERT.md     human instructions
 */

import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { assertDomainFiles, assertDomainPath, examDigest, filesDigest, loadDomainFiles } from "./fairness.ts";
import { tryAppendLedgerEvents } from "./ledger.ts";
import type { Domain, Files, Pack } from "./pack.ts";

export interface ChangeRecord {
  id: string;
  pack: string;
  domain: string;
  appliedAt: string;
  rationale: string;
  examDigestBefore: string;
  examDigestAfter: string;
  files: Record<string, "created" | "modified">;
  reverted: boolean;
  revertedAt?: string;
}

const CHANGES = "changes";

export async function applyChange(options: {
  runDir: string;
  pack: Pack;
  domain: Domain;
  files: Files;
  rationale: string;
}): Promise<ChangeRecord> {
  const { runDir, pack, domain, files, rationale } = options;
  if (domain.proposeOnly) throw new Error(`${pack.name}/${domain.name} changes are not applied from here: ${domain.proposeOnly}`);
  const current = await loadDomainFiles(domain);
  assertDomainFiles(domain, files, current, pack.frozen);
  const pre: Files = {};
  const dispositions: Record<string, "created" | "modified"> = {};
  for (const relative of Object.keys(files)) {
    try {
      pre[relative] = await readFile(resolve(domain.root, relative), "utf8");
      dispositions[relative] = "modified";
    } catch {
      dispositions[relative] = "created";
    }
  }
  const id = `chg-${domain.name}-${filesDigest(files)}`;
  const dir = join(runDir, CHANGES, id);
  const examDigestBefore = await examDigest(pack);
  await mkdir(dir, { recursive: true });
  for (const [relative, content] of Object.entries(pre)) await writeInto(join(dir, "pre", relative), content);
  for (const [relative, content] of Object.entries(files)) await writeInto(join(dir, "post", relative), content);
  await writeFile(join(dir, "diff.patch"), await unifiedDiff(pre, files));
  for (const [relative, content] of Object.entries(files)) await writeInto(resolve(domain.root, relative), content);
  const record: ChangeRecord = {
    id,
    pack: pack.name,
    domain: domain.name,
    appliedAt: new Date().toISOString(),
    rationale,
    examDigestBefore,
    examDigestAfter: await examDigest(pack),
    files: dispositions,
    reverted: false,
  };
  await writeFile(join(dir, "change.json"), `${JSON.stringify(record, null, 1)}\n`);
  await writeFile(
    join(dir, "REVERT.md"),
    [
      `# Revert ${id}`,
      "",
      `Pack ${pack.name}, domain ${domain.name} (${domain.kind}). Exam digest ${examDigestBefore} -> ${record.examDigestAfter}.`,
      "",
      "```bash",
      `node core/cli.ts revert ${id} --pack <pack dir> --out ${runDir}`,
      "```",
      "",
      "Manual path: copy every file under pre/ back to the domain root" +
        (Object.values(dispositions).includes("created") ? "; delete the files marked created in change.json." : "."),
      ...(domain.applyNotes ? ["", `Takes effect: ${domain.applyNotes}`] : []),
      "",
    ].join("\n"),
  );
  await tryAppendLedgerEvents(runDir, [
    {
      side: "teacher",
      actor: "hegemon",
      kind: "change-applied",
      subject: id,
      summary: `${pack.name}/${domain.name} change ${id} applied (${Object.keys(files).join(", ")})`,
      examDigestBefore,
      examDigestAfter: record.examDigestAfter,
      refs: { changeId: id },
    },
  ]);
  return record;
}

export async function loadChange(runDir: string, id: string): Promise<ChangeRecord> {
  try {
    return JSON.parse(await readFile(join(runDir, CHANGES, id, "change.json"), "utf8")) as ChangeRecord;
  } catch {
    throw new Error(`no change bundle "${id}" under ${join(runDir, CHANGES)}`);
  }
}

export async function listChanges(runDir: string): Promise<ChangeRecord[]> {
  let ids: string[] = [];
  try {
    ids = (await readdir(join(runDir, CHANGES))).filter((name) => name.startsWith("chg-"));
  } catch {
    return [];
  }
  const records = await Promise.all(ids.map((id) => loadChange(runDir, id)));
  return records.sort((a, b) => a.appliedAt.localeCompare(b.appliedAt));
}

/** Restores the pre-image: modified files rewritten from pre/, created files deleted. Refuses double reverts. */
export async function revertChange(options: { runDir: string; pack: Pack; changeId: string }): Promise<ChangeRecord> {
  const record = await loadChange(options.runDir, options.changeId);
  if (record.reverted) throw new Error(`change ${record.id} was already reverted at ${record.revertedAt ?? "?"}`);
  const domain = options.pack.domains.find((d) => d.name === record.domain);
  if (!domain) throw new Error(`pack ${options.pack.name} has no domain "${record.domain}"`);
  const dir = join(options.runDir, CHANGES, record.id);
  const before = await examDigest(options.pack);
  for (const [relative, disposition] of Object.entries(record.files)) {
    assertDomainPath(domain, relative);
    if (disposition === "created") await unlink(resolve(domain.root, relative)).catch(() => undefined);
    else await writeInto(resolve(domain.root, relative), await readFile(join(dir, "pre", relative), "utf8"));
  }
  record.reverted = true;
  record.revertedAt = new Date().toISOString();
  await writeFile(join(dir, "change.json"), `${JSON.stringify(record, null, 1)}\n`);
  await tryAppendLedgerEvents(options.runDir, [
    {
      side: "teacher",
      actor: "hegemon",
      kind: "change-reverted",
      subject: record.id,
      summary: `${record.pack}/${record.domain} change ${record.id} reverted byte for byte`,
      examDigestBefore: before,
      examDigestAfter: await examDigest(options.pack),
      refs: { changeId: record.id },
    },
  ]);
  return record;
}

async function writeInto(target: string, content: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}

async function unifiedDiff(before: Files, after: Files): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), "hegemon-chg-"));
  try {
    const chunks: string[] = [];
    for (const relative of Object.keys(after).sort()) {
      if (before[relative] === after[relative]) continue;
      await writeFile(join(scratch, "a"), before[relative] ?? "");
      await writeFile(join(scratch, "b"), after[relative]);
      const result = spawnSync("diff", ["-u", "--label", `a/${relative}`, "--label", `b/${relative}`, join(scratch, "a"), join(scratch, "b")], {
        encoding: "utf8",
      });
      if (result.error) return "(diff unavailable on this host; see pre/ and post/)\n";
      chunks.push(result.stdout);
    }
    return chunks.length > 0 ? chunks.join("\n") : "(no content changes)\n";
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
