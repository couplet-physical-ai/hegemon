"""Fake Jerma contract: the option grid the decision picks from (stand-in for learning/arch/brain/core.py)."""
GRID = {"tip_mm": (5.0, 8.0, 11.0), "preload_mm": (1.0, 2.0, 3.0)}


def decide(values: list[float], margin: float = 0.03) -> int:
    """Index of the best row; row 0 (the script's) wins unless another beats it by margin."""
    best = max(range(len(values)), key=values.__getitem__)
    return 0 if values[best] - values[0] < margin else best
