#!/usr/bin/env bash
# Port-forwards + local Grafana 11.1.0 with the plugin from ../dist. Stop everything with ./down.sh.
set -euo pipefail
cd "$(dirname "$0")"
[[ -f ../dist/plugin.json ]] || { echo "build the plugin first: (cd .. && npm run build)" >&2; exit 1; }
[[ -s .state/pids ]] || ./port-forward.sh
docker compose --env-file .state/env -p servicecity-dev up -d
source .state/env
for _ in $(seq 1 60); do
  curl -fs "http://127.0.0.1:$GRAFANA_PORT/api/health" >/dev/null && break
  sleep 1
done
echo "Grafana: http://127.0.0.1:$GRAFANA_PORT/d/service-city/service-city"
