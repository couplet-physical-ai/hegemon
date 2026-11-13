#!/usr/bin/env node
// draft.mjs: draft lineage-20 candidates with hegemon's own harness drafter (candidate authoring, validation,
// bounded repair, content_filtered re-sends), on a panel dossier. The only change to hegemon's drafter is the
// system prompt: the lineage objective (objective.md) is appended to the harness skill, because the skill
// frames the job as raising the lane composite and in this lineage the panel is the fitness.
//
//   node draft.mjs --run RUN --champion DIR --dossier FILE --objective FILE --count N --generation N
//       --out DIR --manifest FROZEN_MANIFEST.json --max-steps 80 --context DIR [--model ID] [--effort high]
//
// Writes OUT/<candidate id>/prompts/*, OUT/<candidate id>/candidate.json, OUT/drafter-conversation.json,
// OUT/draft-attempts.jsonl and OUT/token-spend.json. Exit 0 when all N candidates validated.
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const argv = process.argv.slice(2);
const arg = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : fallback;
};
const need = (flag) => {
  const v = arg(flag);
  if (!v) throw new Error(`${flag} is required`);
  return v;
};
const run = resolve(need("--run"));
const H = join(run, "hegemon", "dist");
const out = resolve(need("--out"));
const count = Number(need("--count"));
const generation = Number(need("--generation"));
const modelId = arg("--model", "global.anthropic.claude-opus-5-5");
const effort = arg("--effort", "high");

const { createCandidateAuthoringDrafter, converseResendingFiltered, reasoningRequestFields } = await import(
  `${H}/drafter.js`
);
const { TokenLedger, recordConverseUsage } = await import(`${H}/token-ledger.js`);
const { loadContextDocs } = await import(`${H}/experiments/oneshot.js`);
const { loadCapabilityManifestFile } = await import(`${H}/capability-manifest.js`);
const require = createRequire(join(run, "hegemon", "package.json"));
const { BedrockRuntimeClient, ConverseCommand } = require("@aws-sdk/client-bedrock-runtime");

const championDir = resolve(need("--champion"));
const champion = {};
for (const rel of ["prompts/system-prompt.md", "prompts/default-task.md", "prompts/context-policy.json"]) {
  champion[rel] = await readFile(join(championDir, rel), "utf8");
}
const dossier = await readFile(need("--dossier"), "utf8");
const objective = await readFile(need("--objective"), "utf8");
const contextDocs = await loadContextDocs(resolve(need("--context")));
const capabilityManifest = await loadCapabilityManifestFile(resolve(need("--manifest")));
const ledger = new TokenLedger();
const client = new BedrockRuntimeClient({ region: process.env.AWS_REGION ?? "us-east-1" });
await mkdir(out, { recursive: true });

// Exam details a prompt must never carry: scenario names and plant timestamps. Only text NEW against the
// champion counts (the seed has none). A draft that adds any is sent back once or twice for placeholders.
const EXAM_TEXT =
  /prop-rob|sluggish-rest|walk-end-|walk-mid|rest-park|derate-not-lag|twin-park|knock-walk|site-near-floor|unit-dark-rest|\bt\s*=\s*\d{3,4}\s*s?\b|\bat\s+\d{3,4}\s*s\b/g;
const championHits = new Set(Object.values(champion).flatMap((text) => text.match(EXAM_TEXT) ?? []));
function examText(response) {
  let parsed;
  try {
    parsed = JSON.parse(response.slice(response.indexOf("{"), response.lastIndexOf("}") + 1));
  } catch {
    return [];
  }
  const hits = [];
  for (const [slot, candidate] of (parsed.candidates ?? []).entries()) {
    for (const [path, content] of Object.entries(candidate?.files ?? {})) {
      if (typeof content !== "string") continue;
      for (const hit of content.match(EXAM_TEXT) ?? []) {
        if (!championHits.has(hit)) hits.push(`candidate slot ${String(slot)} ${path}: "${hit}"`);
      }
    }
  }
  return hits;
}
async function converse(system, messages) {
  const response = await converseResendingFiltered(async () => {
    const sent = await client.send(
      new ConverseCommand({
        modelId,
        system: [{ text: `${system}\n\n${objective}` }],
        messages,
        ...reasoningRequestFields(modelId, effort, 128_000),
      }),
    );
    recordConverseUsage(ledger, "mutation", modelId, sent.usage);
    return sent;
  }, modelId);
  return (response.output?.message?.content ?? []).map((b) => ("text" in b ? (b.text ?? "") : "")).join("");
}
const drafter = createCandidateAuthoringDrafter({
  name: `bedrock:${modelId}:adaptive-${effort}:lineage-20-panel`,
  repairRounds: 2,
  async request(system, user) {
    const messages = [{ role: "user", content: [{ text: user }] }];
    let response = await converse(system, messages);
    for (let round = 1; round <= 2; round += 1) {
      const hits = examText(response);
      if (hits.length === 0) break;
      await appendFile(join(out, "exam-text-repairs.jsonl"), `${JSON.stringify({ round, hits })}\n`);
      messages.push(
        { role: "assistant", content: [{ text: response }] },
        {
          role: "user",
          content: [
            {
              text:
                `Your prompt files carry exam details: ${hits.slice(0, 20).join("; ")}. A harness must make sense for a ` +
                `real plant whose events are unknown in advance, so prompts may not name scenarios or quote plant ` +
                `timestamps or readings from the evidence. Keep every mechanism, and rewrite each such example with ` +
                `placeholders (for example "first export at t=T0, now t=T1, so T1-T0 s"). Return the COMPLETE JSON ` +
                `response again in the same format, every candidate included.`,
            },
          ],
        },
      );
      response = await converse(system, messages);
    }
    return response;
  },
});

const feedback = JSON.parse(await readFile(join(out, "..", "feedback.json"), "utf8").catch(() => "[]"));
let candidates;
try {
  candidates = await drafter.draft({
    generation,
    count,
    champion,
    feedback,
    contextDocs,
    dossier,
    capabilityManifest,
    frozenMaxAgentSteps: Number(arg("--max-steps", "80")),
    onConversation: (c) =>
      writeFile(join(out, "drafter-conversation.json"), `${JSON.stringify({ ...c, objective }, null, 1)}\n`),
    onDraftAttempt: (a) => appendFile(join(out, "draft-attempts.jsonl"), `${JSON.stringify(a)}\n`),
  });
} finally {
  await writeFile(join(out, "token-spend.json"), `${JSON.stringify(ledger.summary(), null, 1)}\n`);
}
for (const c of candidates) {
  const dir = join(out, c.id);
  await mkdir(join(dir, "prompts"), { recursive: true });
  for (const [rel, content] of Object.entries(c.files)) await writeFile(join(dir, rel), content);
  await writeFile(
    join(dir, "candidate.json"),
    `${JSON.stringify({ id: c.id, label: c.label, rationale: c.rationale, alignment: c.alignment ?? null }, null, 1)}\n`,
  );
  process.stdout.write(`${c.id}\t${c.label}\n`);
}
