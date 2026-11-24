#!/usr/bin/env python3
"""Same-CLI fake of arch-bench `python3 -m learning.arch.poc.receval` (packs/recovery/CONTRACT.md). Standard library only.

No ssh, no boxes, no model. A deterministic outcome per (candidate sha, condition, seed): the cell's chances (triggered,
fixed, false fixed, harm, invalid) come from the cell alone (common random numbers, so arms pair cleanly); the
candidate sets the fix rate (system.md with FAKE_BETTER ~0.9, FAKE_WORSE ~0.5, else ~0.75) and the cost noise.
"""

import argparse
import hashlib
import json
import os
import sys

FILES = ["system.md", "tools.json", "notes.json", "config.json"]
TOOLS = ["look_top", "pick", "look_wrist", "put_down", "park", "look_top", "done"]


def u(*parts):
    return int(hashlib.sha256("|".join(map(str, parts)).encode()).hexdigest()[:12], 16) / 16 ** 12


def candidate_sha(d):
    h = hashlib.sha256()
    for name in FILES:
        p = os.path.join(d, name)
        h.update(name.encode() + b"\0" + (open(p, "rb").read() if os.path.exists(p) else b"(missing)") + b"\0")
    return h.hexdigest()


def family(row):
    if len(row) < 3:
        return "passed"
    return "other" if str(row[2]).startswith("other") else row[2]


def write_json(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w") as f:
        json.dump(value, f, indent=1)
    os.replace(path + ".tmp", path)


def cell(sha, text, row, arm_dir):
    cond, seed, fam = row[0], row[1], family(row)
    rate = 0.9 if "FAKE_BETTER" in text else 0.5 if "FAKE_WORSE" in text else 0.75
    ff_rate = 0.15 if "FAKE_WORSE" in text else 0.03
    valid = u("valid", cond, seed) >= 0.01
    triggered = valid and u("trig", cond, seed) < (0.03 if fam == "passed" else 0.65)
    fixed = triggered and u("fix", cond, seed) < rate
    false_fixed = triggered and not fixed and u("ff", cond, seed) < ff_rate
    success = valid and (not triggered or fixed)
    over_bar = triggered and not success and u("harm", cond, seed) < 0.02
    moves = 2 + int(u("moves", sha, cond, seed) * 22) if triggered else 0
    calls = moves + 2 if triggered else 0
    recs, files = [], []
    if triggered:
        status = "fixed" if fixed or false_fixed else ("budget" if u("st", cond, seed) < 0.3 else "give_up")
        failure = {"no_arm": "no arm reaches both the pick and a free place spot",
                   "walls": "no collision-free grasp with both fingers clear of the fixture walls",
                   "pregrasp": "pre-grasp unreachable", "no_ball": "no ball found"}.get(fam, "placement not verified")
        recs.append({"status": status, "moves": moves, "calls": calls, "sim_s": round(30.0 * moves, 1),
                     "handback_by": "agent + Jev" if status == "fixed" else "agent", "reason": f"fake {status}",
                     "failure": failure})
        rel = os.path.join("boxes", "fake", cond.replace(":", "_"), f"s{seed}", "recovery", "01", "moves.json")
        log = [{"n": 0, "tool": "(trigger)", "ok": True,
                "text": f"The routine stopped without success. Its own failure: {failure}.\n\nWhat the pole camera sees: the ball "
                        + ("on the bench" if fam != "no_ball" else "nowhere") + ", fake frame " + "y" * 200}]
        log += [{"n": i + 1, "tool": TOOLS[i % len(TOOLS)], "args": {"arm": "left"}, "ok": u("ok", sha, cond, seed, i) > 0.2,
                 "text": f"fake reply {i + 1} " + "x" * 300} for i in range(min(moves, 8))]
        write_json(os.path.join(arm_dir, rel), {"summary": recs[0], "moves": log})
        files.append(rel)
    return {"condition": cond, "seed": seed, "family": fam, "valid": valid,
            "invalid_reason": None if valid else "fake fail-open error", "success": success, "triggered": triggered,
            "recoveries": recs, "false_fixed": false_fixed,
            "harm": {"dish_mm": 0.0, "boat_mm": 0.0, "ball_off_bench": over_bar, "over_bar": over_bar},
            "referee": {"failure_mode": None if success else ("ball_on_floor" if over_bar else "ball_not_in_boat"),
                        "ball_start": ("bench" if fam != "no_ball" else "floor") if triggered else None,
                        "ball_end": "boat" if success else ("floor" if over_bar else "bench")},
            "agent_loss": false_fixed or over_bar, "calls": calls, "tokens": calls * 9000, "wall_s": 300.0 + 40.0 * moves,
            "box": "fake", "moves_files": files}


def run(a):
    arm_dir = os.path.join(a.out, a.tag)
    if os.path.exists(os.path.join(arm_dir, "scores.json")):
        print(f"{a.tag}: complete")
        return
    rows = json.load(open(a.cells))
    sha = candidate_sha(a.candidate) if a.arm == "agent" else "base"
    text = open(os.path.join(a.candidate, "system.md")).read() if a.arm == "agent" else ""
    cells = [cell(sha, text, row, arm_dir) for row in rows]
    v = [c for c in cells if c["valid"]]
    totals = {"cells": len(cells), "valid": len(v), "success": sum(c["success"] for c in v),
              "triggered": sum(c["triggered"] for c in v),
              "fixed": sum(1 for c in v if c["recoveries"] and c["recoveries"][-1]["status"] == "fixed"),
              "false_fixed": sum(c["false_fixed"] for c in v), "agent_loss": sum(c["agent_loss"] for c in v),
              "calls": sum(c["calls"] for c in v), "tokens": sum(c["tokens"] for c in v),
              "wall_h": round(sum(c["wall_s"] for c in v) / 3600, 2)}
    harness = json.load(open(a.harness)) if a.harness and os.path.exists(a.harness) else {}
    write_json(os.path.join(arm_dir, "scores.json"), {"tag": a.tag, "arm": a.arm, "candidate_sha": sha, "harness": harness,
                                                     "fake": True, "cells": cells, "totals": totals})
    print(f"{a.tag}: {totals['success']}/{totals['valid']} success, {totals['triggered']} triggered (fake)")


def main():
    p = argparse.ArgumentParser(prog="receval (fake)")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    for k in ("cells", "candidate", "tag", "out", "boxes", "harness"):
        r.add_argument(f"--{k}", required=k != "candidate")
    r.add_argument("--arm", choices=["agent", "base"], required=True)
    s = sub.add_parser("status")
    s.add_argument("--out", required=True)
    s.add_argument("--tag")
    a = p.parse_args()
    if a.cmd == "run":
        if a.arm == "agent" and not a.candidate:
            sys.exit("--candidate is required for --arm agent")
        run(a)
    else:
        tags = [a.tag] if a.tag else sorted(os.listdir(a.out))
        for t in tags:
            print(t, "complete" if os.path.exists(os.path.join(a.out, t, "scores.json")) else "incomplete")


if __name__ == "__main__":
    main()
