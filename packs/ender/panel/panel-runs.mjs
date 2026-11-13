#!/usr/bin/env node
// panel-runs.mjs: the frozen panel's per-run scores for a list of runs, aggregated with the panel's own
// aggregateRun (outcome from the table, min over the judges that answered, filtered judges skipped), so the
// climb's fitness and the shared leaderboard can never disagree.
//
//   node panel-runs.mjs --run RUN --out PANEL_OUT [--why] RUNID...    (or RUNIDs on stdin, one per line)
//
// Prints one JSON line per run that every judge answered (or was filtered on):
// {runId, candidate, set, scenarioId, composite, pctOfBest, min, judges, missing[, why]}; pending runs are
// printed as {runId, pending: true}. --why adds each judge's one-line rationale per category.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const arg = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
const run = resolve(arg("--run"));
const panelOut = resolve(arg("--out"));
const withWhy = argv.includes("--why");
const { loadRubricPanel, aggregateRun } = await import(`${run}/hegemon/dist/rubric-panel.js`);
const panel = await loadRubricPanel(join(run, "hegemon", "config", "rubric-panel"));
const frozen = JSON.parse(await readFile(join(run, "hegemon", "config", "rubric-panel", "FROZEN.json"), "utf8"));
const tree = join(panelOut, frozen.digest.slice(0, 12));
const judgeKeys = panel.settings.judges.map((judge) => judge.key);

let ids = argv.filter((a, i) => !a.startsWith("--") && !["--run", "--out"].includes(argv[i - 1]));
if (ids.length === 0) {
  ids = (await new Promise((res) => {
    let s = "";
    process.stdin.on("data", (d) => (s += d));
    process.stdin.on("end", () => res(s));
  }))
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}
const index = new Map();
for (const line of (await readFile(join(tree, "index.jsonl"), "utf8")).split("\n")) {
  if (!line.trim()) continue;
  const row = JSON.parse(line);
  index.set(row.runId, row);
}
const readJson = async (path) => {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
};
for (const runId of ids) {
  const row = index.get(runId);
  if (!row) {
    process.stdout.write(`${JSON.stringify({ runId, pending: true, reason: "not indexed" })}\n`);
    continue;
  }
  const verdicts = [];
  const filtered = [];
  for (const key of judgeKeys) {
    const verdict = await readJson(join(tree, "runs", runId, `${key}.r1.json`));
    if (verdict && verdict.bundleSha === row.bundleSha) verdicts.push(verdict);
    else {
      const marker = await readJson(join(tree, "runs", runId, `${key}.r1.filtered.json`));
      if (marker && (marker.bundleSha ?? marker.sha) === row.bundleSha) filtered.push(key);
    }
  }
  const score = aggregateRun(row, verdicts, panel.rubric, judgeKeys, filtered);
  if (!score) {
    process.stdout.write(`${JSON.stringify({ runId, pending: true })}\n`);
    continue;
  }
  const outRow = {
    runId,
    candidate: score.candidate,
    set: score.set,
    scenarioId: score.scenarioId,
    composite: score.composite,
    pctOfBest: score.pctOfBest,
    min: score.min,
    judges: score.judges,
    missing: score.missing,
  };
  if (withWhy) outRow.why = Object.fromEntries(verdicts.map((v) => [v.judge, v.why ?? {}]));
  process.stdout.write(`${JSON.stringify(outRow)}\n`);
}
