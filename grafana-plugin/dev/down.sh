#!/usr/bin/env bash
# Stops the local Grafana and the port-forwards recorded by port-forward.sh (by PID only).
set -uo pipefail
cd "$(dirname "$0")"
[[ -f .state/env ]] && docker compose --env-file .state/env -p servicecity-dev down
if [[ -f .state/pids ]]; then
  while read -r pid; do
    [[ -n "$pid" ]] && kill "$pid" 2>/dev/null && echo "stopped port-forward $pid"
  done <.state/pids
fi
rm -rf .state
