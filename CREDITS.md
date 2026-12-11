# Credits

Service City is Copyright (C) 2026 mroggia and licensed under the GNU Affero General Public License
v3.0 or later (`AGPL-3.0-or-later`, see [LICENSE](LICENSE)). It builds on the following work.

## 3D models and sprites

All packs are released under **Creative Commons Zero (CC0 1.0, public domain)**. Credit is not
required; it is given anyway. Each pack keeps its original `LICENSE.txt` in `assets/<pack>/`, and the
plugin archive carries them under `city/<pack>/` together with a generated `ASSETS_CREDITS` file.
Only part of each pack is kept; see [assets/README.md](assets/README.md).

| Pack | Author | Source | Licence |
|---|---|---|---|
| City Kit (Commercial) | Kenney | https://kenney.nl/assets/city-kit-commercial | CC0 1.0 |
| City Kit (Suburban) | Kenney | https://kenney.nl/assets/city-kit-suburban | CC0 1.0 |
| City Kit (Industrial) | Kenney | https://kenney.nl/assets/city-kit-industrial | CC0 1.0 |
| City Kit (Roads) | Kenney | https://kenney.nl/assets/city-kit-roads | CC0 1.0 |
| Nature Kit | Kenney | https://kenney.nl/assets/nature-kit | CC0 1.0 |
| Car Kit | Kenney | https://kenney.nl/assets/car-kit | CC0 1.0 |
| Mini Characters | Kenney | https://kenney.nl/assets/mini-characters | CC0 1.0 |
| Particle Pack | Kenney | https://kenney.nl/assets/particle-pack | CC0 1.0 |
| City Builder Bits | KayKit (Kay Lousberg) | https://github.com/KayKit-Game-Assets/KayKit-City-Builder-Bits-1.0 (also https://kaylousberg.itch.io/city-builder-bits) | CC0 1.0 |

The Nature Kit models were recoloured (`tools/fix-nature-kit.mjs`); no other file was modified.

## Libraries

Bundled into the plugin (their full licence texts ship in the plugin's `THIRD_PARTY_LICENSES`):

| Library | Licence | Source |
|---|---|---|
| three.js | MIT | https://threejs.org/ |
| three-bvh-csg | MIT | https://github.com/gkjohnson/three-bvh-csg |
| three-mesh-bvh | MIT | https://github.com/gkjohnson/three-mesh-bvh |

Provided by Grafana at runtime (not bundled):

| Library | Licence | Source |
|---|---|---|
| @grafana/data, @grafana/ui, @grafana/runtime, @grafana/schema | Apache-2.0 | https://github.com/grafana/grafana |
| React, @emotion/css | MIT | https://react.dev/, https://emotion.sh/ |

Used by the standalone demo app only:

| Library | Licence | Source |
|---|---|---|
| lil-gui | MIT | https://lil-gui.georgealways.com/ |

Build and test tooling (Vite, Vitest, webpack, Jest, Playwright, glTF Transform, TypeScript, ESLint
and the Grafana create-plugin scaffolding) is used during development only and is not distributed.
