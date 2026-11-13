#!/usr/bin/env python3
"""Old path: lineage 21's climb.py evaluate() + panel_score() on one scenario, lanes stubbed.
Run by parity.sh with CLIMB_DIR (a scratch copy of the lineage-21 scripts), L21_RUN, PANEL_FIXTURE."""
import importlib.util, json, os, sys

scenario, cand_dir, cand_id = sys.argv[1:4]
L = os.environ["CLIMB_DIR"]
spec = importlib.util.spec_from_file_location("climb", os.path.join(L, "climb.py"))
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
c.lanes_up = lambda: None          # never touch docker lanes in a dry run
c.board = lambda: None             # never rewrite the shared leaderboard
c.check_stop = lambda: None
c.PANEL_OUT = os.environ["PANEL_FIXTURE"]
rows = c.evaluate(f"{c.LABEL}-g1-{cand_id[-8:]}", [scenario], cand_dir, cand_id)
prows = c.panel_score(f"{c.LABEL}-g1-{cand_id[-16:]}", "dev", rows)
m = c.cat_means(prows)
out = [{"scenarioId": r["scenario"], "rep": r["rep"], "runId": r["runId"], "score": r["composite"],
        "categories": prows[r["runId"]]["min"]} for r in rows.values()]
print(json.dumps({"runs": out, "objective": round(c.objective(m), 6), "score": c.lane_mean(rows, [scenario])}))
