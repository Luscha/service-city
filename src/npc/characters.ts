import * as THREE from 'three';
import type { AssetLibrary, Proto } from '../world/assets';

export const CIVILIANS = [
  ...'abcdefg'.split('').map((c) => `kenney-mini-characters/character-male-${c}`),
  ...'abcdef'.split('').map((c) => `kenney-mini-characters/character-female-${c}`),
];

export const CHARACTER_SCALE = 0.4;

export interface CharacterKit {
  protos: Proto[];
  walk: THREE.AnimationClip;
  idle: THREE.AnimationClip;
  sit: THREE.AnimationClip;
  sprint: THREE.AnimationClip;
  /** Ground speed of the sprint clip, measured the same way as walkSpeed. */
  sprintSpeed: number;
  /** Ground speed (units/s at scale 1) at which the walk clip's planted foot does not slide. */
  walkSpeed: number;
}

export async function loadCharacters(lib: AssetLibrary): Promise<CharacterKit> {
  const protos = await Promise.all(CIVILIANS.map((id) => lib.load(id)));
  const clips = protos[0].animations;
  const clip = (name: string) => {
    const c = clips.find((a) => a.name === name);
    if (!c) throw new Error(`missing clip ${name}`);
    return c;
  };
  const walk = clip('walk');
  const sprint = clip('sprint');
  return { protos, walk, idle: clip('idle'), sit: clip('sit'), sprint, walkSpeed: measureWalkSpeed(protos[0], walk), sprintSpeed: measureWalkSpeed(protos[0], sprint) };
}

/**
 * Samples the walk clip and measures how fast a planted foot moves backwards relative to the body.
 * The Kenney rig has no foot bones, so the foot is the ground point under each leg bone at rest,
 * carried along in that bone's frame.
 */
export function measureWalkSpeed(proto: Proto, walk: THREE.AnimationClip): number {
  const root = proto.scene.clone(true);
  root.updateMatrixWorld(true);
  const legs = ['leg-left', 'leg-right'].map((n) => root.getObjectByName(n)).filter((o): o is THREE.Object3D => !!o);
  if (!legs.length) return 0.9;
  const local = legs.map((leg) => {
    const p = new THREE.Vector3().setFromMatrixPosition(leg.matrixWorld);
    return new THREE.Vector3(p.x, 0, p.z).applyMatrix4(leg.matrixWorld.clone().invert());
  });
  const mixer = new THREE.AnimationMixer(root);
  const action = mixer.clipAction(walk);
  action.play();
  const n = 120;
  const dt = walk.duration / n;
  const samples: { y: number; z: number }[][] = legs.map(() => []);
  const w = new THREE.Vector3();
  for (let k = 0; k <= n; k++) {
    mixer.setTime(k * dt);
    root.updateMatrixWorld(true);
    legs.forEach((leg, i) => {
      w.copy(local[i]).applyMatrix4(leg.matrixWorld);
      samples[i].push({ y: w.y, z: w.z });
    });
  }
  mixer.stopAllAction();
  let sum = 0, count = 0;
  for (const s of samples) {
    const minY = Math.min(...s.map((p) => p.y));
    const maxY = Math.max(...s.map((p) => p.y));
    const planted = minY + (maxY - minY) * 0.15;
    for (let k = 1; k < s.length; k++) {
      if (s[k].y <= planted && s[k - 1].y <= planted) {
        sum += Math.abs(s[k].z - s[k - 1].z) / dt;
        count++;
      }
    }
  }
  const speed = count ? sum / count : 0;
  return speed > 0.05 && speed < 5 ? speed : 0.9;
}
