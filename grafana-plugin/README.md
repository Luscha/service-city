# Service City

A Grafana panel that draws your Tempo service graph as a living low-poly city. Every service is a
building, service groups are districts, request rate sets the height, and errors and latency set
buildings on fire. Pedestrians walk the calls between services; with Tempo they can replay real
traces.

![Service City: the services of a cluster as a city](https://raw.githubusercontent.com/Luscha/service-city/main/grafana-plugin/src/img/screenshots/overview.jpg)

It reads the standard metrics of the Tempo metrics-generator (span metrics and service graphs)
through ordinary panel queries, so time range, refresh and permissions all come from Grafana.

## Features

- **City from the service graph**: districts by namespace, name prefix or your own rules; databases
  and messaging hubs get their own building kinds.
- **Deterministic, append-only growth**: buildings keep their place as new services appear; the
  layout can be frozen in the dashboard.
- **RED-driven height and fire**: request rate sets the height; error ratio and p95 latency bring
  smoke, fire and, for lasting failures, burnt-out shells. Idle services go dark.
- **Inventory**: every Kubernetes workload gets a building; the ones that emit no traces stand grey
  in scaffolding, labelled "no traces".
- **Walkers** along service-graph edges or replaying real traces, **labels**, a **tooltip**, a
  **click menu** with Explore links, and an optional **auto camera** that cuts to new fires.

![A building on fire](https://raw.githubusercontent.com/Luscha/service-city/main/grafana-plugin/src/img/screenshots/fire.jpg)

![Workloads without traces](https://raw.githubusercontent.com/Luscha/service-city/main/grafana-plugin/src/img/screenshots/no-traces.jpg)

## Requirements

- Grafana 11.1.0 or later, and a browser with WebGL 2. Browsers keep a limited number of WebGL
  contexts per page (Chrome about 16): with more 3D panels on one dashboard, the panels that lose
  theirs say so and offer a reload.
- Tempo's metrics-generator with the `service-graphs` and `span-metrics` processors, writing to
  Prometheus.
- Optional: a Tempo data source (trace links and walkers), kube-state-metrics (inventory).

## Queries

Add these queries to the panel as **instant** queries (data source `-- Mixed --` if you include
Tempo). Each refId names the query's role; a role may have several queries (`rate`, `rate2`, …).

| refId | Query |
|---|---|
| `rate` | `sum by (service, service_namespace, k8s_namespace_name) (rate(traces_spanmetrics_calls_total{span_kind=~"SPAN_KIND_SERVER\|SPAN_KIND_CONSUMER"}[$__range]))` |
| `errors` | `sum by (service, service_namespace, k8s_namespace_name) (rate(traces_spanmetrics_calls_total{span_kind=~"SPAN_KIND_SERVER\|SPAN_KIND_CONSUMER", status_code="STATUS_CODE_ERROR"}[$__range]))` |
| `p95` | `histogram_quantile(0.95, sum by (service, service_namespace, k8s_namespace_name, le) (rate(traces_spanmetrics_latency_bucket{span_kind=~"SPAN_KIND_SERVER\|SPAN_KIND_CONSUMER"}[$__range])))` |
| `edges` | `sum by (client, server, connection_type) (rate(traces_service_graph_request_total[$__range]))` |
| `edgeErrors` | `sum by (client, server, connection_type) (rate(traces_service_graph_request_failed_total[$__range]))` |
| `traces` (optional) | Tempo, TraceQL `{}`, limit 50, table format *Traces* |
| `inventory` (optional) | `max by (namespace, service) (label_replace(kube_deployment_spec_replicas{namespace=~"$namespace"}, "service", "$1", "deployment", "(.*)") or label_replace(kube_statefulset_replicas{namespace=~"$namespace"}, "service", "$1", "statefulset", "(.*)") or label_replace(kube_cronjob_info{namespace=~"$namespace"}, "service", "$1", "cronjob", "(.*)"))` |
| `inventoryTraces` (optional) | `count by (service) (last_over_time(traces_spanmetrics_calls_total[1d]))`: services traced over the last day show as idle, not untraced. Keep the window short (a `[7d]` took 12 s, `[1d]` 2 s); for longer ones use a recording rule, see the repository README |

`rate` or `edges` alone is enough for a city. Any PromQL whose rows carry a `service` label can
feed a role. Queries named A..F are taken in the order of the table.

## How data becomes a city

- **Districts** come from ordered rules (*Data mapping › District rules*): the generic preset uses
  database edges, then the namespace label, then the name prefix; *Custom* takes a JSON list of
  `{match, district, style, kind, onlyKind, latencyBaselineMs}`.
- **Height**: request rate on a log scale, five tiers.
- **Health**: the worse of the error ratio and p95 against a per-kind baseline, with the thresholds
  under *Health thresholds*.
- **Stability**: buildings are placed in first-seen order, stored per browser; *Layout stability ›
  Frozen city* pins that order in the dashboard. *Layout seed* picks the street grid and block
  sizes: change it to reshuffle the city.
- **Silent services** stay as dark buildings, but only under the dashboard variable values they
  were seen with: switching e.g. `$namespace` drops the other namespace's buildings, also after a
  reload, and switching back brings them back on their old plots.
- **Same name, several namespaces**: a service name that comes with more than one namespace label
  (`service_namespace`, `k8s_namespace_name` or `namespace`) is one building per namespace. Rows
  without a namespace label for such a name are never averaged across them: a service-graph edge
  goes to the namespace of its other end (or of its `client_`/`server_` namespace label, if Tempo
  adds one), anything else is left out and the tooltip says so. Group `errors` and `p95` by the
  namespace labels, as above, so they can be told apart.
- **No data**: when the queries return no series (an empty result, or only a value without
  labels), the panel says *No data* and every building goes dark; old values and fires are never
  kept up as live. Query errors show in the panel header as usual.

Hover a building for its RED values and state; the tooltip follows new data while it is open. Click
it for *View traces*, *Request rate*, *Errors* and *Follow in dashboard*. *Request rate* and
*Errors* open Explore with the same `span_kind` filter as the queries above. *Errors* shows the two
series the building's error rate is the larger of: `own spans` (its server and consumer spans'
error ratio) and `calls into it` (the failed share of the service-graph calls into it), so services
without own spans, such as databases, match too. Link queries take `${service}` and `${namespace}`.

![Tooltip](https://raw.githubusercontent.com/Luscha/service-city/main/grafana-plugin/src/img/screenshots/tooltip.jpg)

## Documentation

Full documentation, every option and the development setup: the [project README](https://github.com/Luscha/service-city#readme).

## Licence and credits

Copyright (C) 2026 mroggia. Licensed under the GNU AGPL v3.0 or later (`AGPL-3.0-or-later`, see
`LICENSE`).

3D models and sprites are CC0 (public domain) packs; credit is not required and is given anyway.
Each pack's licence ships under `city/<pack>/`, and `ASSETS_CREDITS` lists them all.

| Pack | Author | Download |
|---|---|---|
| City Kit (Commercial) | Kenney | https://kenney.nl/assets/city-kit-commercial |
| City Kit (Suburban) | Kenney | https://kenney.nl/assets/city-kit-suburban |
| City Kit (Industrial) | Kenney | https://kenney.nl/assets/city-kit-industrial |
| City Kit (Roads) | Kenney | https://kenney.nl/assets/city-kit-roads |
| Nature Kit | Kenney | https://kenney.nl/assets/nature-kit |
| Car Kit | Kenney | https://kenney.nl/assets/car-kit |
| Mini Characters | Kenney | https://kenney.nl/assets/mini-characters |
| Particle Pack | Kenney | https://kenney.nl/assets/particle-pack |
| City Builder Bits | KayKit (Kay Lousberg) | https://github.com/KayKit-Game-Assets/KayKit-City-Builder-Bits-1.0 |

Bundled libraries (three.js, three-bvh-csg, three-mesh-bvh; MIT): see `THIRD_PARTY_LICENSES`.
