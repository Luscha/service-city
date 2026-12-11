// Scans assets/ and writes assets/catalog.json. Run: node tools/catalog.mjs
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = path.join(ROOT, 'assets');
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const r2 = (v) => Math.round(v * 1000) / 1000;

function mulVec(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}
function mulMat(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++)
      for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

// Bounds in scene space. Skinned meshes are posed through their skin (node rest pose),
// because their own node transform is ignored by glTF.
function measure(doc) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let tris = 0;
  const add = (p) => {
    for (let i = 0; i < 3; i++) {
      if (p[i] < min[i]) min[i] = p[i];
      if (p[i] > max[i]) max[i] = p[i];
    }
  };
  const visit = (node) => {
    const mesh = node.getMesh();
    if (mesh) {
      const skin = node.getSkin();
      const world = node.getWorldMatrix();
      let skinMats = null;
      if (skin) {
        const joints = skin.listJoints();
        const ibm = skin.getInverseBindMatrices()?.getArray();
        skinMats = joints.map((j, i) =>
          ibm ? mulMat(j.getWorldMatrix(), Array.from(ibm.subarray(i * 16, i * 16 + 16))) : j.getWorldMatrix());
      }
      for (const prim of mesh.listPrimitives()) {
        const pos = prim.getAttribute('POSITION');
        if (!pos) continue;
        const idx = prim.getIndices();
        if (prim.getMode() === 4) tris += (idx ? idx.getCount() : pos.getCount()) / 3;
        const J = skinMats && prim.getAttribute('JOINTS_0');
        const W = skinMats && prim.getAttribute('WEIGHTS_0');
        const v = [0, 0, 0];
        for (let i = 0; i < pos.getCount(); i++) {
          pos.getElement(i, v);
          if (J && W) {
            const j = [0, 0, 0, 0], w = [0, 0, 0, 0];
            J.getElement(i, j); W.getElement(i, w);
            const acc = [0, 0, 0];
            for (let k = 0; k < 4; k++) {
              if (!w[k]) continue;
              const p = mulVec(skinMats[j[k]], v[0], v[1], v[2]);
              acc[0] += p[0] * w[k]; acc[1] += p[1] * w[k]; acc[2] += p[2] * w[k];
            }
            add(acc);
          } else add(mulVec(world, v[0], v[1], v[2]));
        }
      }
    }
    node.listChildren().forEach(visit);
  };
  doc.getRoot().listScenes().forEach((s) => s.listChildren().forEach(visit));
  return { min, max, tris };
}

