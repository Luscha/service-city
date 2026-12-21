import GUI from 'lil-gui';
import * as THREE from 'three';
import { normalizeSeed } from '../layout/lattice';
import { addRandomService, generateDataset } from '../model/fake';
import type { Dataset } from '../model/types';
import type { ShadowQuality } from '../world/environment';
import { CityApp, type ToneMap } from './cityApp';
import type { LabelMode } from './labels';

const params = new URLSearchParams(location.search);
const container = document.getElementById('city')!;
const tip = document.getElementById('tip')!;
const statsEl = document.getElementById('stats')!;

const num = (k: string) => (params.has(k) ? Number(params.get(k)) : undefined);
const walkerParams = Object.fromEntries(
  Object.entries({ maxWalkers: num('walkers'), density: num('density'), animHz: num('animHz'), lodNear: num('lodNear'), lodFar: num('lodFar') }).filter(([, v]) => v !== undefined),
);
const app = new CityApp(container, {
  assetBase: import.meta.env.BASE_URL,
  walkers: { ...walkerParams, shadows: params.get('walkerShadows') !== '0' },
  autoCamera: { enabled: params.get('auto') === '1', resumeAfter: Number(params.get('resume') ?? 20) },
  labels: { mode: (params.get('labels') as LabelMode) ?? 'incidents' },
  lowPower: params.get('power') === 'low',
  still: params.get('power') === 'low',
  layoutSeed: params.get('seed') ?? undefined,
});

const state = {
  seed: Number(params.get('data') ?? 7),
  layoutSeed: normalizeSeed(params.get('seed')),
  services: Number(params.get('n') ?? 45),
  added: 0,
  shadows: (params.get('shadows') as ShadowQuality) ?? 'high',
  ao: params.get('ao') === '1',
  tone: (params.get('tone') ?? 'ACES') as ToneMap,
  exposure: Number(params.get('exposure') ?? 0.9),
  hour: Number(params.get('hour') ?? 10.5),
  cars: Number(params.get('cars') ?? 32),
};

let dataset: Dataset = generateDataset(state.seed, state.services);

async function regenerate() {
  state.added = 0;
  dataset = generateDataset(state.seed, state.services);
  await app.setDataset(dataset, false);
}

let refreshServiceList = () => {};

/** Set one random healthy, visible service on fire. */
function randomIncident(): string | null {
  const healthy = dataset.services.filter((s) => app.incidents.incidents.get(`${s.namespace}/${s.name}`)?.condition === 'healthy');
  const s = healthy[Math.floor(Math.random() * healthy.length)];
  if (!s) return null;
  const id = `${s.namespace}/${s.name}`;
  app.setMetrics(id, { errorRate: 0.15 + Math.random() * 0.2 });
  return id;
}

function healAll(): void {
  for (const s of dataset.services) app.setMetrics(`${s.namespace}/${s.name}`, { errorRate: Math.min(s.errorRate, 0.004), p95ms: Math.min(s.p95ms, 120) });
}

async function addServices(n: number): Promise<string[]> {
  const added: string[] = [];
  for (let k = 0; k < n; k++) {
    dataset = addRandomService(dataset, state.seed * 1000 + ++state.added);
    added.push(...(await app.setDataset(dataset, true)));
  }
  refreshServiceList();
  return added;
}

