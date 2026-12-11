# Assets

All CC0 1.0 (public domain). Each pack keeps its original `LICENSE.txt` next to its files.
Machine-readable index: `catalog.json` (regenerate with `npm run catalog`; one entry per model with
category, tags, bounding box in metres, triangle count, animation clips).
Contact sheets: `../tools/preview/contact-*.png` (regenerate with `npm run preview`).

Everything is glTF/GLB. glTF units are metres; "1 unit" below means one tile of the Kenney City Kit grid.
Models are Y-up, origin at the footprint centre on the ground (y=0), and (rotY=0) **front/door/hood/face
points +Z** for buildings, cars and characters. `road-straight` runs along **X**. The City Kit GLBs
reference `Textures/colormap.png` relative to the GLB, so keep each `models/` folder intact.

## Packs

| Pack (dir) | Source | Contents kept | Native grid / scale |
|---|---|---|---|
| `kenney-city-kit-commercial` | https://kenney.nl/assets/city-kit-commercial | 41: shops/offices `building-a..n`, `building-skyscraper-a..e` (2.9-5.5 high), `low-detail-building-*` (simplified blocks), awnings/parasols | tile 1 x 1; footprints ~0.9-1.4 (wide ones 1.6-2.3), heights 0.9-5.5 |
| `kenney-city-kit-suburban` | https://kenney.nl/assets/city-kit-suburban | 40: houses `building-type-a..u` (0.7-1.2 high), fences, paths/driveways, 2 trees, planter | footprint ~1.0-1.8 x 0.9-1.4 (a house overhangs a 1-unit tile; give it ~1.5 x 1) |
| `kenney-city-kit-industrial` | https://kenney.nl/assets/city-kit-industrial | 37: factories/warehouses `building-a..t`, chimneys, tanks, water tower, windmill, containers, solar panels | footprints 0.9-2.1, heights 1.0-2.3 |
| `kenney-city-kit-roads` | https://kenney.nl/assets/city-kit-roads | 95: straight, bend (1x1), curve (2x2), crossroad, T (`road-intersection`), split (1x2), crossing, roundabout (3x3), end, square/plaza, `tile-low` (pavement), `tile-high` (0.25 plinth), slopes, bridge, driveways, `*-barrier` variants, lamps, traffic lights, signs, cones, dumpster, power poles | **tile 1 x 1**, road surface at y=0.02, barrier variants 0.08 |
| `kenney-nature-kit` | https://kenney.nl/assets/nature-kit | 329: 63 trees (incl. fall/dark/palm/pine), bushes, flowers, grass, `ground_grass`/path/river tiles, cliffs, `platform_*`, rocks/stones, fences, bridges, crops, logs, tents | ground/path/river/cliff tiles are 1 x 1 (matches road grid); trees 1.1-1.7 high |
| `kenney-car-kit` | https://kenney.nl/assets/car-kit | 50: sedan, sports, hatchback, suv, taxi, police, van, delivery, truck, garbage truck, firetruck, ambulance, tractors, karts, race car; wheels; debris-* pieces; cone, box | ~1.5 wide x 2.5-3.5 long x 1.3-1.8 high (real-life size, **not** city-tile size) |
| `kenney-mini-characters` | https://kenney.nl/assets/mini-characters | 20 rigged characters (civilians `character-male-a..g`, `female-a..f`; also alien, knight, raider, robot, soldier, worker, zombie). Weapons/aids/wheelchairs were dropped | ~0.67-0.85 high, rest pose 0.77 wide (arms out), ~800 tris each |
| `kenney-particle-pack` | https://kenney.nl/assets/particle-pack | 37 transparent 512x512 PNG sprites: `fire_01-02`, `flame_01-06`, `smoke_01-10`, `spark_01-07`, `scorch_01-03`, `flare_01`, `light_01-03`, `circle_01-05`, `dirt_01-03` | white/grey on alpha: tint in the shader/material colour |
| `kaykit-city-builder-bits` | https://github.com/KayKit-Game-Assets/KayKit-City-Builder-Bits-1.0 (also https://kaylousberg.itch.io/city-builder-bits) | only 5 props: `bench`, `firehydrant`, `dumpster`, `trash_A/B` (bag piles). The rest of the pack was dropped (duplicates Kenney's, other palette) | KayKit's own tile is 2 x 2; props are tiny in absolute terms but read fine at the factors below |

License confirmation: every pack's `LICENSE.txt` states "Creative Commons Zero, CC0"; the Kenney asset pages and the
KayKit itch/GitHub pages say the same. Credit is not required.

## Scale factors for the composer

Reference grid = Kenney City Kit, 1 unit per road tile, factor 1.0 for all four City Kits.