// [category, tags] from pack + model name.
function classify(pack, name, h) {
  const tier = (x) => (x < 1.2 ? 'building-small' : x < 2.0 ? 'building-mid' : 'building-tall');
  const lowDetail = name.startsWith('low-detail-');
  switch (pack) {
    case 'kenney-city-kit-commercial':
      if (name.startsWith('detail-')) return ['prop-detail', ['shopfront']];
      return [tier(h), ['commercial', ...(lowDetail ? ['low-detail'] : []), ...(name.includes('skyscraper') ? ['skyscraper'] : [])]];
    case 'kenney-city-kit-suburban':
      if (name.startsWith('building-')) return ['building-small', ['suburban', 'house']];
      if (name.startsWith('tree-')) return ['nature-tree', ['suburban']];
      if (name.startsWith('fence')) return ['nature-fence', ['suburban']];
      if (name.startsWith('path') || name.startsWith('driveway')) return ['road-tile', ['suburban', 'path']];
      return ['prop-detail', ['suburban']];
    case 'kenney-city-kit-industrial':
      if (name.startsWith('shipping') || name.startsWith('solar')) return ['prop-industrial', []];
      return ['building-special', ['industrial', ...(name.startsWith('building-') ? [tier(h)] : [])]];
    case 'kenney-city-kit-roads': {
      const t = name.includes('barrier') ? ['barrier'] : [];
      if (name.startsWith('light-')) return ['prop-streetlight', []];
      if (name.startsWith('traffic-light')) return ['prop-traffic-light', []];
      if (name.startsWith('road-sign') || name.startsWith('sign-')) return ['prop-sign', []];
      if (name.startsWith('construction')) return ['prop-construction', []];
      if (name === 'dumpster') return ['prop-bin', []];
      if (name.startsWith('electricity')) return ['prop-power', []];
      if (name.startsWith('bridge-')) return ['road-bridge', ['pillar']];
      if (name.startsWith('tile-')) return ['road-tile', [name.includes('slant') ? 'slope' : 'pavement']];
      if (name.startsWith('road-slant')) return ['road-slope', t];
      if (name === 'road-bridge') return ['road-bridge', t];
      if (name.startsWith('road-crossing')) return ['road-crossing', t];
      if (name.startsWith('road-roundabout')) return ['road-roundabout', t];
      if (name.startsWith('road-straight')) return ['road-straight', t];
      if (name.startsWith('road-bend') || name.startsWith('road-curve')) return ['road-corner', [...t, ...(name.includes('intersection') ? ['curve-intersection'] : [])]];
      if (name.startsWith('road-crossroad')) return ['road-junction', ['4-way', ...t]];
      if (name.startsWith('road-intersection') || name.startsWith('road-split')) return ['road-junction', ['3-way', ...t]];
      if (name.startsWith('road-end')) return ['road-end', t];
      if (name.startsWith('road-square')) return ['road-tile', ['plaza', ...t]];
      return ['road-misc', t];
    }
    case 'kenney-car-kit':
      if (name.startsWith('wheel') || name.startsWith('debris')) return ['vehicle-part', []];
      if (name === 'box' || name.startsWith('cone')) return ['prop-construction', []];
      return ['vehicle', ['ambulance', 'firetruck', 'police', 'taxi', 'garbage-truck'].includes(name) ? ['service'] : name.startsWith('kart') || name.startsWith('race') ? ['racing'] : []];
    case 'kenney-nature-kit': {
      const rules = [
        [/^tree_/, 'nature-tree'], [/^plant_bush/, 'nature-bush'], [/^flower_/, 'nature-flower'],
        [/^(grass|plant_flat)/, 'nature-grass'], [/^ground_river|^lily/, 'nature-water'],
        [/^ground_path|^path_/, 'nature-path'], [/^(ground_grass|platform_)/, 'nature-ground'],
        [/^cliff_/, 'nature-cliff'], [/^(rock_|stone_)/, 'nature-rock'], [/^fence_/, 'nature-fence'],
        [/^bridge_/, 'nature-bridge'], [/^crop/, 'nature-crop'],
      ];
      for (const [re, c] of rules) if (re.test(name)) return [c, []];
      return ['nature-misc', []];
    }
    case 'kenney-mini-characters':
      return ['character', /^character-(male|female)-/.test(name) ? ['civilian'] : ['fantasy']];
    case 'kaykit-city-builder-bits':
      if (name.startsWith('trash')) return ['prop-trash', ['bag-pile']];
      if (name === 'dumpster') return ['prop-bin', []];
      if (name === 'bench') return ['prop-bench', []];
      if (name === 'firehydrant') return ['prop-hydrant', []];
      if (name === 'streetlight') return ['prop-streetlight', []];
      if (name.startsWith('trafficlight')) return ['prop-traffic-light', []];
      if (name === 'bush') return ['nature-bush', []];
      if (name === 'watertower') return ['building-special', ['industrial']];
      return ['prop-misc', []];
  }
  return ['unknown', []];
}

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);

const entries = [];
for (const packDir of fs.readdirSync(ASSETS, { withFileTypes: true }).filter((e) => e.isDirectory())) {
  const pack = packDir.name;
  for (const file of walk(path.join(ASSETS, pack)).sort()) {
    const rel = path.relative(ASSETS, file);
    const name = path.basename(file).replace(/\.[^.]+$/, '');
    if (/\.(glb|gltf)$/i.test(file)) {
      const doc = await io.read(file);
      const { min, max, tris } = measure(doc);
      const size = max.map((v, i) => r2(v - min[i]));
      const [category, tags] = classify(pack, name, size[1]);
      const clips = doc.getRoot().listAnimations().map((a) => a.getName());
      entries.push({
        id: `${pack}/${name}`, pack, name, file: rel, category, tags,
        size: { x: size[0], y: size[1], z: size[2] },
        min: { x: r2(min[0]), y: r2(min[1]), z: r2(min[2]) },
        triangles: Math.round(tris),
        animations: clips,
        skinned: doc.getRoot().listSkins().length > 0,
      });
    } else if (pack === 'kenney-particle-pack' && file.endsWith('.png') && rel.includes('sprites')) {
      const kind = name.replace(/_\d+$/, '');
      entries.push({ id: `${pack}/${name}`, pack, name, file: rel, category: 'effect', tags: [kind], size: null, triangles: null, animations: [] });
    }
  }
}

const counts = {};
for (const e of entries) counts[e.category] = (counts[e.category] || 0) + 1;
fs.writeFileSync(path.join(ASSETS, 'catalog.json'), JSON.stringify({ generated: new Date().toISOString(), units: 'metres (glTF native units, 1 unit = 1 m)', counts, models: entries }, null, 1));
console.log(`${entries.length} entries`);
console.log(counts);
