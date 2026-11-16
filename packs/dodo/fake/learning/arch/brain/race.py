"""Fake race.py: the same CLI as physical-ai-lab learning/arch/brain/race.py (bench / rows / dossier), no box, no GPU.

A cell succeeds when u(cell) < p: u is fixed per cell (so arms are paired) and p comes from the tree's policy.py retry
budget, p = 0.5 + 0.15 (MAX_LOOKS - 3) - 0.15 (3 - MAX_PICKS), clipped to [0.05, 0.95]; u > 0.99 = an invalid row.
A run lives next to --out (<out>.run/cells.json). Same split and seed rules as the real CLI.
"""
import argparse
import hashlib
import json
import re
from pathlib import Path

V1 = ("nudge_ball", "nudge_boat", "pose_far", "distractors_near", "light_change", "camera_noise", "camera_dropout",
      "different_ball", "friction_low", "cart_offset", "obstacle_mid_reach")
V2 = ("camera_dropouts", "cart_parked_badly", "hand_block_path", "hand_steal_relocate", "light_flicker", "missing_object",
      "pose_far", "stall_long", "stall_short")
CONDITIONS = ("nominal", *V1, *(f"v2:{c}" for c in V2))
SPLITS = {"dev": (940000, (0, 1, 2, 3)), "guard": (940000, (4, 5)), "val": (930000, (0, 1, 2, 3, 4))}


def suite_of(c):
    return "nominal" if c == "nominal" else ("chaos_v2" if c.startswith("v2") else "chaos_v1")


def cells(split, final):
    if split == "val" and not final:
        raise SystemExit("val is the held-out final: it runs only with --final")
    base, offs = SPLITS[split]
    return [(c, base + o) for o in offs for c in CONDITIONS]


def u(cid):
    return int(hashlib.sha256(cid.encode()).hexdigest()[:8], 16) / 2 ** 32


def brain_dir(tree):
    b = tree / "learning/arch/brain"
    return b if b.is_dir() else tree


def p_of(brain):
    m = re.search(r"^MAX_PICKS, MAX_LOOKS = (\d+), (\d+)", (brain / "policy.py").read_text(), re.M)
    picks, looks = (int(m[1]), int(m[2])) if m else (3, 3)
    return min(0.95, max(0.05, 0.5 + 0.15 * (looks - 3) - 0.15 * (3 - picks)))


def summary(rows, **meta):
    return {"cells": rows, "_meta": {**meta, "n": len(rows), "valid": sum(r["valid"] for r in rows), "success": sum(r["success"] for r in rows)}}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["bench", "rows", "dossier"])
    ap.add_argument("--tree")
    ap.add_argument("--split", choices=list(SPLITS))
    ap.add_argument("--tag")
    ap.add_argument("--out", required=True)
    ap.add_argument("--run", action="append", default=[])
    ap.add_argument("--lanes", type=int, default=6)
    ap.add_argument("--box", default="arch-bench-hg")
    ap.add_argument("--final", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    if a.cmd == "dossier":
        out = Path(a.out)
        out.mkdir(parents=True, exist_ok=True)
        idx = ["| cell | referee | failure_mode |", "|---|---|---|"]
        for r in json.loads((Path(a.run[0]) / "cells.json").read_text()):
            if r["seed"] not in (940000, 940001, 940002, 940003) or not r["valid"]:
                continue
            idx.append(f"| {r['id']} | {'success' if r['success'] else 'FAIL'} | {r['failure_mode'] or '-'} |")
            (out / f"{r['suite']}__{r['condition'].replace(':', '_')}__{r['seed']}.md").write_text(
                f"# {r['id']}: referee {'success' if r['success'] else 'FAIL'}\n- t=2.5 attempt 0: 1296 rows -> grasp; held {r['success']}\n")
        (out / "INDEX.md").write_text("\n".join(idx) + "\n")
        return 0
    todo = cells(a.split, a.final)
    if a.cmd == "rows":
        got = {}
        for d in a.run:
            for r in json.loads((Path(d) / "cells.json").read_text()):
                if r["valid"] or r["id"] not in got:
                    got[r["id"]] = r
        rows = [got[f"{suite_of(c)}/{c}/{s}"] for c, s in todo]
        res = summary(rows, split=a.split, runs=a.run, cost_usd=0.0, wall_s=0.0)
    else:
        brain = brain_dir(Path(a.tree))
        p = p_of(brain)
        sha = hashlib.sha256(b"".join(f.read_bytes() for f in sorted(brain.glob("*.py")))).hexdigest()
        rows = []
        for c, s in todo:
            cid = f"{suite_of(c)}/{c}/{s}"
            x = u(cid)
            ok, valid = x < p, x <= 0.99
            rows.append({"id": cid, "seed": s, "condition": c, "suite": suite_of(c), "valid": valid, "success": valid and ok,
                         "failure_mode": None if ok else ("pushed_not_lifted" if x < 0.8 else "missed_boat_rim")})
        run = Path(a.out + ".run")
        if a.dry_run:
            print(f"(fake) would race {len(rows)} {a.split} cells of tree {sha[:12]} on {a.box}")
            return 0
        run.mkdir(parents=True, exist_ok=True)
        (run / "cells.json").write_text(json.dumps(rows))
        res = summary(rows, split=a.split, tag=a.tag, tree_sha256=sha, wall_s=1800.0, cost_usd=2.05, run_dir=str(run))
    Path(a.out).write_text(json.dumps(res, indent=1))
    print(f"{a.split}: {res['_meta']['success']}/{res['_meta']['valid']} valid of {res['_meta']['n']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
