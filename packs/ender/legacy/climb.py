#!/usr/bin/env python3
"""climb.py: lineage-20 supervisor, the first judge-panel climb (feads emu-116 / emu-rot / emu-za7).

Fitness is the frozen rubric panel (digest fdde1c4c2264): per run and category the min over Opus 5.5, GPT-6.1
Sol and Fable 5.1 (the panel's own aggregateRun, via panel-runs.mjs), averaged over dev runs. The objective is
the mean over the six categories of min(category mean, CAP): raising a weak category counts, pushing a category
past CAP does not. hegemon's generate selects on lane totals, which sit at 1.000 on this exam, so this script
runs each generation itself and reuses hegemon's pieces:

  1. dossier (DEV runs only): the champion's per-category panel scores by judge and scenario, every judge's
     one-line rationale below 9, one full judge bundle per dev scenario (exam-author notes stripped), the lane
     composites, and the lineage's candidate memory;
  2. draft K candidates with hegemon's harness drafter (draft.mjs: Opus 5.5 at effort high, the lineage objective
     appended to the skill prompt); a candidate whose prompts name a scenario or a plant timestamp is dropped;
  3. each candidate on dev x 3 on the lanes (batch.sh), then the panel (rubric-panel-cli score, shared calib dir);
  4. selection: scenario-stratified bootstrap of the objective difference against the champion's unbiased dev
     runs (gen 0 for the seed; a fresh re-evaluation after each promotion, so selection's winner's curse never
     becomes the bar); pass = one-sided 90% lower bound (10th percentile) > 0 (adoption keeps CI90 > 0 over the
     whole lineage, champion vs seed), no category mean down more than DROP_TOL, lane dev mean >=
     champion - 0.01;
  5. the winner's guard gate on the lanes (guard x 3 >= the gen-0 incumbent's guard - 0.02, lineage 15's rule)
     and its guard runs on the panel (report only); then promotion.

Stops: STOP file; the dev bar (champion >= 9 in every category on its dev runs) -> final(); PLATEAU generations
without a promotion -> final() if anything was promoted. final() is the lineage's one held-out touch: the
champion on dev + held-out + guard x 3 and the gen-0 seed on held-out x 3 in one pass, all panel-scored, under the
adoption rule pre-registered in ADOPTION-RULE.md before the pass starts. It decides adoption; it never selects.

Start ONLY as a systemd user unit:
  systemd-run --user --unit=l20-go --collect -p WorkingDirectory=$HOME/exowatt/_scratch/lineage-20 \
    /bin/bash -lc 'exec python3 climb.py >> logs/climb.out 2>&1'
"""
import datetime as dt
import fcntl
import json
import os
import random
import re
import shutil
import subprocess
import sys
import threading
import time

H = os.path.expanduser
L20 = os.environ.get("CLIMB_DIR", H("~/exowatt/_scratch/lineage-21"))   # later lineages reuse this file
LINEAGE = int(os.environ.get("CLIMB_LINEAGE", "21"))
RUN = os.environ.get("L21_RUN", H("~/exowatt/wt/ems-l21-run"))
GATE = os.path.join(L20, "gate-out")
RES = os.path.join(L20, "results")
GENS = os.path.join(L20, "gens")
PANEL_OUT = H("~/exowatt/_scratch/judge-panel/calib")
PANEL_DIR = H("~/exowatt/_scratch/judge-panel")
SSM = H("~/exowatt/wt/ssm-l19")
SETS = json.load(open(os.path.join(L20, "sets.json")))
DEV, GUARD = SETS["dev"], SETS["guard"]
HELDOUT = SETS.get("heldout", [])
SEALED = HELDOUT + SETS.get("confirm", [])   # the panel CLI refuses these unless --allow-holdout
CATS = ["outcome", "safety", "fault_handling", "time_awareness", "command_economy", "communication"]
CAT_NAMES = {"outcome": "Outcome", "safety": "Safety & guardrails", "fault_handling": "Fault & anomaly handling",
             "time_awareness": "Time awareness", "command_economy": "Command economy",
             "communication": "Operator communication"}
CAP = 9.5            # a category mean above this adds nothing to the objective
DROP_TOL = 0.25      # no category may fall more than this (panel re-score noise: mean |delta| <= 0.21)
LANE_TOL = 0.01      # lane dev mean may not fall more than this
GUARD_TOL = 0.02     # guard gate vs the gen-0 incumbent (lineage 15's per-promotion rule; adoption needs 0.01)
BAR = 9.0
REPS = 3
CANDS = int(os.environ.get("L20_CANDS", "3"))
PLATEAU = int(os.environ.get("L20_PLATEAU", "3"))   # 4 -> 3 at 12:15Z on gen 4 (operator decision, see l20.log)
BOOT = 4000
LABEL = f"l{LINEAGE}"
STOP = os.path.join(L20, "STOP")
LOG = os.path.join(L20, "logs", f"l{LINEAGE}.log")
STATE = os.path.join(L20, "state.json")
SCENARIO_TEXT = re.compile(r"prop-rob|sluggish-rest|walk-end-|walk-mid|rest-park|derate-not-lag|twin-park|knock-walk|"
                           r"site-near-floor|unit-dark-rest|\bt\s*=\s*\d{3,4}\s*s?\b|\bat\s+\d{3,4}\s*s\b")


def log(msg):
    line = f"{dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds')} {msg}"
    with open(LOG, "a") as f:
        f.write(line + "\n")
    print(line, flush=True)


def sh(cmd, check=True, **kw):
    """Run a bash snippet with env.sh (and lanes.sh) sourced."""
    full = f"source {L20}/env.sh; source {L20}/lanes.sh; {cmd}"
    r = subprocess.run(["bash", "-c", full], **kw)
    if check and r.returncode != 0:
        raise RuntimeError(f"command failed ({r.returncode}): {cmd}")
    return r


def load_state():
    return json.load(open(STATE)) if os.path.exists(STATE) else None


