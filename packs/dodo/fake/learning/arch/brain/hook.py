"""Fake Jerma hook (stand-in for learning/arch/brain/hook.py)."""
from . import policy


def make_hook(spec: dict):
    return {"name": "esv", "seed": int(spec.get("seed", 0)), "run": policy.run}
