# lanes.sh: lane-stack helpers (sourced after env.sh). From lineage 21 (go-l19.sh). LOCAL lanes only.
# Never touch another agent's lanes: wait while another stack owns the box.
wait_box() {
  local owner said=0
  while :; do
    owner=$(cat "$HOME/.lanes-local.owner" 2>/dev/null)
    if [ -n "$owner" ] && [ "$owner" != "$LANE_STATE" ] && [ -s "$owner/mode" ]; then
      [ $said = 0 ] && l21log "lanes busy: box owned by $owner; waiting" && said=1
    elif docker ps --filter label=com.exowatt.lanes-local --format '{{.Names}}' | grep -q . \
         && [ "$owner" != "$LANE_STATE" ]; then
      [ $said = 0 ] && l21log "lanes busy: foreign ll-* containers present; waiting" && said=1
    else
      [ $said = 1 ] && l21log "lanes free again"; return 0
    fi
    [ -e "$STOP" ] && { l21log "STOP file present while waiting for lanes"; exit 0; }
    sleep 120
  done
}
lanes_are_up() { # all NLANES pass the realism check and the manager answers
  local i; [ -s "$LANES_JSON" ] || return 1
  curl -fsS -m 10 "$SIM_MANAGER_URL/health/live" > /dev/null 2>&1 || curl -fsS -m 10 "$SIM_MANAGER_URL/sim/api/scoring/robustness" > /dev/null 2>&1 || return 1
  for i in $(seq 0 $((NLANES-1))); do "$L" check "$i" > /dev/null 2>&1 || return 1; done
}
lanes_up() {
  local try bad i
  lanes_are_up && { l21log "lanes already up ($NLANES)"; return 0; }
  wait_box
  for try in 1 2; do
    "$L" down >> "$WORK/logs/lanes.log" 2>&1
    if "$L" up -n $NLANES --from-source "$SRC" --force >> "$WORK/logs/lanes.log" 2>&1; then
      bad=0; for i in $(seq 0 $((NLANES-1))); do "$L" check "$i" >> "$WORK/logs/lanes.log" 2>&1 || bad=$((bad+1)); done
      if [ $bad = 0 ]; then
        curl -fsS -m 30 -X POST "$SIM_MANAGER_URL/sim/api/scoring/robustness/install" > /dev/null \
          && { l21log "lanes up ($NLANES)"; return 0; }
        l21log "lanes up but robustness install failed"
      else l21log "lanes up but $bad lane(s) failed check"; fi
    fi
    l21log "UP FAILED (try $try)"
  done
  return 1
}
lanes_down() {
  pkill -f "packs/ender/lanes/batch[.]sh .* $WORK/" 2>/dev/null
  pkill -f "lanes-ender-eval[.]mjs --site-ems-ui $RUN " 2>/dev/null
  "$L" down >> "$WORK/logs/lanes.log" 2>&1; l21log "lanes down"
}
# CLI: bash lanes.sh up|down (env as for batch.sh)
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  source "$(dirname "$0")/env.sh"
  case ${1:-} in up) lanes_up ;; down) lanes_down ;; *) echo "usage: lanes.sh up|down" >&2; exit 2 ;; esac
fi