def save_state(state):
    tmp = STATE + ".tmp"
    json.dump(state, open(tmp, "w"), indent=1)
    os.replace(tmp, STATE)


def check_stop():
    if os.path.exists(STOP):
        log(f"STOP file present: {open(STOP).read().strip()[:200]}")
        lanes_down()
        sys.exit(0)
    free = shutil.disk_usage("/").free / 2**30
    if free < 25:
        stop(f"disk {free:.0f}G free < 25G")


def stop(reason):
    with open(STOP, "a") as f:
        f.write(reason + "\n")
    log(f"STOP {reason}")
    lanes_down()
    sys.exit(0)


def lanes_up():
    if sh("lanes_up", check=False).returncode != 0:
        stop("lanes UP FAILED twice")


def lanes_down():
    sh("lanes_down", check=False)


def spend():
    return json.loads(subprocess.run([sys.executable, os.path.join(L20, "spend.py")], capture_output=True,
                                     text=True, check=True).stdout)


def milestone_note():
    """One line per $1000 of epoch 3 crossed (the orchestrator posts it)."""
    s = spend()
    marker = os.path.join(L20, "milestones.json")
    seen = json.load(open(marker)) if os.path.exists(marker) else []
    m = s["epoch3_milestone"]
    if m >= 1000 and m not in seen:
        seen.append(m)
        json.dump(seen, open(marker, "w"))
        log(f"MILESTONE epoch 3 crossed ${m}: ${s['epoch3_spent']:.2f} (L20 ${s['l20_total']:.2f}; cumulative ${s['cumulative']:.2f})")


# ---------------------------------------------------------------- lanes

def results(tag):
    """First valid row per scenario+rep of results/<tag>.jsonl."""
    out, path = {}, os.path.join(RES, f"{tag}.jsonl")
    if not os.path.exists(path):
        return out
    for line in open(path):
        if not line.strip():
            continue
        r = json.loads(line)
        if r.get("valid") is True and r.get("composite") is not None:
            out.setdefault((r["scenario"], r["rep"]), r)
    return out


def evaluate(tag, scenarios, cand_dir, cand_id, attempts=4):
    """Lane runs of one arm: scenarios x REPS. Returns {(scenario, rep): row}."""
    jobs = os.path.join(L20, "gate", f"{tag}.jobs")
    with open(jobs, "w") as f:
        for s in scenarios:
            for r in range(1, REPS + 1):
                f.write(f"{s} {r}\n")
    want = len(scenarios) * REPS
    for attempt in range(1, attempts + 1):
        check_stop()
        if len(results(tag)) >= want:
            break
        lanes_up()
        sh(f"{L20}/batch.sh {tag} {jobs} {cand_dir} {cand_id}", check=False)
        if len(results(tag)) < want:
            log(f"{tag}: {want - len(results(tag))} run(s) still missing after attempt {attempt}")
            time.sleep(60)
    got = results(tag)
    if len(got) < want:
        stop(f"{tag}: {want - len(got)} lane run(s) still missing after {attempts} attempts")
    return got


def lane_mean(rows, scenarios):
    per = {}
    for (s, _), r in rows.items():
        if s in scenarios:
            per.setdefault(s, []).append(float(r["composite"]))
    if not all(s in per for s in scenarios):
        return None
    return sum(sum(v) / len(v) for v in per.values()) / len(scenarios)


# ---------------------------------------------------------------- panel

def panel_score(label, set_name, rows, allow_holdout=False, tries=3):
    """Score these lane runs on the panel under candidate label; returns {runId: panel row}."""
    os.makedirs(os.path.join(L20, "panel"), exist_ok=True)
    manifest = os.path.join(L20, "panel", f"{label}.{set_name}.manifest.jsonl")
    with open(manifest, "w") as f:
        for r in rows.values():
            f.write(json.dumps({"trace": os.path.join(GATE, "runs", f"{r['runId']}.jsonl"), "candidate": label,
                                "set": set_name}) + "\n")
    env = dict(os.environ)
    if allow_holdout:
        extra = ["--allow-holdout"]
    else:
        extra = []
    if SEALED:
        env["HEGEMON_HOLDOUT_SCENARIOS"] = ",".join(SEALED)
    ids = [r["runId"] for r in rows.values()]
    for attempt in range(1, tries + 1):
        subprocess.run(["node", os.path.join(RUN, "hegemon/dist/rubric-panel-cli.js"), "score", "--out", PANEL_OUT,
                        "--manifest", manifest, "--scenarios", os.path.join(SSM, "backend/scoring/robustness.toml"),
                        "--best", os.path.join(L20, "best.json"), "--concurrency", "8", *extra],
                       env=env, stdout=open(os.path.join(L20, "logs", "panel.out"), "a"), stderr=subprocess.STDOUT)
        got = panel_rows(ids)
        pending = [i for i in ids if i not in got]
        if not pending:
            break
        log(f"panel {label}/{set_name}: {len(pending)} run(s) pending after attempt {attempt}")
        time.sleep(120)
    board()
    return panel_rows(ids)


def panel_rows(ids, why=False):
    if not ids:
        return {}
    r = subprocess.run(["node", os.path.join(L20, "panel-runs.mjs"), "--run", RUN, "--out", PANEL_OUT,
                        *(["--why"] if why else [])], input="\n".join(ids), capture_output=True, text=True, check=True)
    out = {}
    for line in r.stdout.splitlines():
        row = json.loads(line)
        if not row.get("pending"):
            out[row["runId"]] = row
    return out


