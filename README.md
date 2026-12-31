# Service City

**A Grafana panel that draws your Tempo service graph as a living low-poly city.** Every service is
a building, service groups are districts, request rate sets the height, and errors and latency set
buildings on fire. Pedestrians walk the calls between services, and with Tempo they can replay real
traces.

![Service City in Grafana: about 200 services of a Kubernetes cluster as a city](docs/media/hero.jpg)

It reads the standard metrics of the Tempo metrics-generator (span metrics and service graphs)
through ordinary panel queries, so time range, refresh, variables and permissions all come from
Grafana. An optional inventory query (e.g. kube-state-metrics) adds the workloads that emit no traces.

- [Features](#features)
- [How data becomes a city](#how-data-becomes-a-city)
- [Requirements](#requirements)
- [Installation](#installation)
- [Configuration](#configuration)
- [Development](#development)
- [Building and releasing](#building-and-releasing)
- [Licence and credits](#licence-and-credits)

## Features

- **A city from the service graph.** Services become buildings, grouped into districts by
  namespace, name prefix or your own rules. Databases get an industrial quarter, messaging hubs
  become stations.
- **Deterministic, append-only growth.** Buildings are placed in first-seen order, so the city
  never reshuffles: new services are added at the edge of their district, existing ones never move.
  The order can be frozen in the dashboard so every viewer sees the same city.
- **RED-driven height and fire.** Request rate sets the building tier (five tiers on a log scale).
  Error rate and p95 latency, each against its own thresholds, bring smoke, then fire.
- **Damage stages.** A building that keeps failing chars, loses its windows and burns out to a
  shell; a recovering one cools down slowly. Fire trucks drive to the fire and onlookers gather.
- **Idle and untraced services.** Services seen before but without traffic in the range go dark.
  Workloads from the inventory that never appear in traces stand as grey shells in scaffolding,
  labelled "no traces", and never burn.
- **Walkers from traces.** Pedestrians walk door to door along service-graph edges at a rate
  proportional to the traffic. With a Tempo trace search they replay real traces hop by hop,
  queueing for slow spans and sprinting away from failed ones.
- **Labels, tooltip and links.** Floating labels show names, RED values or only incidents. Hover
  for details; click for Explore links (traces, request rate, errors) and to set a dashboard
  variable that other panels follow.
- **Auto camera.** An optional cinematic tour that cuts to new fires; any input pauses it.

| Auto camera tour | Catching fire and recovering | Walkers |
|---|---|---|
| ![The auto camera flies from an overview down to a burning building](docs/media/tour.gif) | ![A building catches fire from errors, a fire truck arrives, the building recovers](docs/media/fire-cycle.gif) | ![Pedestrians walking a sidewalk between services](docs/media/walkers.gif) |

| Fire on a failing service | Damage stages |
|---|---|
| ![A burning house with its incident label](docs/media/fire.jpg) | ![The same building healthy, burning, charred and burnt out](docs/media/damage-stages.jpg) |

| Labels with RED values | Workloads without traces |
|---|---|
| ![Labels with request rate, error ratio and p95](docs/media/labels.jpg) | ![Grey buildings in scaffolding labelled "no traces" next to traced and idle ones](docs/media/no-traces.jpg) |

| Tooltip | Click menu |
|---|---|
| ![Tooltip with district, kind, RED values and state](docs/media/tooltip.jpg) | ![Menu with View traces, Request rate, Errors and Follow in dashboard](docs/media/menu.jpg) |

## How data becomes a city

| City | Data |
|---|---|
| Building | A service: a `service` label in span metrics, a server or client in the service graph, or a row of the inventory query |
| District | The first matching district rule: databases, then the namespace label, then the name prefix (generic preset), or your own rules |
| Building kind | Databases from `connection_type="database"` edges, stations (gateways) for messaging hubs with three or more `messaging_system` edges, otherwise what the rule says |
| Height (tier 0 to 4) | Request rate on a log scale. *Auto* spreads the data's own range over five tiers, so a quiet cluster still has a skyline |
| Smoke | Error ratio or p95 latency (relative to a per-kind or per-rule baseline) past the smoke threshold |
| Fire | Past the fire threshold. A slow but working service keeps burning; it does not burn out |
| Burnt out | Errors at the fire threshold for longer than *Burnt out after*, or errors with every request gone |
| Dark | Known from earlier (the first-seen registry or a traced inventory query), no traffic in the range |
| Grey, in scaffolding, "no traces" | Listed by the inventory, never seen in traces |
| Walkers | Service-graph edges, at a rate proportional to the edge's request rate; strollers otherwise, mostly within their own district |
| Fire trucks, onlookers | Burning buildings |

Health uses the worse of the error ratio (span errors over requests, or failed service-graph edges
over inbound requests) and the p95 against its baseline. Stepping up is immediate; stepping down
waits for *Calm-down delay*, so a flickering metric does not make the city flicker.

**Stability.** The panel keeps a first-seen registry of services (name, kind, last tier and whether
the service was ever traced) per dashboard panel in the browser's local storage. The layout places
buildings in that order and grows from the previous layout, so a new service never moves an
existing one, and the same data, registry and *Layout seed* always give the same city. *Layout
stability › Frozen city* stores the registry in the dashboard instead, so every viewer sees the
same city.

## Requirements

- **Grafana 11.1.0 or later.**
- **Tempo with the metrics-generator** and both processors enabled, `service-graphs` and
  `span-metrics`, remote-writing to **Prometheus** (or Mimir, or any Prometheus-compatible store).
  The panel reads `traces_spanmetrics_calls_total`, `traces_spanmetrics_latency_bucket`,
  `traces_service_graph_request_total` and `traces_service_graph_request_failed_total`.
  ```yaml
  # Tempo
  metrics_generator:
    storage:
      remote_write:
        - url: http://prometheus:9090/api/v1/write
  overrides:
    defaults:
      metrics_generator:
        processors: [service-graphs, span-metrics]
  ```
- Optional: a **Tempo data source** for "View traces" and trace walkers.
- Optional: **kube-state-metrics** in Prometheus for the Kubernetes inventory.
- A browser with WebGL 2. The panel is a full 3D scene: a dedicated GPU helps with large cities.
  Without WebGL the panel says so. Browsers keep a limited number of WebGL contexts per page
  (Chrome about 16); a panel whose context the browser takes back says so, redraws itself if the
  browser returns it, and otherwise offers *Reload panel*.

## Installation

The plugin id is `luscha-servicecity-panel`. It is not signed yet, so Grafana must be told to load
it (see [Allow the unsigned plugin](#allow-the-unsigned-plugin)).

### (a) From a release zip

Download `luscha-servicecity-panel-<version>.zip` from the [releases page](https://github.com/Luscha/service-city/releases) and
unpack it into Grafana's plugin directory (`/var/lib/grafana/plugins` by default, `plugins` in
`[paths]` of `grafana.ini`):

```sh
unzip luscha-servicecity-panel-1.0.0.zip -d /var/lib/grafana/plugins/
# -> /var/lib/grafana/plugins/luscha-servicecity-panel/plugin.json
sudo systemctl restart grafana-server
```

### (b) Docker or Docker Compose, with a mounted folder

```yaml
services:
  grafana:
    image: grafana/grafana:11.1.0
    environment:
      GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS: luscha-servicecity-panel
    volumes:
      # the unpacked release zip, or grafana-plugin/dist from a build
      - ./luscha-servicecity-panel:/var/lib/grafana/plugins/luscha-servicecity-panel:ro
```

### (c) `GF_INSTALL_PLUGINS` with a zip URL

The Grafana Docker image installs plugins listed in `GF_INSTALL_PLUGINS` at start-up; for a plugin
outside the catalog give `<zip url>;<plugin id>`:

```yaml
    environment:
      GF_INSTALL_PLUGINS: "https://github.com/Luscha/service-city/releases/download/v1.0.0/luscha-servicecity-panel-1.0.0.zip;luscha-servicecity-panel"
      GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS: luscha-servicecity-panel
```

### Allow the unsigned plugin

Until the plugin is signed, list its id in the allow list, either as an environment variable

```sh
GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=luscha-servicecity-panel
```

or in `grafana.ini`:

```ini
[plugins]
allow_loading_unsigned_plugins = luscha-servicecity-panel
```

Restart Grafana; *Administration › Plugins* then lists Service City as unsigned.

## Configuration

Add a **Service City** panel and give it the queries below. All are **instant** queries over the
dashboard range (`$__range`); format *Table* or *Time series* both work. Use the data source
`-- Mixed --` when you add the Tempo traces query.

### Queries per role

Each query plays a role, chosen by its refId: a refId that is the role name (`rate`) or starts with
it (`rate2`, `rate_http`, `inventoryTraces`), or the refIds listed under *Data mapping › Queries for
"…"*. Queries named A to F fill `rate`, `errors`, `p95`, `edges`, `edgeErrors`, `traces` in that order.

A role can have several queries; their rows are merged per service: rates and error rates add up,
p95 takes the worst, the inventory is the union. **Any PromQL whose rows carry a `service` label
can feed a role** (`service_name` and `job` are accepted too, and `service_namespace`,
`k8s_namespace_name` or `namespace` as the namespace). Workload metrics carry `deployment`, `pod` or
similar instead: rename with `label_replace`, and strip pod hash suffixes with a regex, e.g.
`label_replace(x, "service", "$1", "pod", "(.+?)(-[a-z0-9]{8,10})?-[a-z0-9]{5}")`.

`rate` and `edges` alone are enough for a city; the others add health, the inventory adds the
workloads that do not emit traces.

A service name that comes with more than one namespace label is one building per namespace (until
1.4.0 they were merged into one, averaging their health). Rows of such a name without a namespace
label are never averaged across namespaces: a service-graph edge goes to the namespace of its other
end, or of its own `client_<label>` / `server_<label>` namespace label when Tempo's service graph is
configured with that dimension; rows that still cannot be told apart are left out, and the tooltip
of those buildings says so. That is why `errors` and `p95` above group by the namespace labels too;
queries grouped `by (service)` keep working for names that run in one namespace. When two namespaces
of a name land in the same district (custom rules), their buildings are labelled `name (namespace)`.

When the queries return no series (an empty result, which Prometheus answers with a frame that has
fields but no rows, or only a value without labels such as `sum(rate(...))` over nothing), the panel
says *No data* and every building it knows goes dark: old values and fires are never kept up as
live data. A failed query shows in the panel header as usual, and the city goes dark too unless
other queries still return data.

#### RED from the Tempo metrics-generator

| refId | Role | Query |
|---|---|---|
| `rate` | requests per second per service (building height) | `sum by (service, service_namespace, k8s_namespace_name) (rate(traces_spanmetrics_calls_total{span_kind=~"SPAN_KIND_SERVER\|SPAN_KIND_CONSUMER"}[$__range]))` |
| `errors` | failed requests per second (divided by `rate`) | `sum by (service, service_namespace, k8s_namespace_name) (rate(traces_spanmetrics_calls_total{span_kind=~"SPAN_KIND_SERVER\|SPAN_KIND_CONSUMER", status_code="STATUS_CODE_ERROR"}[$__range]))` |
| `p95` | p95 latency, seconds (see *p95 query unit*) | `histogram_quantile(0.95, sum by (service, service_namespace, k8s_namespace_name, le) (rate(traces_spanmetrics_latency_bucket{span_kind=~"SPAN_KIND_SERVER\|SPAN_KIND_CONSUMER"}[$__range])))` |
| `edges` | service-graph edges, requests per second | `sum by (client, server, connection_type) (rate(traces_service_graph_request_total[$__range]))` |
| `edgeErrors` | failed edge requests per second | `sum by (client, server, connection_type) (rate(traces_service_graph_request_failed_total[$__range]))` |

#### Traces from Tempo (optional)

| refId | Role | Query |
|---|---|---|
| `traces` | recent traces for walkers that replay them | Tempo data source, TraceQL `{}` (or e.g. `{ resource.service.namespace = "shop" }`), limit 50, table format *Traces* |

Turn on *Traces as walkers › Walkers follow real traces*. The Tempo data source for the walkers and
the *View traces* link is the one of this query unless you set another under *Links*.

#### Inventory (optional)

The inventory lists services that exist, whether or not they have traffic. Every row is a building;
values are ignored. Services that the inventory lists but no trace ever mentioned are drawn as
untraced ("no traces").

Kubernetes workloads from **kube-state-metrics**, with a dashboard variable `namespace`
(*Query* type, `label_values(kube_deployment_spec_replicas, namespace)`, multi-value):

```promql
# refId: inventory
max by (namespace, service) (
  label_replace(kube_deployment_spec_replicas{namespace=~"$namespace"}, "service", "$1", "deployment", "(.*)")
  or label_replace(kube_statefulset_replicas{namespace=~"$namespace"}, "service", "$1", "statefulset", "(.*)")
  or label_replace(kube_cronjob_info{namespace=~"$namespace"}, "service", "$1", "cronjob", "(.*)")
)
```

This assumes the workload is named like the `service.name` its traces report; if not, map one onto
the other with `label_replace`. Note that kube-state-metrics series carry a `service` label of their
own (the scrape target), which `label_replace` overwrites and `max by` then keeps.

Services seen in **span metrics over the last day**. A service that is quiet right now is then
known as traced, so it shows as idle (dark) rather than untraced:

```promql
# refId: inventoryTraces
count by (service) (last_over_time(traces_spanmetrics_calls_total[1d]))
```

An inventory query counts as traced when its refId contains `trace` or `span`, or when it is listed
under *Data mapping › Inventory queries from traces*. A service that was traced once stays traced in
the first-seen registry.

Keep this window short. `last_over_time` over a long range is expensive: on a busy Prometheus
`[7d]` took about 12 s where `[1d]` took 2 s, and Grafana sends all of the panel's queries in one
request, so the slowest one delays the whole city. A longer window is rarely needed, because the
first-seen registry already remembers every service across visits (and keeps it traced once seen).
If you do want a longer window, precompute it with a Prometheus recording rule and query that:

```yaml
groups:
  - name: service-city
    interval: 5m
    rules:
      - record: service:traces_spanmetrics_calls:count_over_time7d
        expr: count by (service) (last_over_time(traces_spanmetrics_calls_total[7d]))
```

```promql
# refId: inventoryTraces
service:traces_spanmetrics_calls:count_over_time7d
```

The panel also keeps the last query rows in the browser (`localStorage`, per dashboard, panel and
dashboard variable values, up to 24 h old, under 500 KB) and draws the city from them whenever the panel is loading and has no
city yet, marked *cached* until fresh rows replace it in place. Grafana 11 classic dashboards do not
mount a panel plugin until its first query has returned, so there the cache and the loading text
only show after an empty or failed first result; the first load is made fast by the short window
above.

### District rules

*Data mapping › District rules › Generic* works for any service graph: databases get a `databases`
district, then the namespace label decides, then the name prefix before the first `-`, `_` or `.`,
then `other`. *Custom* takes an ordered JSON list; the first matching rule wins:

| Field | Meaning |
|---|---|
| `match` | Regular expression on the service name |
| `district` | District name. May use `$1`… from `match` and `${namespace}`; a rule that needs a namespace the service lacks is skipped |
| `style` | `downtown`, `commercial`, `residential`, `industrial`, or `auto` (from the district name) |
| `kind` | `api`, `gateway`, `database`, `worker`, `collector`, `frontend`, or `auto` (inferred from the service graph, else `api`) |
| `onlyKind` | Apply only to services of this inferred kind (e.g. `database`) |
| `latencyBaselineMs` | Typical p95 for these services; latency smoke and fire are relative to it (batch jobs are slow by design) |

```json
[
  { "match": ".*", "onlyKind": "database", "district": "storage", "style": "industrial", "kind": "database" },
  { "match": "^(gateway|router)$", "district": "core", "style": "downtown", "kind": "gateway" },
  { "match": "^checkout-|^cart-|^payment-", "district": "shop", "style": "commercial", "kind": "api" },
  { "match": "^ingest-", "district": "ingest", "style": "industrial", "kind": "collector", "latencyBaselineMs": 60000 },
  { "match": "^([a-z]+)-", "district": "$1", "style": "auto", "kind": "auto" },
  { "match": ".*", "district": "other", "style": "residential", "kind": "auto" }
]
```

The rules apply to inventory services too, so name them so that traced and untraced workloads of
one group land in the same district.

### Panel options

![The panel editor with the inventory options](docs/media/options.jpg)

**Data mapping**

| Option | Default | Meaning |
|---|---|---|
| District rules | Generic | *Generic* preset or *Custom* JSON rules (above) |
| Custom rules (JSON) | the generic rules | Shown for *Custom* |
| Building height scale | Auto | *Auto*: the data's own log range over five tiers; *Decades*: <1, <10, <100… req/s; *Custom range* |
| Lowest / Highest tier at (req/s) | 0.01 / 1000 | Range for *Custom range* |
| p95 query unit | seconds | Unit of the `p95` query result |
| Queries for "rate", "errors", "p95", "edges", "edgeErrors", "traces", "inventory" | empty | Comma-separated refIds per role; empty: refIds named like the role (inventory: starting with `inventory`), then A..F |
| Inventory queries from traces | empty | Inventory refIds whose services count as traced; empty: those containing `trace` or `span` |

**Health thresholds**

| Option | Default | Meaning |
|---|---|---|
| Smoke at error rate | 0.02 | Error ratio (0..1) at which smoke starts |
| Fire at error rate | 0.08 | Error ratio at which the building catches fire |
| Smoke at p95 × baseline | 2.5 | p95 as a multiple of the kind's (or rule's) baseline |
| Fire at p95 × baseline | 6 | |
| Burnt out after (s of failing) | 45 | Seconds of error-driven fire before the building burns out |
| Calm-down delay (s) | 3 | Seconds below the lower band before a building steps down |

Latency baselines per kind: api 250 ms, gateway 150 ms, frontend 400 ms, database 40 ms, worker 3 s,
collector 300 ms.

**Layout stability**

| Option | Meaning |
|---|---|
| Layout seed | Any number or word, default `1`. Picks the street grid, block sizes and where each district starts; the same seed and services always give the same city, another seed reshuffles it |
| Frozen city | The first-seen registry as JSON. Empty: each browser keeps its own. *Freeze current city* copies the live one in |

Without an inventory query the registry also keeps services that have no data now, as dark
buildings, but only under the dashboard variable values they were seen with (the variables the
panel's queries use, e.g. `$namespace`). Switching the variable drops the other value's buildings,
also after a reload; switching back brings them back on their old plots. Dashboards whose queries
use no variables keep every known service. A registry from 1.4.0 or earlier is assigned to the
variable values it is first loaded with after the upgrade.

Browser storage keys start with the plugin id: `luscha-servicecity-panel:registry:<dashboard>:<panel>`
and `luscha-servicecity-panel:rows:<dashboard>:<panel>`. Values under the keys of 1.4.0 and earlier
(`service-city:…`) are moved once on the first load, so existing layouts stay as they are.

**Links**

| Option | Default | Meaning |
|---|---|---|
| Tempo data source | empty: the first Tempo query's | Optional override for *View traces* and trace walkers. A uid, a name or text with variables, e.g. `Tempo - ${env}` |
| Prometheus data source | empty: the first Prometheus query's | Optional override for *Request rate* and *Errors*. A uid, a name or text with variables, e.g. `Prometheus - ${env}` |
| Request rate link query | own server and consumer spans, falling back to the service graph | PromQL opened in Explore; `${service}` is the service name, `${namespace}` its namespace label (empty without one) |
| Errors link query | two series: `own spans` and `calls into it` | The building's error rate is the larger of its own server and consumer spans' error ratio and the failed share of the service-graph calls into it (`traces_service_graph_request_failed_total{server=…}` / `traces_service_graph_request_total{server=…}`); the default shows both, so services without own spans (databases) match too |
| Dashboard variable | `service` | *Follow in dashboard* sets it to the clicked service |

By default the links and the trace walkers follow the data source of the panel's own queries (the
first Tempo query, the first Prometheus query), so they track whatever those queries use, variables
included. The two options are only overrides. Grafana does not interpolate panel options, so the panel
interpolates them itself on every render (variables, then the data source by uid or name). An override
that matches no data source of the right type is not replaced by the queries' one: the link is
disabled and its tooltip says what was not found.

**One dashboard, several environments**

Name the data sources `Prometheus - Prod`, `Prometheus - Test SCW`, `Tempo - Prod` and
`Tempo - Test SCW`, then add three variables:

| Variable | Type | Setting |
|---|---|---|
| `env` (label *Environment*) | Custom | `prod : Prod,test : Test SCW` |
| `prometheus` (hidden) | Data source, type Prometheus | Regex `/^Prometheus - ${env}$/` |
| `tempo` (hidden) | Data source, type Tempo | Regex `/^Tempo - ${env}$/` |

Point the queries at `${prometheus}` and `${tempo}`, and leave both data source options of the panel
empty: the links and the walkers follow the queries, and the *Environment* switch drives everything.
The two hidden variables are needed because Grafana only resolves a query's data source reference when
it starts with `$`; `Prometheus - ${env}` works for single-data-source panels but not for `-- Mixed --`.
The panel options have no such limit, so an override can be written as `Tempo - ${env}`.

**View**

| Option | Default | Meaning |
|---|---|---|
| Labels | Incidents only | *Off*, *Names*, *Names + RED*, *Incidents only* |
| Auto camera | off | Tour that visits incidents; any input pauses it |
| Resume tour after idle (s) | 30 | |
| Time of day | Fixed, 10.5 h | Or *Follow the clock* |

**Performance**

| Option | Default | Meaning |
|---|---|---|
| Power mode | auto | *Low power* draws a still city for weak GPUs (see below); *Auto* picks it on V3D/VideoCore/Broadcom, Mali, Adreno, PowerVR and software renderers, or with 4 GB of memory or less |
| Redraw interval (s) | 2 | Low power only: least time between redraws of the still picture caused by fires, damage or look changes; 0 redraws right away |
| Overlay fps | 24 | Low power only: frame rate of the walker, car, smoke and fire sprites (10 to 30) |
| Max walkers | 160 | Pedestrian population |
| Walker animation rate (Hz) | 30 | |
| Full detail within / Frozen beyond | 18 / 55 | Walker animation LOD distances (city tiles) |
| Walker shadows | off | |
| Fire particle budget | 2500 | |
| Shadow quality | medium | off, low, medium, high |
| Cars | 24 | |
| Max pixel ratio | 1.5 | Caps the render resolution on high-DPI screens |

**Traces as walkers**

| Option | Default | Meaning |
|---|---|---|
| Walkers follow real traces | off | Needs the `traces` query; falls back to service-graph walkers |
| Traces fetched per refresh | 12 | |

The panel renders only while it is on screen and the browser tab is visible. On a desktop GPU a
city of about 200 services, 160 walkers and 24 cars runs at 60 fps at 1600×900.

Low power (a Raspberry Pi driving a playlist, for example) is a *still city*. A GPU that needs a
quarter of a second for one frame of the city cannot animate it, so the panel stops trying:

- The 3D scene is drawn once when the city is built and again only when something visible changes:
  new data, a building's look or damage stage, a resize, the time of day, or a camera move. Camera
  drags redraw at most twice a second and once more when they stop; damage and look changes at most
  once per *Redraw interval*.
- Walkers, cars, smoke and fire move on a 2D canvas above that frame at *Overlay fps*, on the CPU.
  The simulation is the same as in full mode. Walker and car sprites ship pre-rendered from the 3D
  models (13 characters in 8 directions with walk, idle and sitting poses; every car in 16
  directions) and are scaled by distance; smoke and fire use the particle sprites. Each still frame also
  draws a half-size depth pass, so sprites hide behind buildings, trees and hills.
- Still frames are antialiased and have no shadows (their shaders took a Raspberry Pi seconds to
  compile on every page load). Models of one asset kit share a single texture: about 8 textures
  stay on the GPU instead of about 170.
- The auto camera cuts between views (incidents first, as usual) instead of flying, and skips
  street-level shots.
- Labels, tooltips and the click menu work as in full mode.

Low power also overrides the options above while it is active, without changing them: pixel ratio
1, no fire lights, a low-power GPU request, at most 30 walkers, 300 fire particles
and 6 cars, and burnt-out buildings keep the damage shader but skip the cut-out shell. In *Auto*,
the panel editor shows which mode this browser runs in and why. Firefox hides the GPU name behind
"Generic Renderer" and has no `navigator.deviceMemory`; there the WebGL vendor decides (Broadcom, or
another ARM SoC vendor, means low power).

## Development

The repository has two parts that share one city core:

- `src/`: the core (layout, world, NPCs, incidents, auto camera, labels) and a standalone demo app
  with fake data and a control panel;
- `grafana-plugin/`: the Grafana panel, which imports the core through the `@city/*` alias;
- `assets/`: the CC0 model packs ([assets/README.md](assets/README.md)); `tools/`: asset, screenshot
  and media scripts; `docs/media/`: the images in this README.

Node 22 or later.

### Demo app

```sh
npm install
npm run dev          # Vite; open the printed URL
npm test             # Vitest: layout, incidents, auto camera
npm run typecheck
npm run build
```

URL parameters: `seed` (layout seed), `data` (seed of the generated services), `n` (number of services), `labels` (`off|names|red|incidents`), `auto=1`
(auto camera), `shadows`, `ao=1`, `nogui`, `debug=damage` (the damage stages side by side),
`power=low` (the still city of low power; add `tone=AgX&exposure=1` for the shipped sprites).

![The demo app with its control panel](docs/media/demo.jpg)

### Plugin

```sh
cd grafana-plugin
npm install
npm run dev          # webpack watch build into dist/
npm test             # Jest: data frames -> city, against frames recorded from a real cluster
npm run typecheck
npm run lint
npm run build        # dist/: module.js, plugin.json, README, CHANGELOG, LICENSE, img/, city/ assets,
                     #        THIRD_PARTY_LICENSES, ASSETS_CREDITS
npm run manifest     # regenerate assets-manifest.json when the core starts using other models
```

How the core is shared:

- `@city/*` resolves to `../src/*`: a `paths` entry in `tsconfig.json`, an alias in
  `webpack.config.ts` and a `moduleNameMapper` in `jest.config.js`. Nothing is copied or forked.
- `three`, `three-bvh-csg` and `three-mesh-bvh` are aliased to the plugin's `node_modules` so the
  core and the panel bundle a single three.js.
- `CityApp` (`src/app/cityApp.ts`) is the embeddable unit: one per panel, bound to a container. It
  applies refreshed data through `update()` (metrics only, no scene rebuild, unless the set of
  services or their tiers or districts changed, in which case the city grows append-only), and
  `dispose()` frees GPU resources, observers, listeners and the WebGL context.
- Assets: `assets-manifest.json` lists the models and sprites the core can load; the build copies
  them to `dist/city/`, served at `public/plugins/<plugin id>/city/`.
- Low power sprites: `assets/sprites/` holds the walker and car sheets pre-rendered for a few hours
  (lossless WebP and `manifest.json`), shipped as `city/sprites/`. They are generated, not drawn:
  after changing `src/app/sprites.ts`, `src/world/environment.ts`, `src/world/assets.ts`, the
  character or car models or three.js, run `npm run sprites` in the repo root (Playwright's Chromium
  with SwiftShader, so any machine gives the same images) and commit the result; a Vitest check
  fails while they are stale. `npm run sprites -- --check` also reports how far the blends between
  hours are from exact bakes, and `node tools/compare-sprites.mjs [chromium|firefox] [hour...]`
  compares the shipped sprites with a runtime bake in the demo app.
- Plugin code: `src/module.ts` (options), `src/components/CityPanel.tsx` (panel, tooltip, menu),
  `src/data/` (frames → rows, roles, district rules, mapping, first-seen registry, links, trace
  walkers). `src/__fixtures__/` holds frames recorded from a real cluster through Grafana's
  `/api/ds/query`, with the custom rules the tests apply to them.

The plugin id `luscha-servicecity-panel` appears in `src/plugin.json` (code reads it through
`src/constants.ts`), `dev/docker-compose.yaml` and the panel `type` in
`dev/provisioning/dashboards/*.json`.

### Local stack against your own cluster

`grafana-plugin/dev/` runs Grafana 11.1.0 in Docker with the freshly built plugin, fed by a
cluster's Prometheus and Tempo through `kubectl port-forward`. It needs Docker with Compose,
`kubectl` and `python3`.

```sh
cd grafana-plugin
npm run build                      # dist/ is mounted into Grafana
KUBE_CONTEXT=my-cluster KUBE_NAMESPACE=monitoring \
PROM_SVC=prometheus-operated PROM_SVC_PORT=9090 \
TEMPO_SVC=tempo-query-frontend TEMPO_SVC_PORT=3200 \
  ./dev/up.sh                      # prints e.g. http://127.0.0.1:37681/d/service-city/service-city
./dev/down.sh                      # stops Grafana and only the port-forwards it started
```

- `port-forward.sh` opens the two port-forwards on free local ports and records them in
  `dev/.state/env` (`PROM_PORT`, `TEMPO_PORT`, `GRAFANA_PORT`; set `GRAFANA_PORT` to choose one)
  and their PIDs in `dev/.state/pids`.
- Grafana runs with host networking, bound to 127.0.0.1, with anonymous Admin access.
- It provisions a Prometheus and a Tempo data source, the dashboard *Service City* (all roles,
  custom district rules, a `namespace` variable for the inventory, trace walkers and a time series
  that follows `$service`) and *Service City: two panels* (two instances side by side).
- After `npm run build`, reload the browser; Grafana reads `dist/` on each request.

The defaults (context `dev-scw`, namespace `monitoring`, the services above) and the provisioned
dashboards match the author's test cluster; [grafana-plugin/dev/README.md](grafana-plugin/dev/README.md)
has the details.

### Screenshots and media

```sh
npm run media                       # everything in docs/media/ and the catalog screenshots
node tools/media.mjs grafana tour   # one part (grafana | demo) and/or named items
```

It drives the local Grafana and the demo with Playwright. GIFs are rendered frame by frame with a
fixed time step and encoded with ffmpeg (palettegen/paletteuse); stills go through ImageMagick.

## Building and releasing

1. Update the version in `grafana-plugin/package.json` (and the root `package.json`) and add a
   section to [CHANGELOG.md](CHANGELOG.md). `plugin.json` takes the version and date from
   `package.json` at build time.
2. Build and test:
   ```sh
   cd grafana-plugin && npm ci && npm run typecheck && npm run lint && npm test && npm run build
   ```
3. Sign (optional, Node 24.5 or later, a Grafana Cloud access policy token with the `plugins:write`
   scope, from an organization whose slug is `luscha`): `GRAFANA_ACCESS_POLICY_TOKEN=… npm run sign`,
   adding `-- --rootUrls https://grafana.example.com` for a private signature. The release workflow
   signs when the repository secret `GRAFANA_ACCESS_POLICY_TOKEN` is set: privately for the root URLs
   in the repository variable `GRAFANA_ROOT_URLS`, or with the community signature when the variable
   `GRAFANA_COMMUNITY_SIGNATURE` is `true` (only once the catalog has accepted the plugin). Without a
   signature, users need the [unsigned-plugin allow list](#allow-the-unsigned-plugin).
4. Package: the archive must contain one folder named after the plugin id.
   ```sh
   cp -r dist luscha-servicecity-panel
   zip -qr luscha-servicecity-panel-1.0.0.zip luscha-servicecity-panel
   sha1sum luscha-servicecity-panel-1.0.0.zip > luscha-servicecity-panel-1.0.0.zip.sha1
   rm -r luscha-servicecity-panel
   ```
5. Publish the zip as a release asset and tag the commit `v1.0.0`.

## Licence and credits

Copyright (C) 2026 mroggia.

Service City is free software: you can redistribute it and/or modify it under the terms of the GNU
Affero General Public License as published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version (SPDX: `AGPL-3.0-or-later`). It is distributed in
the hope that it will be useful, but WITHOUT ANY WARRANTY. See [LICENSE](LICENSE).

The 3D models and sprites are CC0 packs by **Kenney** (City Kit Commercial, Suburban, Industrial
and Roads, Nature Kit, Car Kit, Mini Characters, Particle Pack) and **KayKit** (City Builder Bits).
The plugin bundles three.js, three-bvh-csg and three-mesh-bvh (MIT) and runs on Grafana's
Apache-2.0 packages; the demo uses lil-gui (MIT). [CREDITS.md](CREDITS.md) has sources and
licences; the plugin archive carries `THIRD_PARTY_LICENSES` and `ASSETS_CREDITS`.
