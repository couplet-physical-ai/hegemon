#!/usr/bin/env bash
# Ender parity dry run (no lanes, no Bedrock, no spend): the same candidate and scenario through the
# old path (lineage 21's climb.py evaluate + panel_score -> batch.sh -> lanes-ender-eval.mjs, panel CLI)
# and the new path (packs/ender evaluate.ts -> lanes/batch.sh -> the same), with `node` stubbed for the
# two evaluation requests (recorded, answered from fixtures). Passes when both paths send identical
# requests and produce identical per-run scores, objective and lane mean.
#   packs/ender/parity/parity.sh        (needs ENDER_RUN = a built site-ems-ui worktree, lineage 21's env.sh)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
L21=${L21_DIR:-$HOME/exowatt/_scratch/lineage-21}   # read only: its scripts are copied to a scratch dir
RUN=${ENDER_RUN:-$HOME/exowatt/wt/ems-l21-run}
S=${PARITY_SCENARIO:-prop-rob-comms-dropout} CAND=$HERE/fixtures/candidate CID=g1-0e91b20ae5339ea4
T=$(mktemp -d); OLD=$T/old NEW=$T/new
mkdir -p "$OLD"/{gate,logs,results,panel} "$NEW/ender"
cp "$HERE"/../legacy/{climb.py,batch.sh,lanes.sh} "$HERE/../panel/panel-runs.mjs" "$L21"/{sets.json,env.sh,heldout.env,best.json} "$OLD/"
cp "$L21/best.json" "$NEW/ender/best.json"
sed -i "s#^L21=.*#L21=$OLD#; s#^NLANES=.*#NLANES=1 #" "$OLD/env.sh"
# The lane login comes from lineage 21's env.sh (never committed to this repo).
eval "export $(grep -o 'SITE_API_USERNAME=[^ ]*' "$OLD/env.sh") $(grep -o 'SITE_API_PASSWORD=[^ ]*' "$OLD/env.sh")"
export REAL_NODE=$(command -v node) PATH="$HERE/stub:$PATH" PARITY_ROWS="$HERE/fixtures/lane-rows.jsonl" PANEL_FIXTURE="$HERE/fixtures/panel"
unset HEGEMON_HOLDOUT_SCENARIOS
PARITY_LOG=$OLD/requests.jsonl PARITY_COUNTER=$OLD/counter CLIMB_DIR=$OLD L21_RUN=$RUN \
  python3 "$HERE/old.py" "$S" "$CAND" "$CID" > "$OLD/result.json"
# The sealed set reaches the new path the way an operator gives it: heldout.env (never on a command line).
(set +u; source "$L21/heldout.env"; echo "$HEGEMON_HOLDOUT_SCENARIOS") > "$NEW/sealed"
PARITY_LOG=$NEW/requests.jsonl PARITY_COUNTER=$NEW/counter ENDER_RUN=$RUN HEGEMON_HOLDOUT_SCENARIOS=$(cat "$NEW/sealed") ENDER_NLANES=1 ENDER_BEST=$NEW/ender/best.json \
  "$REAL_NODE" "$HERE/new.ts" "$S" "$CAND" "$CID" "$NEW" > "$NEW/result.json"
python3 - "$OLD" "$NEW" <<'PY'
import json, sys
old, new = sys.argv[1:3]
def norm(path, root):
    text = open(path).read().replace(root, "<ROOT>")
    rows = [json.loads(l) for l in text.splitlines() if l.strip()]
    for r in rows:  # manifests compare as data (python and node format JSON differently)
        r["manifest"] = [json.loads(l) for l in r["manifest"].splitlines() if l.strip()]
    return rows
ro, rn = norm(f"{old}/requests.jsonl", old), norm(f"{new}/requests.jsonl", f"{new}/ender")
res_o = json.load(open(f"{old}/result.json")); res_n = json.load(open(f"{new}/result.json"))
checks = {
  "lane requests (argv, cwd, env)": [r for r in ro if r["kind"] == "lanes"] == [r for r in rn if r["kind"] == "lanes"],
  "panel request (argv, manifest, env)": [r for r in ro if r["kind"] == "panel"] == [r for r in rn if r["kind"] == "panel"],
  "per-run scores (composite + panel min per category)": res_o["runs"] == res_n["runs"],
  "objective": res_o["objective"] == res_n["objective"],
  "lane mean": res_o["score"] == res_n["score"],
}
for k, v in checks.items(): print(f"{'ok  ' if v else 'DIFF'} {k}")
lanes = [r for r in rn if r["kind"] == "lanes"]
print(f"requests: {len(lanes)} lanes-ender-eval + {len([r for r in rn if r['kind']=='panel'])} panel score; runs {[r['runId'] for r in res_n['runs']]}")
print(f"objective {res_n['objective']} (old {res_o['objective']}), lane mean {res_n['score']} (old {res_o['score']})")
print("example lane request:", " ".join(lanes[0]["argv"]))
if not all(checks.values()):
    print(f"PARITY FAIL (scratch kept at {old}/..)"); sys.exit(1)
print("PARITY PASS")
PY
rm -rf "$T"
