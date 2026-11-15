"""FAKE learning.arch.cli for Hegemon smoke runs (packs/dodo/CONTRACT.md).

Same argv and JSON as the real arch-bench CLI (Exowatt-ExoDyne/physical-ai-lab, branch arch-bench), no Isaac,
no GPU, no AWS:

    python -m learning.arch.cli gen-data --config <randomization.json> [--id ID] [--out FILE]
    python -m learning.arch.cli train --data <uri> [<uri> ...] [--recipe <json file | inline json>] [--run-id ID] [--out FILE]
    python -m learning.arch.cli bench --policy <ckpt> [--tasks T1] [--chaos <condition> ...] [--n 20 | --dev-seeds S ...] [--tag r0] [--out FILE]

As in the real one, train reads `video_augmentation` from the lab's own learning/arch/config/randomization.json
(not from gen-data's config), and bench runs nominal plus the named chaos conditions on the first n hold-out
seeds (or the given dev seeds 0..999), with per-seed rows and a `_meta` cost block. Deterministic (seeded by the inputs), stdlib only. Writes only to --out and fresh temp dirs.
The success model is a toy: each chaos condition stresses some axes of lab variation; entropy that covers an
axis protects against it, and far more entropy than the lab shows dilutes training and costs nominal success.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
import sys
import tempfile

LAB_CONFIG = "learning/arch/config/randomization.json"
HOLDOUT = list(range(900000, 900050))
# real chaos names (learning/chaos SCENARIOS): stress per axis in [0, 1]
CONDITIONS = {
    "nominal": {},
    "nudge_ball": {"pose": 0.5, "friction": 0.3},
    "nudge_boat": {"pose": 0.6},
    "pose_far": {"pose": 0.9},
    "distractors_near": {"clutter": 0.8},
    "light_change": {"lighting": 0.8},
    "camera_noise": {"noise": 0.8},
    "camera_dropout": {"drops": 0.8, "noise": 0.3},
    "different_ball": {"mass": 0.8, "pose": 0.3},
    "friction_low": {"friction": 0.8},
    "cart_offset": {"pose": 0.7, "camera": 0.3},
    "obstacle_mid_reach": {"clutter": 0.7},
}
BASE = 0.6


class Usage(Exception):
    """Bad input: exit code 2."""


def sha(obj) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True).encode()).hexdigest()


def read_json(path: str, what: str) -> dict:
    try:
        with open(path, encoding="utf8") as f:
            value = json.load(f)
    except (OSError, ValueError) as e:
        raise Usage(f"{what} {path}: {e}") from e
    if not isinstance(value, dict):
        raise Usage(f"{what} {path}: not a JSON object")
    return value


def uri_path(uri: str) -> str:
    if not uri.startswith("file://"):
        raise Usage(f"the fake pipeline only reads file:// uris, got {uri}")
    return uri[len("file://"):]


def width(r, scale: float) -> float:
    return max(0.0, float(r[1]) - float(r[0])) / scale


def coverage(sim: dict, aug: dict) -> dict:
    """Per axis, how much of the lab's real variation the training covers (about 1 at Felipe's defaults)."""
    li, ball, cart, dish = sim["light"], sim["ball"], sim["cart"], sim["dish"]
    top, tx = sim["camera_jitter"]["praxis_top"], sim["textures"]
    cj, bl, no, cr = aug["color_jitter"], aug["blur"], aug["noise"], aug["crop"]
    return {
        "lighting": 0.5 * width(li["highbay_scale"], 0.8) + 0.25 * width(li["cct_k"], 2500) + 0.25 * cj["p"] * cj["brightness"] / 0.16,
        "camera": 0.5 * top["pos_max_m"] / 0.02 + 0.5 * cr["p"] * (1 - cr["scale"][0]) / 0.05,
        "noise": no["p"] * no["gaussian_std"][1] / 0.006 * 0.5 + bl["p"] * 0.5 / 0.2,
        "drops": 0.3 * cr["p"] / 0.5,
        "texture": (width(tx["tint"], 0.3) if tx["enabled"] else 0.0),
        "friction": width(ball["static_mu"], 0.1),
        "mass": width(ball["mass_kg"], 0.003),
        "pose": (cart["dx_m"] + cart["dy_m"]) / 0.03 * 0.5 + 0.25 * dish["r_m"] / 0.012 + 0.25 * ball["r_on_dish_m"] / 0.026,
        "clutter": 0.0,
    }


def recipe_factor(recipe: dict) -> float:
    lr, steps, chunk = float(recipe.get("lr", 5e-5)), float(recipe.get("steps", 40000)), float(recipe.get("chunk", 30))
    term = -0.04 * math.log10(lr / 1e-4) ** 2 - 0.03 * math.log2(steps / 60000) ** 2 - 0.002 * abs(chunk - 25)
    return min(1.08, max(0.5, 1 + term))


def p_success(stress: dict, cov: dict, factor: float) -> float:
    keep = 1.0
    for a, s in stress.items():
        keep *= 1 - 0.5 * s * max(0.0, 1 - min(cov[a], 1.5) / 1.5)
    over = 0.05 * sum(max(0.0, c - 2.5) ** 2 for c in cov.values())
    return min(0.98, max(0.02, BASE * factor * keep - over))


def write(out: str | None, result: dict) -> None:
    s = json.dumps(result, indent=1)
    if out:
        with open(out, "w", encoding="utf8") as f:
            f.write(s)
    print(s)


def gen_data(argv) -> int:
    ap = argparse.ArgumentParser(prog="gen-data")
    ap.add_argument("--config", default=LAB_CONFIG)
    ap.add_argument("--task", default="T1", choices=["T1"])
    ap.add_argument("--hours", type=float, default=1.0)
    ap.add_argument("--id", default="arch_t1_p4a_fake")
    ap.add_argument("--out", default=None)
    a = ap.parse_args(argv)
    cfg = read_json(a.config, "--config")
    if cfg.get("seeds", {}).get("holdout_min") != 900000:
        raise Usage("seeds.holdout_min must be 900000")
    d = tempfile.mkdtemp(prefix=f"fake-{a.id}-")
    with open(os.path.join(d, "data.json"), "w", encoding="utf8") as f:
        json.dump({"sim": cfg["sim"], "id": a.id}, f)
    write(a.out, {"dataset": a.id, "path": d, "episodes": 400, "failed_episodes": 120, "hours": a.hours,
                  "teacher_success": 0.77, "gpu_hours_this_call": 0.0, "task": a.task, "s3": f"file://{d}/"})
    return 0


def train(a) -> dict:
    data = [read_json(os.path.join(uri_path(u), "data.json"), "--data") for u in [*a.base_data, *a.data]]
    recipe = {}
    if a.recipe:
        recipe = read_json(a.recipe, "--recipe") if os.path.isfile(a.recipe) else json.loads(a.recipe)
    aug = read_json(LAB_CONFIG, "lab config")["video_augmentation"]  # as train.py --aug: the lab's file
    d = tempfile.mkdtemp(prefix=f"fake-ckpt-{a.run_id or 'act'}-")
    os.makedirs(os.path.join(d, "final"))
    with open(os.path.join(d, "final", "policy.json"), "w", encoding="utf8") as f:
        json.dump({"sim": data[0]["sim"], "video_augmentation": aug, "recipe": recipe}, f)
    return {"ckpt": f"file://{d}/final/", "run_id": a.run_id or "act-fake", "losses": {"train_l1": 0.1, "val_l1": 0.2},
            "gpu_hours": 0.0, "cost_usd": 0.0, "gpu": "fake", "data": [x["id"] for x in data], "recipe": recipe}


def bench(a) -> dict:
    policy = read_json(os.path.join(uri_path(a.policy), "policy.json"), "--policy")
    if not 1 <= a.n <= len(HOLDOUT):
        raise Usage(f"--n must be in [1, {len(HOLDOUT)}]")
    if a.dev_seeds is not None and not all(0 <= x < 1000 for x in a.dev_seeds):
        raise Usage("dev seeds must be in 0..999")
    seeds = (a.dev_seeds or list(range(a.n))) if a.dev_seeds is not None else HOLDOUT[: a.n]
    unknown = [c for c in a.chaos if c not in CONDITIONS and c != "none"]
    if unknown:
        raise Usage(f"unknown chaos {unknown}")
    cov = coverage(policy["sim"], policy["video_augmentation"])
    factor = recipe_factor(policy["recipe"])
    key = sha(policy)
    out = {}
    for t in a.tasks:
        if t != "T1":
            raise Usage(f"unknown task {t}")
        cells = {}
        for cond in ["nominal", *[c for c in a.chaos if c not in ("none", "nominal")]]:
            p = p_success(CONDITIONS[cond], cov, factor)
            # the same seed draws the same uniform for every policy: arms are paired
            rows = [{"seed": s, "valid": True, "success": random.Random(f"{cond}|{s}").random() < p, "failure_mode": None, "time_s": None}
                    for s in seeds]
            for r in rows:
                r["failure_mode"] = None if r["success"] else "pushed_not_lifted"
            wins = sum(r["success"] for r in rows)
            cells[cond] = {"n": len(seeds), "success": wins, "rows": rows, "success_pct": round(100 * wins / a.n, 1), "wilson95": [0, 100],
                           "mean_time_s": 15.0, "top_failures": [], "checkpoint": f"act-{key[:8]}", "invalid": 0}
        out[t] = cells
    out["_meta"] = {"cost_usd": 0.0, "wall_hours": 0.0, "split": "dev" if a.dev_seeds is not None else "holdout", "seeds": seeds}
    return out


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    try:
        if argv and argv[0] == "gen-data":
            return gen_data(argv[1:])
        ap = argparse.ArgumentParser(prog="learning.arch.cli")
        sub = ap.add_subparsers(dest="cmd", required=True)
        t = sub.add_parser("train")
        t.add_argument("--data", nargs="+", required=True)
        t.add_argument("--recipe", default="")
        t.add_argument("--aug", default="on")
        t.add_argument("--base-data", nargs="*", default=[])
        t.add_argument("--run-id", default=None)
        t.add_argument("--timeout-h", type=float, default=6.0)
        t.add_argument("--out", default=None)
        b = sub.add_parser("bench")
        b.add_argument("--policy", required=True)
        b.add_argument("--tasks", nargs="+", default=["T1"])
        b.add_argument("--chaos", nargs="*", default=["nudge_ball", "light_change", "camera_noise"])
        b.add_argument("--n", type=int, default=20)
        b.add_argument("--dev-seeds", nargs="*", type=int, default=None)
        b.add_argument("--lanes", type=int, default=2)
        b.add_argument("--tag", default="r0")
        b.add_argument("--out", default=None)
        a = ap.parse_args(argv)
        write(a.out, train(a) if a.cmd == "train" else bench(a))
    except Usage as e:
        print(f"learning.arch.cli: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
