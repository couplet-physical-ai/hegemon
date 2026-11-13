# Ender lane settings, sourced by batch.sh and lanes.sh (lineage 21's env.sh, parametrized).
# The pack adapter (evaluate.ts) exports ENDER_WORK (this run's lane work dir) and the ENDER_* knobs;
# every default below is lineage 21's value.
: "${ENDER_WORK:?ENDER_WORK is required (set by packs/ender/evaluate.ts)}"
WORK=$ENDER_WORK
RUN=${ENDER_RUN:-$HOME/exowatt/wt/ems-l21-run}        # site-ems-ui launch worktree (plant-agent, mcp-server, hegemon/dist)
GATE=${ENDER_GATE:-$WORK/gate-out}                     # lanes-ender-eval out dir (every Ender run)
RES=$WORK/results                                     # one jsonl per batch tag
RH=${ENDER_RH:-$HOME/exowatt/run-command-center/scripts/run-host}
L=$RH/lanes-local.sh                                  # LOCAL lanes only (docker on this box); never AgentCore
SRC=${ENDER_SRC:-$HOME/exowatt/_scratch/lineage-21/src}
NLANES=${ENDER_NLANES:-6}                             # firm cap (Collin, 2026-10-30): the box is shared
STEPS=${ENDER_STEPS:-80}
LINEAGE_LABEL=${ENDER_LINEAGE:-21}
STOP=${ENDER_STOP:-$WORK/STOP}
LOG=$WORK/logs/ender.log
export OUT_DIR=${ENDER_LANES_OUT:-$HOME/hegemon/lanes-l21} LANES_JSON=${ENDER_LANES_JSON:-$HOME/hegemon/lanes-l21/lanes.json}
LANE_STATE=$OUT_DIR/local
: "${SITE_API_USERNAME:?export the lanes-local site login (SITE_API_USERNAME/SITE_API_PASSWORD)}"
export AWS_REGION=${AWS_REGION:-us-east-1} SIM_MANAGER_URL=${SIM_MANAGER_URL:-http://127.0.0.1:8010} \
  HEGEMON_CONTROLLER_VERSION=${HEGEMON_CONTROLLER_VERSION:-76b2419} \
  HEGEMON_SIMULATOR_VERSION=${HEGEMON_SIMULATOR_VERSION:-37e6ad0} HEGEMON_SIM_MANAGER_VERSION=${HEGEMON_SIM_MANAGER_VERSION:-44696f0} \
  HEGEMON_EVAL_MAX_CONCURRENT_SITES=${HEGEMON_EVAL_MAX_CONCURRENT_SITES:-6}
suite_of() { case $1 in prop-rob-*) echo robustness ;; *) echo canonical ;; esac; }
l21log() { mkdir -p "$WORK/logs"; echo "$(date -Is) $*" >> "$LOG"; }