function buildGui() {
  const gui = new GUI({ title: 'Service City' });
  const data = gui.addFolder('Data');
  data.add(state, 'seed', 1, 999, 1).name('data seed').onFinishChange(regenerate);
  data.add(state, 'layoutSeed').name('layout seed').onFinishChange((v: string) => app.setLayoutSeed(v));
  data.add(state, 'services', 5, 72, 1).onFinishChange(regenerate);
  data.add({ add: () => addServices(1) }, 'add').name('add service');
  data.add({ add5: () => addServices(5) }, 'add5').name('add 5 services');
  data.add({ regenerate }, 'regenerate');

  const w = app.walkers!.settings;
  const walkers = gui.addFolder('Walkers (LOD)');
  walkers.add(w, 'maxWalkers', 0, 400, 1).name('max walkers');
  walkers.add(w, 'density', 0, 4, 0.1).name('spawn density');
  walkers.add(w, 'ambientShare', 0, 1, 0.05).name('strollers share');
  walkers.add(w, 'animHz', 5, 60, 1).name('anim rate (Hz)');
  walkers.add(w, 'lodNear', 2, 80, 1).name('full-rate dist');
  walkers.add(w, 'lodFar', 5, 200, 1).name('frozen beyond');
  walkers.add(w, 'shadows').name('walker shadows').onChange((v: boolean) => app.walkers!.setShadows(v));

  const inc = gui.addFolder('Incidents');
  const th = app.incidents.thresholds;
  inc.add(th, 'warnError', 0.005, 0.2, 0.005).name('smoke at error rate');
  inc.add(th, 'burnError', 0.01, 0.5, 0.005).name('fire at error rate');
  inc.add(th, 'warnLatency', 1, 10, 0.1).name('smoke at p95 × baseline');
  inc.add(th, 'burnLatency', 1.5, 20, 0.1).name('fire at p95 × baseline');
  inc.add(th, 'burnoutSeconds', 5, 300, 1).name('burnt out after (s)');
  inc.add(th, 'calmSeconds', 0, 20, 0.5).name('calm-down delay (s)');
  const ids = () => dataset.services.map((s) => `${s.namespace}/${s.name}`).sort();
  const pick = { service: ids()[0], errorRate: 0, p95ms: 0 };
  const sync = () => {
    const s = dataset.services.find((x) => `${x.namespace}/${x.name}` === pick.service);
    if (s) {
      pick.errorRate = s.errorRate;
      pick.p95ms = s.p95ms;
    }
    errCtl.updateDisplay();
    latCtl.updateDisplay();
  };
  const svcCtl = inc.add(pick, 'service', ids()).onChange(sync);
  const errCtl = inc.add(pick, 'errorRate', 0, 1, 0.005).name('error rate').onChange((v: number) => app.setMetrics(pick.service, { errorRate: v }));
  const latCtl = inc.add(pick, 'p95ms', 1, 20000, 1).name('p95 (ms)').onChange((v: number) => app.setMetrics(pick.service, { p95ms: v }));
  inc.add({ random: () => randomIncident() }, 'random').name('random incident');
  inc.add({ heal: () => healAll() }, 'heal').name('heal all');
  sync();
  refreshServiceList = () => {
    svcCtl.options(ids());
    svcCtl.setValue(pick.service);
  };

  const fire = gui.addFolder('Fire (LOD)');
  const fs = app.fire.settings;
  fire.add(fs, 'budget', 200, 6000, 100).name('particle budget');
  fire.add(fs, 'maxLights', 0, 6, 1).name('fire lights');
  fire.add(fs, 'lodNear', 2, 80, 1).name('full-rate dist');
  fire.add(fs, 'lodFar', 10, 200, 1).name('quarter-rate dist');

  const cam = gui.addFolder('Camera & labels');
  cam.add({ auto: app.auto.settings.enabled }, 'auto').name('auto camera').onChange((v: boolean) => app.auto.setEnabled(v));
  cam.add(app.auto.settings, 'resumeAfter', 3, 120, 1).name('resume after idle (s)');
  cam.add(app.auto.settings, 'minShot', 4, 20, 1).name('min shot (s)');
  cam.add(app.labels.settings, 'mode', { off: 'off', names: 'names', 'names + RED': 'red', 'incidents only': 'incidents' }).name('labels');

  const render = gui.addFolder('Render');
  render.add(state, 'cars', 0, 60, 1).onChange((n: number) => app.cars.setCount(n));
  render.add(state, 'shadows', ['off', 'low', 'medium', 'high']).name('shadow quality').onChange((q: ShadowQuality) => app.setShadowQuality(q));
  render.add(state, 'ao').name('ambient occlusion').onChange((v: boolean) => app.setAO(v));
  render.add(state, 'tone', ['AgX', 'ACES', 'Neutral']).name('tone mapping').onChange(() => app.setToneMapping(state.tone, state.exposure));
  render.add(state, 'exposure', 0.4, 2, 0.05).onChange(() => app.setToneMapping(state.tone, state.exposure));
  render.add(state, 'hour', 5, 21, 0.1).name('time of day').onChange((h: number) => app.setTimeOfDay(h));
  render.add({ frame: () => app.frame() }, 'frame').name('reset camera');
  if (params.has('nogui')) {
    gui.hide();
    statsEl.hidden = true;
  }
  return gui;
}

