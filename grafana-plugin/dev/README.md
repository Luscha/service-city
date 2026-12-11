# Local test stack

Grafana 11.1.0 with this plugin, fed by a Kubernetes cluster's Prometheus and Tempo through
`kubectl port-forward`. The defaults and the provisioned dashboards match the author's test cluster
(`dev-scw`); point it at yours with the variables below. Needs Docker with Compose, `kubectl` and
`python3`.

## Start

```sh
cd grafana-plugin
npm run build        # dist/ is mounted into Grafana
./dev/up.sh
```

`up.sh` runs `port-forward.sh` (two port-forwards on free local ports), then `docker compose` with
host networking. It prints the Grafana URL, e.g. `http://127.0.0.1:37681/d/service-city/service-city`.
Login is anonymous Admin, bound to 127.0.0.1 only.

| Variable | Default | |
|---|---|---|
| `KUBE_CONTEXT` | `dev-scw` | kubectl context |
| `KUBE_NAMESPACE` | `monitoring` | namespace of both services |
| `PROM_SVC` / `PROM_SVC_PORT` | `prometheus-prometheus` / `9090` | Prometheus service |
| `TEMPO_SVC` / `TEMPO_SVC_PORT` | `tempo-query-frontend` / `3200` | Tempo query frontend service |
| `GRAFANA_PORT` | a free port | local Grafana port |

- `dev/.state/env`: the chosen ports (`PROM_PORT`, `TEMPO_PORT`, `GRAFANA_PORT`).
- `dev/.state/pids`: PIDs of the two `kubectl port-forward` processes.

After `npm run build` just reload the browser; Grafana reads `dist/` on each request.

## Stop

```sh
./dev/down.sh
```

Stops the container (`docker compose -p servicecity-dev down`) and only the port-forward PIDs
recorded in `dev/.state/pids`, then removes `dev/.state/`.

## What is provisioned

- Data sources `Prometheus (dev-scw)` (uid `prometheus-devscw`) and `Tempo (dev-scw)` (uid
  `tempo-devscw`, service map and traces-to-metrics pointing at that Prometheus).
- Dashboard *Service City* (`/d/service-city`): the panel with RED, edges and traces from Tempo, the
  Kubernetes inventory from kube-state-metrics for the namespaces in `$namespace` (default
  `collector` and `core`), services traced over the last day (`inventoryTraces`), custom district rules
  (the `rules` option in the dashboard JSON) and trace walkers, plus a time series that follows
  `$service`.
- Dashboard *Service City: two panels* (`/d/service-city-pair`): two instances side by side
  (custom rules with names + RED labels; generic preset with the auto camera).

On another cluster, change the namespaces of the `namespace` variable and the custom district rules
to match your services, or switch the panel to the generic preset.
