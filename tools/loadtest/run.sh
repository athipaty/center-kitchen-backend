#!/bin/bash
# Load test in steps: the server alone on CPU core 0 (like Render's 1-CPU Standard plan), bots on cores 1-3.
# Steps add players every STEP_S seconds: 100, 250, 500, 750, 1000, 1250, 1500. Logs go to $OUT (default ./out).
cd "$(dirname "$0")/../.."
OUT=${OUT:-tools/loadtest/out}; STEP_S=${STEP_S:-45}; PORT=${PORT:-4100}; mkdir -p "$OUT"; rm -f "$OUT"/*.log
EMBER_MAX_PLAYERS=${EMBER_MAX_PLAYERS:-100000} EMBER_LAG_BUSY_MS=${EMBER_LAG_BUSY_MS:-100000} taskset -c 0 node tools/loadtest/server.js $PORT > "$OUT/server.log" 2>&1 & SRV=$!
sleep 2; start=0; core=1
for total in ${STEPS:-100 250 500 750 1000 1250 1500}; do
  add=$((total-start)); echo "$(date +%s%3N) step $total" >> "$OUT/steps.log"
  # split the new bots over the three bot cores
  for c in 1 2 3; do n=$(( add/3 + (c<=add%3 ? 1 : 0) )); [ $n -gt 0 ] && { taskset -c $c node tools/loadtest/bots.js http://127.0.0.1:$PORT $n $((start)) 15 > "$OUT/bots-$total-$c.log" 2>&1 & PIDS="$PIDS $!"; }; start=$((start+n)); done
  sleep $STEP_S
done
echo "$(date +%s%3N) end" >> "$OUT/steps.log"
kill $PIDS $SRV 2>/dev/null; true