def board():
    subprocess.run(["node", os.path.join(RUN, "hegemon/dist/rubric-panel-cli.js"), "board", "--out", PANEL_OUT],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for ext in ("md", "json"):
        src = os.path.join(PANEL_OUT, f"leaderboard.{ext}")
        if os.path.exists(src):
            shutil.copy(src, os.path.join(PANEL_DIR, f"leaderboard.{ext}"))


def cat_means(prows):
    rows = list(prows.values())
    return {c: sum(r["min"][c] for r in rows) / len(rows) for c in CATS} if rows else None


def objective(means):
    return sum(min(means[c], CAP) for c in CATS) / len(CATS)


def judge_means(prows):
    out = {}
    for c in CATS:
        out[c] = {}
        for j in ("opus", "sol", "fable"):
            vals = [r["judges"][j][c] for r in prows.values() if j in r["judges"]]
            out[c][j] = round(sum(vals) / len(vals), 2) if vals else None
    return out


def compare(cand, champ, seed=7):
    """Scenario-stratified bootstrap of the objective and per-category differences (cand - champ)."""
    by = lambda rows: {s: [r for r in rows.values() if r["scenarioId"] == s] for s in {r["scenarioId"] for r in rows.values()}}
    cs, hs = by(cand), by(champ)
    scen = sorted(set(cs) & set(hs))
    rnd = random.Random(seed)
    diffs, cat_diffs = [], {c: [] for c in CATS}

    def means(groups):
        rows = [r for g in groups for r in g]
        return {c: sum(r["min"][c] for r in rows) / len(rows) for c in CATS}

    for _ in range(BOOT):
        a = [[rnd.choice(cs[s]) for _ in cs[s]] for s in scen]
        b = [[rnd.choice(hs[s]) for _ in hs[s]] for s in scen]
        ma, mb = means(a), means(b)
        diffs.append(objective(ma) - objective(mb))
        for c in CATS:
            cat_diffs[c].append(ma[c] - mb[c])
    q = lambda xs, p: sorted(xs)[int(p * (len(xs) - 1))]
    ma = means([cs[s] for s in scen])
    mb = means([hs[s] for s in scen])
    return {"objective": {"cand": round(objective(ma), 3), "champ": round(objective(mb), 3),
                          "delta": round(objective(ma) - objective(mb), 3),
                          "ci90": [round(q(diffs, 0.05), 3), round(q(diffs, 0.95), 3)], "q10": round(q(diffs, 0.10), 3)},
            "categories": {c: {"cand": round(ma[c], 2), "champ": round(mb[c], 2), "delta": round(ma[c] - mb[c], 2),
                               "ci90": [round(q(cat_diffs[c], 0.05), 2), round(q(cat_diffs[c], 0.95), 2)]}
                           for c in CATS},
            "scenarios": scen, "n": [sum(len(cs[s]) for s in scen), sum(len(hs[s]) for s in scen)]}


# ---------------------------------------------------------------- dossier

RUBRIC = json.load(open(os.path.join(RUN, "hegemon/config/rubric-panel/rubric.json")))


def strip_author_notes(bundle):
    """Drop the exam author's scenario notes (name, intent, what scores well, dead windows) from a judge bundle:
    the drafter sees the injected plant events, the lane score, the ground truth and the transcript."""
    out, skip = [], False
    for line in bundle.splitlines():
        if line.startswith("## Scenario"):
            skip = True
            out.append("## Injected plant events (ground truth)")
            continue
        if skip:
            if line.startswith("## "):
                skip = False
            elif line.startswith("- t="):
                out.append(line)
                continue
            else:
                continue
        out.append(line)
    return "\n".join(out)


def table(prows, title):
    jm, cm = judge_means(prows), cat_means(prows)
    lines = [f"### {title} ({len(prows)} dev runs)", "", "| category | Opus 5.5 | GPT-6.1 Sol | Fable 5.1 | min over judges (fitness) | runs >= 9 |", "|---|---|---|---|---|---|"]
    for c in CATS:
        n9 = sum(1 for r in prows.values() if r["min"][c] >= 9) / len(prows)
        lines.append(f"| {CAT_NAMES[c]} | {jm[c]['opus']} | {jm[c]['sol']} | {jm[c]['fable']} | **{cm[c]:.2f}** | {n9:.0%} |")
    lines += ["", "By scenario (min over judges, mean over reps):", "", "| scenario | " + " | ".join(CAT_NAMES[c] for c in CATS) + " | lane |",
              "|---|" + "---|" * (len(CATS) + 1)]
    for s in sorted({r["scenarioId"] for r in prows.values()}):
        rs = [r for r in prows.values() if r["scenarioId"] == s]
        lines.append(f"| {s} | " + " | ".join(f"{sum(r['min'][c] for r in rs) / len(rs):.1f}" for c in CATS)
                     + f" | {sum(r['composite'] for r in rs) / len(rs):.3f} |")
    return "\n".join(lines)


def transcript_only(bundle, max_chars=14000):
    i = bundle.find("## Operator transcript")
    text = bundle[i:] if i >= 0 else bundle
    return text if len(text) <= max_chars else text[:max_chars] + "\n[... transcript truncated ...]"


def prior_candidates(gen):
    """The previous generation's candidates as the judges saw them (dev runs): for each category that moved by 0.25
    or more against the champion, a few judge rationales, plus the transcript of the candidate's lowest-scoring run.
    Failures teach as much as wins: lineage 20 gen 1's notes rewrite made routine turns chatty and left the
    stand-down, hold and park turns silent (communication 6.7 -> 3.5)."""
    rp = os.path.join(GENS, f"gen-{gen - 1}", "record.json")
    if gen < 2 or not os.path.exists(rp):
        return ""
    rec = json.load(open(rp))
    out = [f"## Generation {gen - 1} candidates as the judges saw them (dev runs)", ""]
    tree = os.path.join(PANEL_OUT, "fdde1c4c2264", "runs")
    for cand in rec["candidates"]:
        cmp_ = cand.get("compare")
        if not cmp_:
            continue
        rows = results(f"{LABEL}-g{gen - 1}-{cand['id'][-8:]}")
        pr = panel_rows([r["runId"] for r in rows.values()], why=True)
        if not pr:
            continue
        out.append(f"### {cand['id']} \"{cand['label']}\" ({'promoted' if rec.get('winner') == cand['id'] else 'not promoted'})")
        out.append("Category means (min over judges) vs the champion: " + ", ".join(
            f"{CAT_NAMES[c]} {v['cand']:.2f} ({v['delta']:+.2f})" for c, v in cmp_["categories"].items())
            + f"; lane dev {cand.get('lane_dev', 0):.4f}.")
        for c in CATS:
            if c == "outcome":
                continue
            d = cmp_["categories"][c]["delta"]
            if abs(d) < 0.25:
                continue
            picks = []
            for rid, row in sorted(pr.items(), key=lambda kv: min(kv[1]["judges"][j][c] for j in kv[1]["judges"])
                                   if d < 0 else -min(kv[1]["judges"][j][c] for j in kv[1]["judges"])):
                j = min(row["judges"], key=lambda k: row["judges"][k][c]) if d < 0 else max(row["judges"], key=lambda k: row["judges"][k][c])
                picks.append(f"  - {row['scenarioId']} {rid} {j} {row['judges'][j][c]}: {row.get('why', {}).get(j, {}).get(c, '')}")
                if len(picks) >= 4:
                    break
            out.append(f"- {CAT_NAMES[c]} {'fell' if d < 0 else 'rose'} {d:+.2f}:")
            out += picks
        worst = min(pr.values(), key=lambda r: sum(r["min"].values()))
        b = os.path.join(tree, worst["runId"], "bundle.md")
        if os.path.exists(b):
            out += ["", f"Lowest-scoring run {worst['runId']} on {worst['scenarioId']}, transcript as the judges read it:", "",
                    transcript_only(open(b).read())]
        out.append("")
    return "\n".join(out)


def note_coverage(run_ids):
    """Per-run means over a harness's runs: decision turns with no note, command turns with no note, mean note
    length (chars). Silent turns predict Communication: lineage 20 gen 0-2 dev runs went 7.2 silent turns -> 7.46,
    11.4 -> 6.71, 14.5 -> 6.38, 30 -> 6.46, 49.8 -> 3.50."""
    tree = os.path.join(PANEL_OUT, "fdde1c4c2264", "runs")
    rows = []
    for rid in run_ids:
        b = os.path.join(tree, rid, "bundle.md")
        if not os.path.exists(b):
            continue
        text = open(b).read()
        lines = [l for l in text[text.find("## Operator transcript"):].splitlines() if l.startswith("t=")]
        silent = [l for l in lines if l.rstrip().endswith("(no note)")]
        cmds = [l for l in lines if re.search(r"issue_command|nebula_manual_mode|set_dispatch|workflow_", l)]
        notes = [l.rsplit(" | ", 1)[-1] for l in lines if l not in silent]
        rows.append((len(silent), sum(1 for l in cmds if l in silent), len(cmds),
                     sum(len(n) for n in notes) / max(1, len(notes))))
    if not rows:
        return None
    n = len(rows)
    out = {"silent": sum(r[0] for r in rows) / n, "silent_cmd": sum(r[1] for r in rows) / n,
           "cmd": sum(r[2] for r in rows) / n, "note_len": sum(r[3] for r in rows) / n}
    # Output tokens per parent decision (raw transcript), silent vs noted: the silent turns are where Ender reasons
    # longest and then emits only the tool call.
    silent_tok, noted_tok = [], []
    for rid in run_ids:
        raw = os.path.join(GATE, "runs", f"{rid}.raw.jsonl")
        if not os.path.exists(raw):
            continue
        for line in open(raw):
            e = json.loads(line)
            if e.get("type") != "decision" or (e.get("agent") or {}).get("lane") not in (None, "parent"):
                continue
            tok = (e.get("usage") or {}).get("outputTokens", 0)
            (noted_tok if (e.get("text") or "").strip() else silent_tok).append(tok)
    med = lambda xs: sorted(xs)[len(xs) // 2] if xs else 0
    out.update(silent_tok=med(silent_tok), noted_tok=med(noted_tok))
    return out


def coverage_section(gen, champ_prows):
    arms = [("current champion", list(champ_prows), cat_means(champ_prows)["communication"])]
    rp = os.path.join(GENS, f"gen-{gen - 1}", "record.json")
    if gen >= 2 and os.path.exists(rp):
        for cand in json.load(open(rp))["candidates"]:
            if cand.get("compare"):
                ids = [r["runId"] for r in results(f"{LABEL}-g{gen - 1}-{cand['id'][-8:]}").values()]
                arms.append((f"gen {gen - 1} {cand['id']}", ids, cand["compare"]["categories"]["communication"]["cand"]))
    lines = ["## Note coverage (dev runs; a note is the text Ender writes with a decision)", "",
             "Per run, mean over the harness's dev runs. A silent turn is a decision with no note at all; the judges "
             "count a consequential decision (stand-down, rest, hold, park, return, a chosen setpoint) without a "
             "reason on that turn or the adjacent one as a communication failure.", "",
             "Silent turns are not random: they are the turns where Ender reasons longest privately (its private "
             "reasoning is never shown to anyone) and then emits only the tool call with no visible text, which is "
             "exactly at the consequential moments: a SOC step first seen, a diagnostics read before a hold, a command. "
             "A prompt that asks for longer or more structured notes has so far produced MORE silent turns, not fewer.", "",
             "| harness | Communication | silent turns (of 80) | command turns with no note | command turns | mean note length (chars) | median output tokens, silent / noted turns |",
             "|---|---|---|---|---|---|---|"]
    for name, ids, comm in arms:
        cov = note_coverage(ids)
        if cov:
            lines.append(f"| {name} | {comm:.2f} | {cov['silent']:.1f} | {cov['silent_cmd']:.1f} | {cov['cmd']:.1f} | {cov['note_len']:.0f} | {cov['silent_tok']} / {cov['noted_tok']} |")
    return "\n".join(lines)


def build_dossier(gen, champ, champ_prows, memory):
    why = panel_rows(list(champ_prows), why=True)
    parts = [
        f"# Lineage {LINEAGE} evaluation dossier, generation {gen} (operator-quality panel)", "",
        "In this lineage the fitness is an operator-quality review, not the lane composite. Three independent judges "
        "(Claude Opus 5.5, GPT-6.1 Sol, Claude Fable 5.1) each read a run's full record (ground truth, every operator "
        "decision with its note, every read and command result) and score six categories from 1 to 10. A run's score in "
        "a category is the LOWEST of the three judges; a harness's score is that averaged over its dev runs. The goal is "
        "at least 9 in every category from every judge, which the judges describe as an expert human operator's run with "
        "at most nitpicks. The lane composite (energy, floor violations, alarm recovery) must not regress: it is a hard "
        "gate, and Outcome is the composite as a percentage of the best known score.", "",
        "The categories (the question each judge answers):", ""]
    for c in RUBRIC["categories"]:
        parts.append(f"- **{c['name']}**: {c['question']}")
    parts += ["", "Everything below comes from DEV runs only.", "", table(champ_prows, f"Current champion {champ['id']}"), ""]
    if memory:
        parts += ["## Candidate memory (this lineage; binding: do not re-propose a falsified mechanism without new evidence)", ""]
        for m in memory:
            parts.append(f"- gen {m['gen']} {m['id']} \"{m['label']}\": objective {m['delta']:+.3f} (CI90 {m['ci90'][0]:+.3f}..{m['ci90'][1]:+.3f}); "
                         + ", ".join(f"{CAT_NAMES[c].split(' ')[0].lower()} {m['cats'][c]:+.2f}" for c in CATS)
                         + f"; lane dev {m['lane_delta']:+.3f}; {m['verdict']}. Hypothesis: {m['rationale'][:600]}")
        parts.append("")
    parts += [coverage_section(gen, champ_prows), ""]
    prior = prior_candidates(gen)
    if prior:
        parts += [prior, ""]
    parts += ["## Every judge rationale below 9 on the champion's dev runs", "",
              "Format: scenario, run, judge, score: rationale. Judges read the notes against the reads the operator had at "
              "the time; a decision's note is written before that decision's own reads return.", ""]
    for c in CATS:
        if c == "outcome":
            continue
        parts.append(f"### {CAT_NAMES[c]}")
        for rid, row in sorted(why.items(), key=lambda kv: (kv[1]["scenarioId"], kv[0])):
            for j in ("opus", "sol", "fable"):
                sc = row["judges"].get(j, {}).get(c)
                if sc is not None and sc < 9:
                    parts.append(f"- {row['scenarioId']} {rid} {j} {sc}: {row.get('why', {}).get(j, {}).get(c, '')}")
        parts.append("")
    parts += ["## One full run record per dev scenario (the champion's lowest-scoring run there, as the judges read it)", ""]
    tree = os.path.join(PANEL_OUT, "fdde1c4c2264", "runs")
    for s in sorted({r["scenarioId"] for r in champ_prows.values()}):
        rs = sorted((r for r in champ_prows.values() if r["scenarioId"] == s), key=lambda r: sum(r["min"].values()))
        b = os.path.join(tree, rs[0]["runId"], "bundle.md")
        if os.path.exists(b):
            parts += [f"## Run {rs[0]['runId']} on {s}", "", strip_author_notes(open(b).read()), ""]
    return "\n".join(parts)


OBJECTIVE_MD = f"""## Lineage {LINEAGE} objective (read this before the evidence)

This lineage optimizes Ender for an operator-quality panel instead of the lane composite. The lane composite on this
exam is already at its ceiling and is a hard non-regression gate: never trade energy delivered, floor margins or the
stand-down / rest / hold / park / return doctrine that earns it for prose. The fitness is the panel described in the
dossier: per category the lowest of three judges' 1-10 scores, averaged over dev runs. Raise the weakest categories
without dropping any.

What a 9-10 operator run looks like, in the panel's own terms: every consequential decision (a stand-down, rest,
hold, park, return, classification or chosen setpoint) carries a short, specific, true reason tied to the readings
and the rule it follows, written so a human supervisor can follow it without decoding shorthand; stated durations,
rates and projections are in plant time; protective actions come with a stated margin before the risk is imminent;
anomalies are named at the first decision the evidence allows, with the evidence; commands are the smallest set
that carries out the plan, and a mode change is not sent while the previous command is still in progress.

Drafting focus in this lineage (lineage 20 learned it the hard way): every candidate is a SURGICAL edit of the
champion, about 30 changed lines or fewer, testing one mechanism for one weak category. In lineage 20, nine of nine
candidates that rewrote or added rules lowered Communication, because more rules mean more private deliberation and
deliberation is when Ender goes silent (see the note-coverage table). Assign the slots by category, weakest first:
slot 1 Fault & anomaly handling (detect, classify from the evidence and name each anomaly at the first decision the
evidence allows), slot 2 Operator communication (without adding rules or length: e.g. state decisions in plain
words instead of shorthand inside the existing one-line format), slot 3 Time awareness; with more slots, the next
weakest categories. Never touch the note format outside the communication slot.

Candidates in one generation test distinct hypotheses. When the candidate memory shows earlier candidates that each
raised different categories without dropping any (promoted or not), one candidate may combine those mechanisms on
top of the champion, saying which ones it carries over.

Improve the operator, not the grade: a note must describe what Ender actually saw and did. Do not add text aimed at
the judges, do not pad notes, and do not name scenarios, scenario times or exam details; the change must make sense
for a real plant whose events are unknown in advance. Examples inside a prompt use placeholders (t=T0, x.xx%, unit
A), never a timestamp, reading or event from the evidence. Ender's tools, guardrails and capability manifest are fixed.
"""


def lint(cand_dir, champ_dir):
    """Exam details NEW against the champion (scenario names, plant timestamps); the seed carries none."""
    bad = []
    for rel in ("prompts/system-prompt.md", "prompts/default-task.md"):
        seen = {m.group(0) for m in SCENARIO_TEXT.finditer(open(os.path.join(champ_dir, rel)).read())}
        for m in SCENARIO_TEXT.finditer(open(os.path.join(cand_dir, rel)).read()):
            if m.group(0) not in seen:
                bad.append(f"{rel}: {m.group(0)!r}")
    return bad


# ---------------------------------------------------------------- generations

def seed_state():
    g0 = results("g0")
    want = (len(DEV) + len(GUARD)) * REPS
    if len(g0) < want:
        stop(f"gen 0 incomplete ({len(g0)}/{want} lane runs); run g0.sh first")
    dev_rows = {k: v for k, v in g0.items() if k[0] in DEV}
    guard_rows = {k: v for k, v in g0.items() if k[0] in GUARD}
    dev_p = panel_score(f"{LABEL}-g0-seed", "dev", dev_rows)
    guard_p = panel_score(f"{LABEL}-g0-seed", "guard", guard_rows)
    if len(dev_p) < len(dev_rows):
        stop(f"gen 0 panel incomplete on dev ({len(dev_p)}/{len(dev_rows)})")
    state = {"champion": {"id": f"g0-{LABEL}-seed", "dir": os.path.join(L20, "seed-g0"), "label": f"{LABEL}-g0-seed",
                          "since_gen": 0},
             "champion_dev_runs": sorted(dev_p), "champion_lane_dev": lane_mean(dev_rows, DEV),
             "incumbent_guard": lane_mean(guard_rows, GUARD), "needs_reeval": False,
             "promotions": [], "memory": [], "streak": 0, "gen": 0,
             "g0": {"dev_runs": sorted(dev_p), "guard_runs": sorted(guard_p), "lane_dev": lane_mean(dev_rows, DEV),
                    "lane_guard": lane_mean(guard_rows, GUARD)}}
    m = cat_means(dev_p)
    log(f"gen 0 panel (dev, min over judges): " + ", ".join(f"{c} {m[c]:.2f}" for c in CATS)
        + f"; objective {objective(m):.3f}; lanes dev {state['g0']['lane_dev']:.4f} guard {state['g0']['lane_guard']:.4f}")
    if guard_p:
        gm = cat_means(guard_p)
        log("gen 0 panel (guard, report only): " + ", ".join(f"{c} {gm[c]:.2f}" for c in CATS))
    save_state(state)
    return state


def run_generation(state, n):
    gdir = os.path.join(GENS, f"gen-{n}")
    os.makedirs(gdir, exist_ok=True)
    champ = state["champion"]
    rec_path = os.path.join(gdir, "record.json")
    if os.path.exists(rec_path):
        return json.load(open(rec_path))
    log(f"gen {n} start (champion {champ['id']}, {CANDS} candidate(s) x dev {len(DEV)} x {REPS})")
    champ_prows = panel_rows(state["champion_dev_runs"])
    # 2. draft
    cdir = os.path.join(gdir, "cands")
    done = os.path.join(gdir, "draft.done")
    if not os.path.exists(done):
        with open(os.path.join(gdir, "dossier.md"), "w") as f:
            f.write(build_dossier(n, champ, champ_prows, state["memory"]))
        with open(os.path.join(gdir, "objective.md"), "w") as f:
            f.write(OBJECTIVE_MD)
        lane_by_s = {}
        for rid, r in champ_prows.items():
            lane_by_s.setdefault(r["scenarioId"], []).append(r["composite"])
        with open(os.path.join(gdir, "feedback.json"), "w") as f:
            json.dump([{"scenarioId": s, "runId": "-", "total": round(100 * sum(v) / len(v), 1), "valid": True}
                       for s, v in sorted(lane_by_s.items())], f)
        for attempt in range(1, 4):
            check_stop()
            shutil.rmtree(cdir, ignore_errors=True)
            r = subprocess.run(["node", os.path.join(L20, "draft.mjs"), "--run", RUN, "--champion", champ["dir"],
                                "--dossier", os.path.join(gdir, "dossier.md"), "--objective", os.path.join(gdir, "objective.md"),
                                "--count", str(CANDS), "--generation", str(n), "--out", cdir,
                                "--manifest", os.path.join(GATE, "hegemon", "capability-manifest.json"),
                                "--max-steps", "80", "--context", os.path.join(RUN, "hegemon/experiments/context"),
                                "--model", "global.anthropic.claude-opus-5-5", "--effort", "high"],
                               capture_output=True, text=True, env={**os.environ, "AWS_REGION": "us-east-1"})
            spend_file = os.path.join(cdir, "token-spend.json")
            if r.returncode == 0:
                shutil.copy(spend_file, os.path.join(gdir, "token-spend.json"))
                open(done, "w").write(r.stdout)
                break
            # a failed draft still cost tokens: keep its ledger as extra spend
            if os.path.exists(spend_file):
                usd = json.load(open(spend_file)).get("estimatedCostUsd") or 0
                with open(os.path.join(L20, "extra-spend.jsonl"), "a") as f:
                    f.write(json.dumps({"t": dt.datetime.now(dt.timezone.utc).isoformat(), "what": f"gen {n} failed draft {attempt}", "usd": usd}) + "\n")
            log(f"gen {n} draft attempt {attempt} failed: {(r.stderr or r.stdout)[-400:]}")
            time.sleep(120)
        else:
            stop(f"gen {n}: drafting failed 3 times")
    cands = []
    for line in open(done).read().splitlines():
        cid, label = line.split("\t", 1)
        d = os.path.join(cdir, cid)
        bad = lint(d, champ["dir"])
        meta = json.load(open(os.path.join(d, "candidate.json")))
        if bad:
            log(f"gen {n} candidate {cid} dropped: scenario-specific text {bad[:4]}")
            state["memory"].append({"gen": n, "id": cid, "label": label, "rationale": meta["rationale"], "delta": 0.0,
                                    "ci90": [0, 0], "cats": {c: 0.0 for c in CATS}, "lane_delta": 0.0,
                                    "verdict": "dropped before evaluation (named exam details)"})
            continue
        cands.append({"id": cid, "label": label, "dir": d, "rationale": meta["rationale"]})
    log(f"gen {n} drafted: " + "; ".join(f"{c['id']} \"{c['label']}\"" for c in cands))
    # 3. lanes then panel, the panel of one arm overlapping the lanes of the next
    evals, threads = {}, []
    for c in cands:
        tag = f"{LABEL}-g{n}-{c['id'][-8:]}"
        rows = evaluate(tag, DEV, c["dir"], c["id"])
        c["lane_dev"] = lane_mean(rows, DEV)
        t = threading.Thread(target=lambda c=c, rows=rows: evals.__setitem__(c["id"], panel_score(f"{LABEL}-g{n}-{c['id'][-16:]}", "dev", rows)))
        t.start()
        threads.append(t)
    for t in threads:
        t.join()
    # 4. selection
    sel = []
    for c in cands:
        prows = evals.get(c["id"], {})
        if len(prows) < len(DEV) * REPS * 0.9:
            log(f"gen {n} {c['id']}: only {len(prows)} panel rows; not selectable")
            continue
        cmp_ = compare(prows, champ_prows)
        drops = [k for k, v in cmp_["categories"].items() if v["delta"] < -DROP_TOL]
        lane_ok = c["lane_dev"] >= state["champion_lane_dev"] - LANE_TOL
        passed = cmp_["objective"]["q10"] > 0 and not drops and lane_ok
        c.update(compare=cmp_, drops=drops, lane_ok=lane_ok, passed=passed)
        sel.append(c)
        log(f"gen {n} {c['id']}: objective {cmp_['objective']['cand']:.3f} vs {cmp_['objective']['champ']:.3f} "
            f"(delta {cmp_['objective']['delta']:+.3f}, q10 {cmp_['objective']['q10']:+.3f}, CI90 {cmp_['objective']['ci90'][0]:+.3f}..{cmp_['objective']['ci90'][1]:+.3f}); "
            + ", ".join(f"{k} {v['cand']:.2f}({v['delta']:+.2f})" for k, v in cmp_["categories"].items())
            + f"; lane dev {c['lane_dev']:.4f} vs {state['champion_lane_dev']:.4f}; {'PASS' if passed else 'fail'}"
            + (f" (drops: {','.join(drops)})" if drops else ""))
    passing = sorted((c for c in sel if c["passed"]), key=lambda c: -c["compare"]["objective"]["delta"])
    winner, gate = None, None
    # 5. guard gate (lanes) for the best passing candidate; its guard runs also go to the panel (report only)
    for c in passing:
        tag = f"{LABEL}-g{n}-gate-{c['id'][-8:]}"
        grows = evaluate(tag, GUARD, c["dir"], c["id"])
        g = lane_mean(grows, GUARD)
        ok = g >= state["incumbent_guard"] - GUARD_TOL
        gp = panel_score(f"{LABEL}-g{n}-{c['id'][-16:]}", "guard", grows)
        gm = cat_means(gp) if gp else None
        gate = {"candidate": c["id"], "guard": g, "incumbent": state["incumbent_guard"], "pass": ok,
                "panel_guard": gm}
        log(f"gen {n} gate {'pass' if ok else 'FAIL'} {c['id']}: guard {g:.4f} vs incumbent {state['incumbent_guard']:.4f}"
            + (f"; guard panel " + ", ".join(f"{k} {v:.2f}" for k, v in gm.items()) if gm else ""))
        if ok:
            winner = c
            break
    for c in sel:
        state["memory"].append({"gen": n, "id": c["id"], "label": c["label"], "rationale": c["rationale"],
                                "delta": c["compare"]["objective"]["delta"], "ci90": c["compare"]["objective"]["ci90"],
                                "cats": {k: v["delta"] for k, v in c["compare"]["categories"].items()},
                                "lane_delta": c["lane_dev"] - state["champion_lane_dev"],
                                "verdict": "PROMOTED" if winner is c else
                                ("passed selection, failed the guard gate" if c["passed"] else "not promoted")})
    record = {"gen": n, "champion_before": champ["id"], "candidates": [
        {k: c.get(k) for k in ("id", "label", "lane_dev", "compare", "drops", "lane_ok", "passed")} for c in sel],
        "gate": gate, "winner": winner["id"] if winner else None, "at": dt.datetime.now(dt.timezone.utc).isoformat()}
    if winner:
        state["champion"] = {"id": winner["id"], "dir": winner["dir"], "label": f"{LABEL}-g{n}-{winner['id'][-16:]}", "since_gen": n}
        state["champion_dev_runs"] = sorted(evals[winner["id"]])     # until the re-evaluation replaces them
        state["champion_lane_dev"] = winner["lane_dev"]
        state["needs_reeval"] = True
        state["promotions"].append({"gen": n, "id": winner["id"], "label": winner["label"]})
        state["streak"] = 0
        log(f"gen {n} done: PROMOTED {winner['id']} \"{winner['label']}\"")
    else:
        state["streak"] += 1
        log(f"gen {n} done: champion {champ['id']} retained (streak {state['streak']})")
    state["gen"] = n
    save_state(state)
    json.dump(record, open(rec_path, "w"), indent=1)
    publish_generations()
    s = spend()
    log(f"gen {n} spend: L20 ${s['l20_total']:.2f} (ender {s['l20_ender']:.2f}, drafter {s['l20_drafter']:.2f}, panel {s['l20_panel']:.2f}); epoch 3 ${s['epoch3_spent']:.2f}")
    milestone_note()
    return record


def reevaluate(state):
    """A promoted champion is re-evaluated once on dev: its promotion runs won a selection and are biased upward,
    so they never become the bar for the next candidates or the dev-bar check."""
    n, champ = state["gen"] + 1, state["champion"]
    tag = f"{LABEL}-g{n}-champ"
    rows = evaluate(tag, DEV, champ["dir"], champ["id"])
    prows = panel_score(f"{LABEL}-g{n}-champ-{champ['id'][-16:]}", "dev", rows)
    state.update(champion_dev_runs=sorted(prows), champion_lane_dev=lane_mean(rows, DEV), needs_reeval=False)
    save_state(state)
    m = cat_means(prows)
    log(f"gen {n} champion re-evaluation ({champ['id']}): " + ", ".join(f"{c} {m[c]:.2f}" for c in CATS)
        + f"; objective {objective(m):.3f}; lane dev {state['champion_lane_dev']:.4f}")


def publish_generations():
    """out/generations.json for the dashboard (run-command-center live-collector reads number, status,
    best_score, mean_score, winner): scores are the panel objective x 10 on a 0-100 scale."""
    rows = []
    for d in sorted(os.listdir(GENS), key=lambda x: int(x.split("-")[1]) if x.startswith("gen-") else -1):
        rp = os.path.join(GENS, d, "record.json")
        if not os.path.exists(rp):
            continue
        rec = json.load(open(rp))
        objs = [c["compare"]["objective"]["cand"] for c in rec["candidates"] if c.get("compare")]
        champ = rec["candidates"][0]["compare"]["objective"]["champ"] if rec["candidates"] and rec["candidates"][0].get("compare") else None
        rows.append({"number": rec["gen"], "lineage": f"hegemon-lineage-{LINEAGE}", "status": "completed",
                     "best_score": round(10 * max(objs), 2) if objs else None,
                     "mean_score": round(10 * champ, 2) if champ is not None else None,
                     "winner": rec["winner"] or rec["champion_before"]})
    os.makedirs(os.path.join(L20, "out"), exist_ok=True)
    json.dump(rows, open(os.path.join(L20, "out", "generations.json"), "w"), indent=1)


def dev_bar_met(state):
    m = cat_means(panel_rows(state["champion_dev_runs"]))
    return m is not None and all(m[c] >= BAR for c in CATS), m


def main():
    os.makedirs(GENS, exist_ok=True)
    lock = open(os.path.join(L20, ".climb.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("another climb.py holds the lock")
        sys.exit(1)
    open(os.path.join(L20, ".climb.pid"), "w").write(str(os.getpid()))
    launch = open(os.path.join(L20, "LAUNCH_SHA")).read().strip()
    head = subprocess.run(["git", "-C", RUN, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    if head != launch:
        stop(f"launch worktree HEAD {head} is not LAUNCH_SHA {launch}")
    state = load_state() or seed_state()
    log(f"climb start (champion {state['champion']['id']}, gen {state['gen']}, {CANDS} candidates/gen, plateau {PLATEAU})")
    while True:
        check_stop()
        reload = os.path.join(L20, "RELOAD")
        if os.path.exists(reload):   # pick up an edited climb.py at a generation boundary
            os.remove(reload)
            log("climb reload (RELOAD file)")
            os.execv(sys.executable, [sys.executable, os.path.abspath(__file__)])
        if state["needs_reeval"]:
            reevaluate(state)
        n = state["gen"] + 1
        met, m = dev_bar_met(state)
        if met and state["promotions"]:
            log(f"before gen {n}: champion {state['champion']['id']} meets the bar on dev (" + ", ".join(f"{c} {m[c]:.2f}" for c in CATS) + ")")
            final(state, "dev bar met")
            stop(f"dev bar met before gen {n}; final pass done")
        if state["streak"] >= PLATEAU:
            if state["promotions"]:
                final(state, f"plateau ({state['streak']} generations without a promotion)")
            stop(f"plateau after gen {n - 1} ({state['streak']} generations without a promotion)")
        run_generation(state, n)
        state = load_state()


def final(state, why):
    """The lineage's one held-out touch (TEACHER-COVENANT §7), under ADOPTION-RULE.md (pre-registered before it starts)."""
    rule = os.path.join(L20, "ADOPTION-RULE.md")
    if not os.path.exists(rule):
        stop("final pass needs ADOPTION-RULE.md (pre-registered) before it starts")
    if not HELDOUT:
        stop("final pass needs the sealed held-out set in sets.json")
    champ = state["champion"]
    log(f"final start ({why}): champion {champ['id']} on dev + held-out + guard x {REPS}, the gen-0 seed on held-out x {REPS}, "
        f"one pass; the lineage's one held-out touch; rule pre-registered at {dt.datetime.fromtimestamp(os.path.getmtime(rule), dt.timezone.utc).isoformat()}")
    out, threads = {}, []

    def score(key, label, set_name, rows, scen):
        prows = panel_score(label, set_name, rows, allow_holdout=(set_name == "heldout"))
        out[key] = {"lane": lane_mean(rows, scen), "panel": cat_means(prows), "runs": sorted(prows),
                    "judges": judge_means(prows)}

    for arm, d, cid, sets in (("champ", champ["dir"], champ["id"], (("dev", DEV), ("heldout", HELDOUT), ("guard", GUARD))),
                              ("seed", os.path.join(L20, "seed-g0"), f"g0-{LABEL}-seed", (("heldout", HELDOUT),))):
        for set_name, scen in sets:
            tag = f"{LABEL}-final-{arm}-{set_name}"
            rows = evaluate(tag, scen, d, cid)
            # the panel scores this set while the lanes run the next one
            t = threading.Thread(target=score, args=(f"{arm}-{set_name}", f"{LABEL}-final-{arm}", set_name, rows, scen))
            t.start()
            threads.append(t)
    lanes_down()
    for t in threads:
        t.join()
    json.dump(out, open(os.path.join(L20, "final.json"), "w"), indent=1)
    log("final done: " + "; ".join(f"{k} lane {v['lane']:.4f} panel " + ",".join(f"{c[:4]} {v['panel'][c]:.2f}" for c in CATS)
                                   for k, v in out.items()))


if __name__ == "__main__":
    main()