function setupTooltip() {
  const ndc = new THREE.Vector2();
  let pending = false;
  container.addEventListener('pointermove', (e) => {
    const r = container.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const id = app.pick(ndc);
      const s = id && app.dataset?.services.find((x) => `${x.namespace}/${x.name}` === id);
      if (!s) {
        tip.style.display = 'none';
        return;
      }
      const st = app.incidents.incidents.get(id!);
      tip.innerHTML = `<b>${s.name}</b> <span style="opacity:.7">${s.namespace} · ${s.kind}</span><br>` +
        `${s.requestRate} req/s · ${(s.errorRate * 100).toFixed(2)}% err · p95 ${s.p95ms} ms<br>state: ${st?.condition ?? '-'}`;
      tip.style.display = 'block';
      tip.style.left = `${e.clientX + 14}px`;
      tip.style.top = `${e.clientY + 12}px`;
    });
  });
  container.addEventListener('pointerleave', () => (tip.style.display = 'none'));
}

/** Named camera views used by the screenshot script. */
function setView(name: string) {
  const L = app.layout!;
  if (name === 'overview') return app.frame();
  if (name === 'street') {
    // The busiest stretch of sidewalk: the walker with the most others within three tiles.
    const ws = app.walkers!.sample('walk');
    let best = ws[0], bestN = -1;
    for (const w of ws) {
      const n = ws.filter((o) => o.pos.distanceTo(w.pos) < 3).length;
      if (n > bestN) {
        bestN = n;
        best = w;
      }
    }
    if (best) app.lookFrom(best.pos.clone().setY(0.25), 4.6, Math.atan2(best.dir.x, best.dir.z) + 1.1, THREE.MathUtils.degToRad(24));
  }
  if (name === 'walker') {
    const b = L.bounds;
    const c = new THREE.Vector3((b.minX + b.maxX) / 2, 0, (b.minZ + b.maxZ) / 2);
    const w = app.walkers!.sample('walk').sort((x, y) => x.pos.distanceTo(c) - y.pos.distanceTo(c))[0];
    if (w) app.lookFrom(w.pos.clone().setY(0.15), 1.6, Math.atan2(w.dir.x, w.dir.z) + 1.2, THREE.MathUtils.degToRad(15));
  }
  if (name === 'bench') {
    if (!app.walkers!.sample('sit').length) app.walkers!.seatSomeone();
    const w = app.walkers!.sample('sit')[0];
    if (w) app.lookFrom(w.pos.clone().setY(0.12), 1.5, w.yaw + 0.5, THREE.MathUtils.degToRad(18));
  }
  if (name.startsWith('building:') || name.startsWith('aerial:')) {
    const id = name.slice(name.indexOf(':') + 1);
    const b = L.buildings[id];
    if (!b) return;
    const az = [Math.PI, Math.PI / 2, 0, -Math.PI / 2][b.facing];
    const aerial = name.startsWith('aerial:');
    app.lookFrom(new THREE.Vector3(b.cx, aerial ? 0.5 : 0.6, b.cz), aerial ? 9 : 4.6, az + 0.55, THREE.MathUtils.degToRad(aerial ? 38 : 17));
  }
  if (name === 'skyline') {
    const b = L.bounds;
    const span = Math.max(b.maxX - b.minX, b.maxZ - b.minZ);
    app.lookFrom(new THREE.Vector3(6, 1.2, 6), span * 0.85, THREE.MathUtils.degToRad(200), THREE.MathUtils.degToRad(13));
  }
  if (name === 'plaza') {
    const b = L.bounds;
    app.lookFrom(new THREE.Vector3((b.minX + b.maxX) / 2, 0, (b.minZ + b.maxZ) / 2), 14, 0.7, THREE.MathUtils.degToRad(35));
  }
}

