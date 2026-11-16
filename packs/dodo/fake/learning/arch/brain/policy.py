"""Fake Jerma loop (stand-in for learning/arch/brain/policy.py): the same retry budget line the scripted drafts edit."""
from . import core

MAX_PICKS, MAX_LOOKS = 3, 3  # the script's own retry budget; looks that made no motion are counted apart


def run(tries: list[list[float]]) -> dict:
    picks = looks = 0
    for values in tries:
        if picks >= MAX_PICKS or looks > MAX_LOOKS:
            break
        i = core.decide(values)
        if values[i] < 0.15:
            looks += 1
            continue
        picks += 1
        if values[i] > 0.5:
            return {"success": True, "reason": "", "attempts": picks}
    return {"success": False, "reason": "no grasp row worth trying", "attempts": picks}
