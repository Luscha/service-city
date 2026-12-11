# Changelog

All notable changes to Service City. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [semantic versioning](https://semver.org/).

## 1.0.0 (unreleased)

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
