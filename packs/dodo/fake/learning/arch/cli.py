"""FAKE learning.arch.cli for Hegemon smoke runs (packs/dodo/CONTRACT.md).

Same three calls and JSON as the real arch-bench pipeline, no Isaac, no GPU, no AWS:

    python -m learning.arch.cli gen-data --config <randomization.json> [--out DIR]
    python -m learning.arch.cli train --data <uri> [--recipe <train.json>] [--out DIR]
    python -m learning.arch.cli bench --policy <uri> [--split dev|guard|heldout] [--reps N] [--scenarios DIR] [--out DIR]

Deterministic (seeded by the inputs), stdlib only. Writes only under --out (or a fresh temp dir).
The success model is a toy: each bench condition stresses some axes of real lab variation; entropy that
covers an axis protects against it, uncovered stress costs success, and far more entropy than the lab
ever shows dilutes training and costs nominal success. The recipe matters a little. usd is always 0.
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

AXES = ("lighting", "glare", "texture", "camera", "people", "friction", "mass", "blur", "noise", "occlusion", "drops")
TASKS = {"P4a": 0.82, "P4b_A": 0.72, "P4c": 0.76, "P5": 0.58, "LOOP": 0.48}
# Bench conditions: stress per axis in [0, 1]. "chaos" stands for Felipe's frozen chaos set (held-out only).
CONDITIONS = {
    "nominal": {},
    "light_change": {"lighting": 0.7, "glare": 0.6},
    "camera_noise": {"noise": 0.8, "blur": 0.6},
    "camera_dropout": {"drops": 0.8, "occlusion": 0.4},
    "distractors_near": {"people": 0.8, "occlusion": 0.5},
    "friction_low": {"friction": 0.8},
    "cart_offset": {"camera": 0.8},
    "nudge_ball": {"mass": 0.6, "friction": 0.3},
    "door_slip": {"friction": 0.5, "occlusion": 0.3},
    "chaos": {a: 0.45 for a in AXES},
}
SPLITS = {
    "dev": ["P4a/nominal", "P4a/light_change", "P4a/camera_noise", "P4a/distractors_near",
            "P4b_A/nominal", "P4b_A/friction_low", "P4c/nominal", "P4c/camera_dropout"],
    "guard": ["P4a/cart_offset", "P4a/nudge_ball", "P4b_A/light_change", "P4b_A/door_slip", "P5/nominal", "P5/camera_noise"],
    "heldout": ["heldout/P4a/chaos", "heldout/P4b_A/chaos", "heldout/P4c/chaos", "heldout/P5/chaos", "heldout/LOOP/chaos"],
}
SEED_BASE = {"dev": 100000, "guard": 200000, "heldout": 900000}
EPISODES = 50


class Usage(Exception):
    """Bad input: exit code 2."""


def sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def read_json(path: str, what: str) -> dict:
    try:
        with open(path, encoding="utf8") as f:
            value = json.load(f)
    except (OSError, ValueError) as e:
        raise Usage(f"{what} {path}: {e}") from e
    if not isinstance(value, dict):
        raise Usage(f"{what} {path}: not a JSON object")
    return value


def out_dir(arg: str | None, prefix: str) -> str:
    if arg:
        os.makedirs(arg, exist_ok=True)
        return os.path.abspath(arg)
    return tempfile.mkdtemp(prefix=prefix)


def uri_path(uri: str) -> str:
    if not uri.startswith("file://"):
        raise Usage(f"the fake pipeline only reads file:// uris, got {uri}")
    return uri[len("file://"):]


def width(r, scale: float) -> float:
    return max(0.0, float(r[1]) - float(r[0])) / scale if isinstance(r, list) and len(r) == 2 else 0.0


def coverage(cfg: dict) -> dict:
    """Per axis, how much of the lab's real variation the training data covers (1 = all of it)."""
    v, d = cfg.get("video_aug", {}), cfg.get("sim_dr", {})
    lit, tex, cam = d.get("lighting", {}), d.get("texture", {}), d.get("camera", {})
    dis, phy, sen = d.get("distractors", {}), d.get("physics", {}), d.get("sensor", {})
    vp = float(v.get("p", 0))
    return {
        "lighting": width(lit.get("intensity"), 0.8) + 0.5 * width(lit.get("color_temp_k"), 3000)
        + 0.5 * vp * (v.get("brightness", 0) + v.get("contrast", 0)) / 0.7,
        "glare": lit.get("glare_p", 0) / 0.3,
        "texture": tex.get("swap_p", 0) / 0.5 + 0.3 * vp * v.get("saturation", 0) / 0.3,
        "camera": 0.5 * cam.get("jitter_mm", 0) / 10 + 0.5 * cam.get("jitter_deg", 0) / 2 + 0.3 * vp * v.get("shift_px", 0) / 16,
        "people": (dis.get("count") or [0, 0])[1] / 3,
        "friction": width(phy.get("friction_scale"), 0.6),
        "mass": width(phy.get("mass_scale"), 0.2),
        "blur": sen.get("motion_blur_p", 0) / 0.3,
        "noise": sen.get("noise_std", 0) / 0.03 + 0.5 * vp * v.get("noise_std", 0) / 0.08,
        "occlusion": sen.get("occlusion_p", 0) / 0.2,
        "drops": sen.get("frame_drop_p", 0) / 0.1,
    }


