import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createLayout } from '../layout/layout';
import { IncidentTracker } from '../model/incidents';
import { generateDataset } from '../model/fake';
import { AutoCamera } from './autoCamera';

const DEBUG = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.DEBUG_CAM;

function rig(seed: number, cuts = false) {
  const ds = generateDataset(seed, 45);
  const layout = createLayout(ds.services);
  const incidents = new IncidentTracker();
  incidents.settle(ds.services);
  const cam = new AutoCamera(
    { layout: () => layout, incidents: () => incidents.incidents, groundAt: () => 0, limits: () => ({ minDistance: 2.2, maxDistance: 160, minPolar: 0.12, maxPolar: 1.38 }) },
    { enabled: true, cuts },
  );
  const camera = new THREE.PerspectiveCamera(32, 16 / 9, 0.5, 2000);
  camera.position.set(60, 40, 60);
  const controls = { target: new THREE.Vector3() };
  return { layout, incidents, cam, camera, controls };
}

describe('auto camera', () => {
  it.each([7, 21, 40])('tours smoothly: no jumps, never inside a building, every shot kind, incidents visited (seed %i)', (seed) => {
    const { layout, cam, camera, controls } = rig(seed);
    const dt = 1 / 60;
    const prev = new THREE.Vector3().copy(camera.position);
    let prevStep = 0, maxAccel = 0, inside = 0;
    const kinds = new Set<string>();
    const boxes = [...Object.values(layout.buildings), ...layout.fillers];
    for (let f = 0; f < 60 * 240; f++) {
      expect(cam.update(dt, camera, controls)).toBe(true);
      const step = camera.position.distanceTo(prev);
      if (f > 1) {
        const a = Math.abs(step - prevStep);
        if (DEBUG && a > 0.05) console.log('jump', f, cam.kind, (cam as unknown as { t: number }).t, a);
        maxAccel = Math.max(maxAccel, a);
      }
      prevStep = step;
      prev.copy(camera.position);
      kinds.add(cam.kind!);
      const p = camera.position;
      if (boxes.some((b) => Math.abs(p.x - b.cx) < b.w / 2 && Math.abs(p.z - b.cz) < b.d / 2 && p.y < b.y + b.height)) {
        inside++;
        if (DEBUG) console.log(f, cam.kind, (cam as unknown as { t: number }).t, p.toArray());
      }
    }
    expect(inside).toBe(0);
    // Speed changes by less than 5 cm per frame: eased, no cuts.
    expect(maxAccel).toBeLessThan(0.05);
    expect(kinds.has('incident')).toBe(true);
    expect(kinds.size).toBeGreaterThanOrEqual(4);
  });

  it('pauses on input and resumes after the idle time', () => {
    const { cam, camera, controls } = rig(3);
    cam.settings.resumeAfter = 5;
    cam.update(0.1, camera, controls);
    cam.interrupt();
    expect(cam.update(0.1, camera, controls)).toBe(false);
    for (let k = 0; k < 40; k++) cam.update(0.1, camera, controls);
    expect(cam.update(0.1, camera, controls)).toBe(false);
    for (let k = 0; k < 20; k++) cam.update(0.1, camera, controls);
    expect(cam.active).toBe(true);
  });

  it('visits a fresh fire once the current shot has run its minimum time', () => {
    const { incidents, cam, camera, controls } = rig(11);
    for (let k = 0; k < 60 * 30; k++) cam.update(1 / 60, camera, controls);
    const id = [...incidents.incidents].find(([, v]) => v.condition === 'healthy')![0];
    const inc = incidents.incidents.get(id)!;
    inc.condition = 'burning';
    inc.severity = 1.2;
    let t = 0;
    while (cam.focus !== id && t < 30) {
      cam.update(1 / 60, camera, controls);
      t += 1 / 60;
    }
    expect(cam.focus).toBe(id);
    expect(t).toBeLessThan(cam.settings.minShot + 18.1);
  });

  it('with cuts, holds each view still and jumps between shots, never to street level', () => {
    const { cam, camera, controls } = rig(7, true);
    const prev = new THREE.Vector3();
    let cutCount = 0, moving = 0;
    const kinds = new Set<string>();
    for (let f = 0; f < 10 * 240; f++) {
      cam.update(0.1, camera, controls);
      kinds.add(cam.kind!);
      const step = camera.position.distanceTo(prev);
      if (f > 0 && step > 1e-6) {
        if (step > 0.5) cutCount++;
        else moving++;
      }
      prev.copy(camera.position);
    }
    expect(moving).toBe(0);
    expect(cutCount).toBeGreaterThan(10);
    expect(kinds.has('street')).toBe(false);
    expect(kinds.has('incident')).toBe(true);
  });
});
