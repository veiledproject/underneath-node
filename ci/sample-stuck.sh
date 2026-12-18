#!/usr/bin/env bash
# Samples, once each, the Node.js processes that have run for 45 seconds
# or more, and writes their stacks to the file given, which a later step of
# the job prints. No test file or child of a test runs that long, so one
# that does is stuck; a test file whose own thread is stuck cannot say
# where, but its stacks can. macOS only: it uses the system's `sample`.
# It keeps what it has seen in a folder, since macOS's bash has no maps.
#
#     ci/sample-stuck.sh <file> &
set -u
out=$1
seen=$(mktemp -d)
: > "$out"
while sleep 5; do
  for pid in $(pgrep -x node || true); do
    if [ ! -e "$seen/$pid" ]; then
      echo "$SECONDS" > "$seen/$pid"
    elif [ ! -e "$seen/$pid.sampled" ] && [ $((SECONDS - $(cat "$seen/$pid"))) -ge 45 ]; then
      touch "$seen/$pid.sampled"
      {
        echo "=== $(date -u +%H:%M:%S) process $pid: $(ps -o command= -p "$pid" | cut -c1-300)"
        /usr/bin/sample "$pid" 1 -mayDie 2>&1 | sed -n '/^Call graph:/,/^Total number in stack/p' | head -200
      } >> "$out"
    fi
  done
done
