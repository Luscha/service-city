# Changelog

All notable changes to Service City. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [semantic versioning](https://semver.org/).

## 1.5.1 (2027-01-01)

### Fixed

- Test dependencies pinned to patched versions (parse5 8.1.1, ws 8.23.4 through npm overrides), so
  the plugin lockfile has no high severity advisories. Nothing in the shipped plugin changes.

## 1.5.0 (2026-12-31)

### Changed

- Browser storage keys start with the plugin id (`luscha-servicecity-panel:registry:…` and
  `luscha-servicecity-panel:rows:…`). The values under the old `service-city:…` keys are moved once
  on the first load, so existing cities keep their layout.
- A service name that comes with more than one namespace label is one building per namespace
  instead of one merged building with averaged health. Service-graph edges, which carry no
  namespace, go to the namespace of their other end (or of a `client_`/`server_` namespace label);
  rows that cannot be told apart are left out and the tooltip says so. Cities where every name runs
  in one namespace keep their layout. The README's `errors` and `p95` queries now group by the
  namespace labels too.
- Without an inventory query, silent services stay as dark buildings only under the dashboard
  variable values they were seen with: switching e.g. `$namespace` drops the other namespace's
  buildings, also after a reload, and switching back restores them on their old plots. Registries
  from earlier versions belong to the variable values they are first loaded with.
- The *Request rate* and *Errors* link queries count only server and consumer spans, like the
  panel's queries, and *Errors* shows both parts of a building's error rate (`own spans` and
  `calls into it`), so Explore matches the building. Panels saved with the old default link queries
  get the new ones; link queries also take `${namespace}`.

### Fixed

- Queries that return no data show *No data* with a hint, and every building goes dark instead of
  keeping the last values and fires as if they were live. An empty Prometheus result (fields
  without rows) and a lone value without labels count as no data, not as a service.
- An open tooltip follows new data instead of keeping the values from when the pointer last moved.
- Without WebGL the panel says so instead of "An unexpected error happened". When the browser takes
  back a panel's WebGL context (Chrome keeps about 16 per page) the panel says so, redraws itself
  if the context comes back, and offers *Reload panel* otherwise.
- The plugin README no longer has an installation section; the project README keeps it.

## 1.4.0 (2026-12-21)

### Changed

- The city is laid out from a seed: double avenues only on the main axes, single streets elsewhere,
  some dead ends, and blocks and plots sized by district style (tight downtown blocks, long
  residential rows, big industrial yards). The same seed and services always give the same city.
  Existing cities are rearranged once by this release; growth stays append-only afterwards.
- New panel option *Layout seed* (under *Layout stability*, default `1`); changing it reshuffles
  the city without remounting the panel. In the demo, `?seed=` is the layout seed and `?data=` the
  seed of the generated services.

### Fixed

- The auto camera pulls back on long transitions and skips street shots at doors next to towers,
  so the tour no longer clips through buildings.

## 1.3.3 (2026-12-15)

### Changed

- *Low power* no longer bakes its walker and car sprites on the GPU after each mount: the plugin
  ships them pre-rendered (`city/sprites/`, about 6 MB) and loads them with the other assets, so
  people, cars and fire show with the city instead of half a minute later, without the bake's
  shader compile and stalls. The sprites look the same; hours between the shipped ones blend the
  two nearest. They are still baked in the browser when the shipped ones are missing or the tone
  mapping differs (the demo app's default). `stillStats` gains `phases.atlasLoad` and `sprites`
  (`atlas` or `bake`).
- *Low power* draws its still city with antialiasing (MSAA), so distant streets and roofs no longer
  look jagged; the still frame is redrawn rarely, so the cost is small.
- *Low power* draws no shadows: their shaders cost a Raspberry Pi seconds of compiling on every
  page load, which froze playlist slides. Full power keeps them.

### Fixed

- The plugin README lists every 3D asset pack with its author and download page.

## 1.3.2 (2026-12-14)

### Fixed

- The plugin README shows its screenshots in the Grafana plugin catalog (absolute image links).

## 1.3.1 (2026-12-14)

### Fixed

- *Low power* froze the page for seconds after each mount on a Raspberry Pi (30 s for the sprite
  bake, then several stalls of 1 to 13 s while shaders compiled). The city now shows first without
  shadows or sprite occlusion, as soon as its few shaders are compiled; shadows, occlusion and the
  sprites follow once theirs are ready. Shaders compile in the background before first use, the
  sprites are baked on a few offscreen pages read back without waiting for the GPU, in slices of a
  few milliseconds, and a redraw renders its shadow map, depth pass and frame in separate steps
  instead of blocking on the depth readback. The look and full power are unchanged.
- The panel element's `serviceCity.stillStats` now breaks the first mount down by phase (assets,
  layout, build, shader compiles, first frame, bake render/readback/CPU), says when the city, the
  full frame and the sprites appeared, and records the longest frame gap since mount.

## 1.3.0 (2026-12-14)

### Changed

- *Low power* is now a still city. The 3D scene is drawn only when something visible changes (new
  data, look or damage, resize, time of day, camera) instead of 20 times a second; walkers, cars,
  smoke and fire move as sprites rendered from the 3D models, on a 2D canvas above it at 24 fps, and
  hide behind buildings using the frame's depth. Still frames have shadows again. The auto camera
  cuts between views instead of flying. Labels, tooltips and the click menu are unchanged.
- *Redraw interval* and *Overlay fps* options (Performance, low power only): the least time between
  redraws caused by fire, damage or look changes (default 2 s, 0 for right away), and the sprite
  frame rate (default 24, 10 to 30) for browsers that spend too much CPU drawing the sprites.
- In low power, models of one asset kit share one texture, and the shadow map and depth pass are
  released after each frame: about 8 textures stay on the GPU instead of about 170.

### Fixed

- *Auto* chose full power in Firefox on a Raspberry Pi, which reports its GPU as "Generic Renderer"
  and has no `navigator.deviceMemory`. A Broadcom WebGL vendor, or "Generic Renderer" from an ARM SoC
  vendor, now means low power.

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
