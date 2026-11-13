/**
 * Candidate screen (from site-ems-ui hegemon/src/candidate-screen.ts): an
 * advisory, teacher-owned check after drafting and before evaluation, so clear
 * losers never cost evaluation time (Ender: real Ender on fastsim fake lanes;
 * dodo: a short sim rollout).
 *
 * A pack may implement `screen()`, or `--screen <cmd>` runs a command: each
 * candidate's files land in $HEGEMON_SCREEN_DIR/<id>/ and the champion's in
 * $HEGEMON_SCREEN_DIR/_champion/; env HEGEMON_SCREEN_CHAMPION_ID,
 * HEGEMON_SCREEN_GENERATION, HEGEMON_OUT_DIR. It must write
 * $HEGEMON_SCREEN_DIR/verdict.json {"keep":[ids], "meanDeltaVsChampion"?:{id:n}}
 * and exit 0. Any failure keeps every candidate (the real evaluation decides).
 */

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertDomainPath } from "./fairness.ts";
import type { CandidateRef, Domain, Files } from "./pack.ts";

export interface ScreenVerdict {
  keep: string[];
  meanDeltaVsChampion?: Record<string, number>;
}

export function parseScreenVerdict(verdict: unknown): ScreenVerdict {
  const v = verdict as { keep?: unknown; meanDeltaVsChampion?: unknown } | null;
  if (typeof v !== "object" || v === null || !Array.isArray(v.keep) || !v.keep.every((id) => typeof id === "string")) {
    throw new Error("screen verdict.json must hold a keep array of candidate ids");
  }
  const deltas = v.meanDeltaVsChampion;
  if (
    deltas !== undefined &&
    (typeof deltas !== "object" || deltas === null || Array.isArray(deltas) ||
      !Object.values(deltas).every((d) => typeof d === "number" && Number.isFinite(d)))
  ) {
    throw new Error("screen verdict.json deltas must be finite numbers keyed by candidate id");
  }
  return v as ScreenVerdict;
}

async function writeFiles(domain: Domain, root: string, files: Files): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    assertDomainPath(domain, relative);
    await mkdir(dirname(join(root, relative)), { recursive: true });
    await writeFile(join(root, relative), content);
  }
}

export function commandScreen(command: string, domain: Domain, outDir: string, timeoutMs = 60 * 60_000) {
  return async (candidates: CandidateRef[], champion: CandidateRef, generation: number): Promise<string[]> => {
    const dir = await mkdtemp(join(tmpdir(), "hegemon-screen-"));
    try {
      await writeFiles(domain, join(dir, "_champion"), champion.files);
      for (const c of candidates) await writeFiles(domain, join(dir, c.id), c.files);
      const code = await new Promise<number | null>((resolveExit, rejectExit) => {
        const child = spawn("/bin/sh", ["-c", command], {
          detached: true,
          stdio: ["ignore", process.stderr, process.stderr],
          env: {
            ...process.env,
            HEGEMON_SCREEN_DIR: dir,
            HEGEMON_SCREEN_CHAMPION_ID: champion.id,
            HEGEMON_SCREEN_GENERATION: String(generation),
            HEGEMON_OUT_DIR: outDir,
          },
        });
        // The screen's workers (sims, agent runs) die with it on timeout.
        const timer = setTimeout(() => {
          if (child.pid !== undefined) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
          rejectExit(new Error(`screen command timed out after ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
        child.on("error", (error) => {
          clearTimeout(timer);
          rejectExit(error);
        });
        child.on("exit", (exitCode) => {
          clearTimeout(timer);
          resolveExit(exitCode);
        });
      });
      if (code !== 0) throw new Error(`screen command exited ${String(code)}`);
      const verdict = parseScreenVerdict(JSON.parse(await readFile(join(dir, "verdict.json"), "utf8")));
      return verdict.keep;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