| Asset | Factor | Result |
|---|---|---|
| City Kits (commercial, suburban, industrial, roads) | 1.0 | - |
| Car Kit vehicles | **0.30** | sedan ~0.45 x 0.77 x 0.39: one lane of a road tile. 0.5 is visibly too big |
| Mini Characters | **0.40-0.50** | 0.27-0.35 high: chibi next to a 0.39 car, ~1/4 of a mid-rise. 1.0 is a giant |
| Nature Kit ground/path/river/cliff/fence/bridge/platform | 1.0 | 1 x 1 tiles, align with the road grid |
| Nature Kit trees | **0.5-0.75** | native 1.1-1.7 high towers over houses (0.7-1.2). The Suburban `tree-large/small` (0.77/0.57) need no scaling |
| Nature Kit bushes/flowers/grass/rocks | 1.0 | small, fine |
| KayKit `bench` | 1.0-1.5 | 0.4-0.6 long, suits 0.4-0.5 scaled characters |
| KayKit `firehydrant`, `dumpster`, `trash_*` | 1.0 / 0.6 / 1.0 | Kenney's own `dumpster` (roads kit) is already at city scale, prefer it |
| Kenney road lamps/traffic lights/signs | 1.0 | 0.5-0.6 high; no scaling needed |

`../tools/preview/contact-scale.png` shows these factors composed on a road, and `contact-orient.png` shows the native
top-down orientation (+X right, +Z down).

## Characters (critical)

`kenney-mini-characters/models/character-*.glb`: shared skeleton layout and identical clip set (glTF has 2 skins per file).
Clips (32): `static, idle, walk, sprint, jump, fall, crouch, sit, drive, die, pick-up, emote-yes, emote-no,
holding-right, holding-left, holding-both, holding-right-shoot, holding-left-shoot, holding-both-shoot,
attack-melee-right, attack-melee-left, attack-kick-right, attack-kick-left, interact-right, interact-left,
wheelchair-sit, wheelchair-look-left, wheelchair-look-right, wheelchair-move-forward, wheelchair-move-back,
wheelchair-move-left, wheelchair-move-right`.
Durations: `idle` 1.33 s, `walk` 0.67 s, `sprint` 0.50 s (loop clips).
Use `SkeletonUtils.clone` per instance. All variants share one `colormap.png` so they batch well.
`die`, `emote-no`, `interact-*` are usable as panic/react animations when a service burns. 13 civilian variants (`male-a..g`, `female-a..f`) plus worker, soldier, etc.

## Patches applied to the files

- **Nature Kit** GLBs shipped with `metallicFactor=1` (renders black without an env map) and sRGB colours stored as
  linear (washed-out mint). `tools/fix-nature-kit.mjs` was run on them: metallic 0, correct sRGB->linear, and
  grass/leaf greens moved to the City Kit green (#61cb8b family) so ground and roofs agree. Idempotent. The original
  Kenney teal look is what `preview.png` in that folder shows.
- No other file was modified. The Kenney `models/` folders are the `GLB format` directory, unmodified apart from dropped files.

## Category map (catalog.json `category`)

building-small (suburban houses, small commercial, low-detail blocks), building-mid (commercial 1.2-2.0 high),
building-tall (commercial `l/m/n` and skyscrapers, >2.0), building-special (industrial buildings, chimneys, tanks,
water tower, windmill), road-straight/corner/junction/crossing/roundabout/end/slope/bridge/tile/misc,
nature-tree/bush/flower/grass/ground/path/water/cliff/rock/fence/bridge/crop/misc,
prop-streetlight/traffic-light/sign/construction/bin/trash/bench/hydrant/power/detail/industrial,
vehicle (+ vehicle-part for wheels and debris), character, effect (`tags[0]` = sprite kind).
Height tiers: <1.2 small, <2.0 mid, otherwise tall; `low-detail`, `skyscraper`, `barrier` etc. are in `tags`.

## Gaps (not covered by CC0 assets found)

- **Damaged / ruined / construction buildings**: none exist in these kits. Fake it: swap in `debris-*` car parts,
  `construction-barrier/fence/light/cone`, `scorch_*` decals, `statue_columnDamaged`, tint/darken the building, and
  tilt/sink it slightly. Kenney's Train Kit has damaged rails only.
- **Station-like building**: no station in any pack (Kenney Train Kit has trains/tram/rails but no station; not included). The industrial
  `building-*` (flat roofs, long low shapes such as `building-s`, `building-p`) are the closest stand-ins.
- **Bus**: none (use `delivery` / `van` scaled, or the Train Kit tram `train-tram-*`, not included).
- **Litter bin / park furniture**: only `dumpster`, bag piles, one bench. No fountain, playground, pavilion; Nature Kit has
  `statue_*`, `pot_*`, `tent_*`, `campfire_*`, `log_*`, `stump_*`, `sign` to dress parks.
- **Water**: river tiles only (Nature Kit `ground_river*`, `lily_*`); no lake or shoreline tiles.
- **Hills**: only cliff blocks/steps/corners (`cliff_*`), `platform_*`; no smooth terrain.
- **Fire/smoke**: only static sprites (no animated flipbook sheet). `flame_05/06` are tongue shapes, `fire_01/02` and
  `smoke_*` are puffs, `spark_*` are lightning-like arcs, `scorch_*` ground decals, `flare_01` glow. Animate scale/alpha/rotation in three.js and tint orange.
- **Animated vehicles/props, animals, people with seated/bus-stop poses**: none (characters have `sit` and `drive` clips though).
- **Window emissive/night textures**: none; buildings use a flat colormap, so night lighting must be faked.
