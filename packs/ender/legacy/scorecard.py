#!/usr/bin/env python3
"""scorecard.py: apply ADOPTION-RULE.md mechanically to final.json and the gen-0 seed (state.json g0).

Prints JSON: per-set panel category means (champion and seed), lane means, the four adoption criteria with their
numbers, and the bar on dev and held-out. Reads held-out per-category MEANS only (never rationales or traces)."""
import importlib.util, json, os, sys

L20 = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("climb", os.path.join(L20, "climb.py"))
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)

state = json.load(open(os.path.join(L20, "state.json")))
fin = json.load(open(os.path.join(L20, "final.json")))
seed_dev = c.panel_rows(state["g0"]["dev_runs"])
champ_dev = c.panel_rows(fin["champ-dev"]["runs"])
dev = c.compare(champ_dev, seed_dev)
ho_c, ho_s = fin["champ-heldout"]["panel"], fin["seed-heldout"]["panel"]
crit = {
    "1_dev_panel_gain": {"delta": dev["objective"]["delta"], "ci90": dev["objective"]["ci90"],
                         "pass": dev["objective"]["ci90"][0] > 0},
    "2_guard_lanes": {"champ": round(fin["champ-guard"]["lane"], 4), "incumbent": round(state["g0"]["lane_guard"], 4),
                      "pass": fin["champ-guard"]["lane"] >= state["g0"]["lane_guard"] - 0.01},
    "3_heldout_lanes": {"champ": round(fin["champ-heldout"]["lane"], 4), "seed": round(fin["seed-heldout"]["lane"], 4),
                        "pass": fin["champ-heldout"]["lane"] >= fin["seed-heldout"]["lane"]},
    "4_heldout_panel": {"champ": {k: round(v, 2) for k, v in ho_c.items()}, "seed": {k: round(v, 2) for k, v in ho_s.items()},
                        "pass": all(ho_c[k] >= ho_s[k] - 0.25 for k in c.CATS)},
}
cd = c.cat_means(champ_dev)
bar = {"dev": {k: round(v, 2) for k, v in cd.items()}, "dev_met": all(cd[k] >= c.BAR for k in c.CATS),
       "heldout_met": all(ho_c[k] >= c.BAR for k in c.CATS)}
print(json.dumps({"adopt": all(v["pass"] for v in crit.values()), "criteria": crit, "bar": bar,
                  "dev_categories": dev["categories"],
                  "lanes": {"champ_dev": fin["champ-dev"]["lane"], "seed_dev": state["g0"]["lane_dev"]}}, indent=1))