def recipe_factor(recipe: dict | None) -> float:
    if not recipe:
        return 1.0
    lr = float(recipe.get("lr", 3e-4))
    f = float(recipe.get("data_mix", {}).get("felipe_demos", 0.35))
    epochs = float(recipe.get("epochs", 200))
    term = -0.04 * math.log10(max(lr, 1e-9) / 3e-4) ** 2 - 0.4 * (f - 0.35) ** 2 - 0.03 * math.log2(max(epochs, 1.0) / 400) ** 2
    term += {"act": 0.0, "diffusion": 0.01, "groot-n1.7": 0.02}.get(recipe.get("policy", "act"), 0.0)
    return min(1.08, max(0.5, 1 + term))


def p_success(task: str, stress: dict, cov: dict, factor: float) -> float:
    keep = 1.0
    for a, s in stress.items():
        keep *= 1 - 0.35 * s * max(0.0, 1 - min(cov[a], 1.0))
    over = 0.1 * sum(max(0.0, c - 2.0) ** 2 for c in cov.values()) + 0.02 * sum(min(c, 3.0) for c in cov.values()) / len(AXES)
    return min(0.98, max(0.02, TASKS[task] * factor * keep - over))


def gen_data(args) -> dict:
    cfg = read_json(args.config, "--config")
    digest = sha(json.dumps(cfg, sort_keys=True))
    out = out_dir(args.out, "fake-gen-data-")
    path = os.path.join(out, "data.json")
    with open(path, "w", encoding="utf8") as f:
        json.dump({"randomization": cfg, "config_sha256": digest}, f)
    return {"data": f"file://{path}", "episodes": 2000, "seeds": [0, 1999], "config_sha256": digest, "usd": 0}


def train(args) -> dict:
    data = read_json(uri_path(args.data), "--data")
    recipe = read_json(args.recipe, "--recipe") if args.recipe else None
    out = out_dir(args.out, "fake-train-")
    path = os.path.join(out, "policy.json")
    recipe_sha = sha(json.dumps(recipe, sort_keys=True)) if recipe else None
    with open(path, "w", encoding="utf8") as f:
        json.dump({"data": data, "recipe": recipe}, f)
    return {"policy": f"file://{path}", "policy_type": (recipe or {}).get("policy", "act"), "recipe_sha256": recipe_sha, "usd": 0}


def chaos_scenarios(directory: str | None) -> list:
    if not directory or not os.path.isdir(directory):
        return []
    out = []
    for name in sorted(os.listdir(directory)):
        if name.startswith("chaos-") and name.endswith(".json"):
            c = read_json(os.path.join(directory, name), "--scenarios")
            if c.get("task") not in TASKS:
                raise Usage(f"{name}: unknown task {c.get('task')!r}")
            out.append((f"chaos/{c['id']}", c["task"], {k: float(x) for k, x in c.get("perturbation", {}).items() if k in AXES}))
    return out


def bench(args) -> dict:
    policy = read_json(uri_path(args.policy), "--policy")
    split = args.split
    if args.reps < 1:
        raise Usage("--reps must be >= 1")
    scenarios = []
    for sid in SPLITS[split]:
        task, cond = sid.split("/")[-2:]
        scenarios.append((sid, task, CONDITIONS[cond]))
    if split == "dev":
        scenarios += chaos_scenarios(args.scenarios)
    out = out_dir(args.out, "fake-bench-")
    cov = coverage(policy["data"]["randomization"])
    factor = recipe_factor(policy.get("recipe"))
    key = sha(json.dumps(policy, sort_keys=True))
    runs = []
    for i, (sid, task, stress) in enumerate(scenarios):
        p = p_success(task, stress, cov, factor)
        for rep in range(1, args.reps + 1):
            rng = random.Random(f"{key}|{split}|{sid}|{rep}")
            wins = sum(rng.random() < p for _ in range(EPISODES))
            lo = SEED_BASE[split] + (i * args.reps + rep - 1) * EPISODES
            runs.append({"scenario": sid, "rep": rep, "run_id": f"{split}-{key[:8]}-{sid.replace('/', '-')}-r{rep}",
                         "episodes": EPISODES, "seeds": [lo, lo + EPISODES - 1], "sim_success": wins / EPISODES,
                         "real_success": None, "valid": True, "usd": 0})
    result = {"policy": args.policy, "split": split, "runs": runs, "usd": 0}
    with open(os.path.join(out, "bench.json"), "w", encoding="utf8") as f:
        json.dump(result, f)
    return result


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="learning.arch.cli")
    sub = ap.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("gen-data")
    g.add_argument("--config", required=True)
    g.add_argument("--out")
    t = sub.add_parser("train")
    t.add_argument("--data", required=True)
    t.add_argument("--recipe")
    t.add_argument("--out")
    b = sub.add_parser("bench")
    b.add_argument("--policy", required=True)
    b.add_argument("--split", choices=sorted(SPLITS), default="dev")
    b.add_argument("--reps", type=int, default=3)
    b.add_argument("--scenarios")
    b.add_argument("--out")
    args = ap.parse_args(argv)
    try:
        result = {"gen-data": gen_data, "train": train, "bench": bench}[args.cmd](args)
    except Usage as e:
        print(f"learning.arch.cli: {e}", file=sys.stderr)
        return 2
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
