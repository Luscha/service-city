# Changelog

All notable changes to Service City. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [semantic versioning](https://semver.org/).

## 1.2.0 (2026-12-14)

### Added

- *Power mode* option (Performance): *Low power* runs the panel on weak GPUs such as a Raspberry Pi,
  with pixel ratio 1, no antialiasing, shadows or fire lights, at most 30 walkers, 300 particles and
  6 cars, no cut-out shells on burnt buildings and 20 fps. It overrides the performance options
  without changing them. *Auto* (default) picks it from the WebGL renderer (V3D, VideoCore, Mali,
  Adreno, PowerVR, llvmpipe, SwiftShader, softpipe) or with 4 GB of device memory or less.

## 1.1.1 (2026-12-14)

### Fixed

- With an inventory query, the inventory decides which services the city shows. The remembered layout
  keeps their order, kind and size but no longer brings back services that left the query's scope:
  narrowing a namespace filter now removes their buildings. Panels without an inventory keep quiet
  services alive as before.
- The "needs a query with refId" hint shows only when the panel has no such query. An empty refresh of
  a configured panel keeps the city on screen; before the first city it reads "No data in this time
  range."

## 1.1.0 (2026-12-11)

### Added

- The Tempo and Prometheus data source options accept a uid, a name, or text with dashboard variables
  (`Tempo - ${env}`, `${prometheus}`), resolved on every render, so one environment variable can drive
  the queries, the Explore links and the trace walkers. The option editor takes free text next to the
  picker.
- Empty data source options fall back to the data source of the first Tempo or Prometheus query of the
  panel, resolved through variables too. Dashboards need no extra configuration.
- An unknown name or a data source of the wrong type disables the link with the reason in a tooltip
  instead of opening a broken Explore URL.

## 1.0.0 (2026-12-11)

First public release of the Grafana panel plugin and the standalone demo.

### Added

- Panel that renders a Tempo service graph as a low-poly 3D city: services are buildings, service
  groups are districts, request rate sets the building tier.
- Deterministic, append-only growth: buildings are placed in first-seen order (per browser, or frozen
  in the dashboard), so existing buildings never move when new services appear.
- Health from RED metrics: smoke, fire and burnt-out shells driven by error rate and p95 latency,
  with hysteresis, per-kind latency baselines and panel thresholds; fire trucks and onlookers.
- Idle services (seen before, no traffic in the range) go dark instead of burning.
- Inventory query role: every known workload gets a building, e.g. from kube-state-metrics. Services
  that are in the inventory but were never seen in traces show as grey shells in scaffolding with a
  "no traces" label and tooltip, and never burn.
- Several queries per role (refIds `rate`, `rate2`, `rateSpans`, ...), merged per service.
- Pedestrians walking the service-graph edges, optionally replaying real Tempo traces; strollers
  favour their own district, and fill the city when there are no edges.
- Floating labels (names, RED values or incidents), hover tooltip, click menu with Explore links
  (traces, request rate, errors) and a dashboard variable to follow a service.
- Optional auto camera that tours the city and cuts to new fires.
- District rules: a generic preset (databases, namespace label, name prefix) and custom JSON rules.
- Performance options (walkers, animation LOD, particles, shadows, cars, pixel ratio); rendering
  pauses off screen and in hidden tabs; the shadow map refreshes at 30 Hz.
- Local development stack: Grafana 11.1.0 in Docker against a cluster's Prometheus and Tempo
  through `kubectl port-forward`.
- Licensed under AGPL-3.0-or-later; bundled third-party licences and CC0 asset credits ship in the
  plugin archive.