/** ?debug=damage: one model at four damage levels, for checking the damage stages. */
async function damageStages() {
  app.city.root.visible = false;
  app.walkers!.group.visible = false;
  app.cars.group.visible = false;
  const model = params.get('model') ?? 'kenney-city-kit-commercial/building-f';
  const proto = await app.lib.load(model);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshStandardMaterial({ color: '#a4a6b4', roughness: 1 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  app.scene.add(ground);
  const stages = [
    { condition: 'healthy', level: 0, fire: 0, smoke: 0 },
    { condition: 'burning', level: 0.35, fire: 0.9, smoke: 1 },
    { condition: 'burning', level: 0.75, fire: 0.8, smoke: 1 },
    { condition: 'burnt', level: 1, fire: 0.1, smoke: 0.4 },
  ] as const;
  const buildings = new Map(), incidents = new Map();
  stages.forEach((st, k) => {
    const obj = proto.scene.clone(true);
    const x = (k - 1.5) * 2.6;
    obj.position.set(x, 0.06, 0);
    obj.traverse((o) => ((o.castShadow = true), (o.receiveShadow = true)));
    app.scene.add(obj);
    const box = new THREE.Box3().setFromObject(obj);
    const size = box.getSize(new THREE.Vector3());
    const placement = { serviceId: `stage-${k}`, model, x, y: 0.06, z: 0, cx: x, cz: 0, w: size.x, d: size.z, height: size.y, scale: 1, rot: 0, facing: 2, door: [x, 0.06, size.z / 2] };
    buildings.set(`stage-${k}`, { placement, object: obj, state: { id: `stage-${k}`, health: 'ok', healthScore: 1 }, appear: 1 });
    incidents.set(`stage-${k}`, { condition: st.condition, severity: 1, fire: st.fire, smoke: st.smoke, char: st.level, burningFor: 0, calmFor: 0 });
  });
  app.debugScene = { buildings, incidents };
  app.lookFrom(new THREE.Vector3(0.4, 0.9, 0), 11.5, 0.3, THREE.MathUtils.degToRad(18));
  app.env.setBounds({ minX: -6, maxX: 6, minZ: -3, maxZ: 3 });
}

async function main() {
  app.setShadowQuality(state.shadows);
  app.setTimeOfDay(state.hour);
  app.setToneMapping(state.tone, state.exposure);
  if (state.ao) app.setAO(true);
  await app.init();
  app.cars.count = state.cars;
  await app.setDataset(dataset, false);
  if (params.get('debug') === 'damage') await damageStages();
  buildGui();
  setupTooltip();
  app.start();
  setInterval(() => {
    const s = app.walkers?.stats;
    const info = app.renderer.info;
    statsEl.textContent = `${(1000 / Math.max(1, app.frameMs)).toFixed(0)} fps(cpu) · ${app.frameMs.toFixed(1)} ms · walkers ${s?.active ?? 0} (anim ${s?.animated ?? 0}) · draw calls ${info.render.calls} · tris ${(info.render.triangles / 1000).toFixed(0)}k · services ${dataset.services.length}`;
  }, 500);
  (window as unknown as { __city: unknown }).__city = {
    app,
    ready: true,
    auto: app.auto,
    addServices,
    setView,
    randomIncident,
    withCondition: (c: string) => [...app.incidents.incidents].filter(([, v]) => v.condition === c).map(([k]) => k),
    healAll,
    setMetrics: (id: string, patch: { errorRate?: number; p95ms?: number }) => app.setMetrics(id, patch),
    incidents: () => Object.fromEntries([...app.incidents.incidents].map(([k, v]) => [k, { ...v }])),
    snapshot: () => JSON.parse(JSON.stringify(app.layout!.buildings)),
    fps: (ms = 3000) =>
      new Promise<number>((resolve) => {
        let n = 0;
        const t0 = performance.now();
        const f = () => (performance.now() - t0 < ms ? (n++, requestAnimationFrame(f)) : resolve((n * 1000) / (performance.now() - t0)));
        requestAnimationFrame(f);
      }),
    stats: () => ({ ...app.walkers!.stats, fire: { ...app.fire.stats }, frameMs: app.frameMs, calls: app.renderer.info.render.calls, tris: app.renderer.info.render.triangles }),
  };
}

main().catch((e) => {
  console.error(e);
  statsEl.textContent = String(e);
});
