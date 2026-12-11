#!/usr/bin/env bash
# Opens kubectl port-forwards to a cluster's Prometheus and Tempo on free local ports.
# Writes the ports to .state/env and the kubectl PIDs to .state/pids (stop them with ./down.sh).
# Override the target with KUBE_CONTEXT, KUBE_NAMESPACE, PROM_SVC/PROM_SVC_PORT, TEMPO_SVC/TEMPO_SVC_PORT.
set -euo pipefail
cd "$(dirname "$0")"
CONTEXT="${KUBE_CONTEXT:-dev-scw}"
NAMESPACE="${KUBE_NAMESPACE:-monitoring}"
mkdir -p .state
if [[ -s .state/pids ]]; then
  echo "port-forwards already recorded in dev/.state/pids; run ./down.sh first" >&2
  exit 1
fi

free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'; }

forward() { # name service remotePort
  local port; port=$(free_port)
  nohup kubectl --context "$CONTEXT" -n "$NAMESPACE" port-forward --address 127.0.0.1 "svc/$2" "$port:$3" >".state/$1.log" 2>&1 &
  echo $! >>.state/pids
  for _ in $(seq 1 50); do
    if grep -q "Forwarding from" ".state/$1.log"; then echo "$port"; return; fi
    sleep 0.2
  done
  echo "port-forward $2 did not come up, see dev/.state/$1.log" >&2
  return 1
}

PROM_PORT=$(forward prometheus "${PROM_SVC:-prometheus-prometheus}" "${PROM_SVC_PORT:-9090}")
TEMPO_PORT=$(forward tempo "${TEMPO_SVC:-tempo-query-frontend}" "${TEMPO_SVC_PORT:-3200}")
GRAFANA_PORT="${GRAFANA_PORT:-$(free_port)}"
cat >.state/env <<ENV
PROM_PORT=$PROM_PORT
TEMPO_PORT=$TEMPO_PORT
GRAFANA_PORT=$GRAFANA_PORT
ENV
echo "Prometheus http://127.0.0.1:$PROM_PORT  Tempo http://127.0.0.1:$TEMPO_PORT  (PIDs: $(tr '\n' ' ' <.state/pids))"
