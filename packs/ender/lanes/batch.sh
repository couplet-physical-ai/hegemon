#!/usr/bin/env bash
# batch.sh TAG JOBFILE [CANDIDATE_DIR CANDIDATE_ID] (lineage 21, paths from env.sh): resumable lanes-ender-eval queue over the
# up lanes. JOBFILE lines: SCENARIO REP. Rows append to results/TAG.jsonl; a scenario+rep
# that already has a valid row is skipped. Exit 0 when every job has a valid row.
# A run the inference provider cut short (emu-0og) is never a measurement: the orchestrator refuses it
# from site-ems-ui #502 on ("inference provider unavailable", no score row), and older builds' "(error)"
# finish line is caught here too. Such a row is invalid, and its worker backs off before the next job.
source "$(dirname "$0")/env.sh"
T=$1 J=$2 CD=${3:-} CID=${4:-}
mkdir -p "$RES" "$WORK/logs/$T" "$WORK/q"; R=$RES/$T.jsonl Q=$WORK/q/$T.queue; touch "$R"
: > "$Q"
while read -r s r; do [ -z "$s" ] && continue
  jq -e --arg s "$s" --argjson r "$r" 'select(.scenario==$s and .rep==$r and .valid==true)' "$R" >/dev/null 2>&1 \
    && continue; echo "$s $r" >> "$Q"; done < "$J"
echo "$(date -Is) $T queued $(wc -l < "$Q") jobs" >> "$WORK/logs/$T/batch.log"
cand=(); [ -n "$CD" ] && cand=(--candidate-dir "$CD" --candidate-id "$CID")
worker() { local lane=$1 job s r log line; declare -A requeued
  while job=$(flock "$Q.lock" sh -c "head -1 '$Q'; sed -i 1d '$Q'") && [ -n "$job" ]; do
    [ -e "$STOP" ] && return 0
    read -r s r <<<"$job"; log=$WORK/logs/$T/$s.r$r.l$lane.log
    ( cd "$RUN/hegemon" && exec node "$RH/lanes-ender-eval.mjs" --site-ems-ui "$RUN" --out "$GATE" \
        --lineage $LINEAGE_LABEL --lane "$lane" --scenario "$s" --suite "$(suite_of "$s")" \
        --time-scale 8 --decision-interval-sim 15 --max-steps $STEPS "${cand[@]}" ) > "$log" 2>&1
    line=$(tail -1 "$log" | jq -c --argjson r "$r" '{rep:$r,scenario,composite,valid,breakdown,decisions,usd,wall_s,runId,lane,candidate,playbook}' 2>/dev/null)
    [ -n "$line" ] || line="{\"scenario\":\"$s\",\"rep\":$r,\"valid\":false,\"error\":true,\"log\":\"$log\"}"
    if grep -q "failed lanes-local.sh check, refusing to score" "$log" && [ "${requeued[$s.$r]:-0}" -lt 2 ]; then
      # A lane that fails its realism check under box load usually recovers within a minute: requeue the job
      # (at most twice) instead of leaving it for the next attempt.
      requeued[$s.$r]=$(( ${requeued[$s.$r]:-0} + 1 ))
      echo "$(date -Is) $T lane $lane failed its check ($s r$r): requeued after 60 s" >> "$WORK/logs/$T/batch.log"
      sleep 60; flock "$Q.lock" sh -c "echo '$s $r' >> '$Q'"; continue
    fi
    if grep -qE "inference provider unavailable|run finished after [0-9]+ step\(s\) \(error\)" "$log"; then
      line=$(jq -c '.valid=false | .model_error=true' <<<"$line")
      flock "$R.lock" sh -c "echo '$line' >> '$R'"
      echo "$(date -Is) $T model outage on lane $lane ($s r$r): backing off 120 s" >> "$WORK/logs/$T/batch.log"
      sleep 120; continue
    fi
    flock "$R.lock" sh -c "echo '$line' >> '$R'"
  done; }
for l in $(seq 0 $((NLANES-1))); do worker "$l" & sleep 3; done; wait
missing=0; while read -r s r; do [ -z "$s" ] && continue
  jq -e --arg s "$s" --argjson r "$r" 'select(.scenario==$s and .rep==$r and .valid==true)' "$R" >/dev/null 2>&1 || missing=$((missing+1))
done < "$J"
echo "$(date -Is) $T done, $missing job(s) without a valid row" >> "$WORK/logs/$T/batch.log"
[ "$missing" = 0 ]
