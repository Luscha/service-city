import * as THREE from 'three';
import type { Bounds } from '../layout/types';

export type ShadowQuality = 'off' | 'low' | 'medium' | 'high';
const SHADOW_SIZE: Record<ShadowQuality, number> = { off: 0, low: 1024, medium: 2048, high: 4096 };

interface SkyKey {
  hour: number;
  top: string;
  horizon: string;
  sun: string;
  sunI: number;
  hemiSky: string;
  hemiGround: string;
  hemiI: number;
}

/** Keyframes for the cheap time-of-day: colours and intensities, interpolated by hour. */
const KEYS: SkyKey[] = [
  { hour: 5, top: '#1d2a4a', horizon: '#46506e', sun: '#ff9a62', sunI: 0.0, hemiSky: '#4a5a8a', hemiGround: '#2a3040', hemiI: 0.5 },
  { hour: 7, top: '#6f9fd6', horizon: '#f3c9a4', sun: '#ffb27a', sunI: 1.6, hemiSky: '#b9cdf0', hemiGround: '#6f6a58', hemiI: 0.9 },
  { hour: 10, top: '#4f9be6', horizon: '#c4def0', sun: '#fff0da', sunI: 3.2, hemiSky: '#cfe2ff', hemiGround: '#8a8f66', hemiI: 0.95 },
  { hour: 14, top: '#4c99e4', horizon: '#c8e0f0', sun: '#fff3e2', sunI: 3.2, hemiSky: '#cfe2ff', hemiGround: '#8a8f66', hemiI: 0.95 },
  { hour: 17.5, top: '#629ddc', horizon: '#f2d6ac', sun: '#ffcb8f', sunI: 2.7, hemiSky: '#d6dff0', hemiGround: '#8c7f5e', hemiI: 1.05 },
  { hour: 19.5, top: '#44598f', horizon: '#f0a678', sun: '#ff9058', sunI: 1.4, hemiSky: '#c6bcc4', hemiGround: '#6e5e50', hemiI: 0.9 },
  { hour: 21, top: '#141c36', horizon: '#3a4366', sun: '#8090c0', sunI: 0.0, hemiSky: '#3a4a7a', hemiGround: '#20242e', hemiI: 0.45 },
];

export class Environment {
  readonly sun = new THREE.DirectionalLight('#fff0da', 2.7);
  readonly hemi = new THREE.HemisphereLight('#d4e6ff', '#7c8a62', 1.15);
  readonly sky: THREE.Mesh;
  readonly fog = new THREE.Fog('#dcecf3', 60, 180);
  private skyMat: THREE.ShaderMaterial;
  private bounds: Bounds = { minX: -10, maxX: 10, minZ: -10, maxZ: 10 };
  private hour = 10.5;

  constructor(private scene: THREE.Scene, private renderer: THREE.WebGLRenderer) {
    this.skyMat = new THREE.ShaderMaterial({
      uniforms: {
        top: { value: new THREE.Color() },
        horizon: { value: new THREE.Color() },
        sunDir: { value: new THREE.Vector3(0, 1, 0) },
        sunColor: { value: new THREE.Color() },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_Position = p.xyww;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 top; uniform vec3 horizon; uniform vec3 sunDir; uniform vec3 sunColor;
        varying vec3 vDir;
        void main() {
          float h = clamp(vDir.y, -0.2, 1.0);
          vec3 c = mix(horizon, top, pow(smoothstep(-0.02, 0.75, h), 0.7));
          float s = max(dot(normalize(vDir), sunDir), 0.0);
          c += sunColor * (pow(s, 64.0) * 0.6 + pow(s, 6.0) * 0.12);
          gl_FragColor = vec4(c, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(900, 32, 16), this.skyMat);
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -1;
    this.sky.name = 'sky';
    scene.add(this.sky, this.hemi, this.sun, this.sun.target);
    scene.fog = this.fog;
    this.sun.castShadow = true;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.03;
    this.setShadowQuality('high');
    this.setHour(this.hour);
  }

  setShadowQuality(q: ShadowQuality): void {
    const size = SHADOW_SIZE[q];
    this.renderer.shadowMap.enabled = size > 0;
    this.sun.castShadow = size > 0;
    if (size > 0 && this.sun.shadow.mapSize.x !== size) {
      this.sun.shadow.mapSize.set(size, size);
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null;
    }
    this.sun.shadow.radius = q === 'high' ? 3 : 2;
    this.scene.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | undefined;
      if (m) m.needsUpdate = true;
    });
  }

  setBounds(b: Bounds): void {
    this.bounds = b;
    const span = Math.max(b.maxX - b.minX, b.maxZ - b.minZ);
    this.fog.near = span * 2.2;
    this.fog.far = span * 6;
    this.place();
  }

  setHour(hour: number): void {
    this.hour = hour;
    let k = 0;
    while (k < KEYS.length - 2 && KEYS[k + 1].hour <= hour) k++;
    const a = KEYS[k], b = KEYS[k + 1];
    const t = Math.max(0, Math.min(1, (hour - a.hour) / (b.hour - a.hour)));
    const mix = (x: string, y: string) => new THREE.Color(x).lerp(new THREE.Color(y), t);
    this.skyMat.uniforms.top.value.copy(mix(a.top, b.top));
    this.skyMat.uniforms.horizon.value.copy(mix(a.horizon, b.horizon));
    this.fog.color.copy(mix(a.horizon, b.horizon));
    this.sun.color.copy(mix(a.sun, b.sun));
    this.sun.intensity = a.sunI + (b.sunI - a.sunI) * t;
    this.skyMat.uniforms.sunColor.value.copy(this.sun.color).multiplyScalar(Math.min(1, this.sun.intensity));
    this.hemi.color.copy(mix(a.hemiSky, b.hemiSky));
    this.hemi.groundColor.copy(mix(a.hemiGround, b.hemiGround));
    this.hemi.intensity = a.hemiI + (b.hemiI - a.hemiI) * t;
    this.place();
  }

  /** Sun direction from the hour; the shadow frustum hugs the city so texels stay small. */
  private place(): void {
    const dayT = (this.hour - 6) / 13;
    const elevation = Math.max(0.24, Math.sin(Math.max(0.05, Math.min(0.95, dayT)) * Math.PI) * 1.05);
    const azimuth = -0.9 + dayT * 1.9;
    const dir = new THREE.Vector3(Math.cos(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.sin(azimuth) * Math.cos(elevation) + 0.35).normalize();
    this.skyMat.uniforms.sunDir.value.copy(dir);
    const b = this.bounds;
    const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
    this.sun.target.position.set(cx, 0, cz);
    this.sun.position.set(cx + dir.x * 80, dir.y * 80, cz + dir.z * 80);
    // Tight fit: the city's box (ground to tower tops) in light space, so texels stay small.
    const view = new THREE.Matrix4().lookAt(this.sun.position, this.sun.target.position, new THREE.Vector3(0, 1, 0));
    const inv = new THREE.Matrix4().makeTranslation(this.sun.position.x, this.sun.position.y, this.sun.position.z).multiply(view).invert();
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    const p = new THREE.Vector3();
    for (const x of [b.minX - 1, b.maxX + 1]) for (const y of [-0.5, 6]) for (const z of [b.minZ - 1, b.maxZ + 1]) {
      p.set(x, y, z).applyMatrix4(inv);
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z);
    }
    const cam = this.sun.shadow.camera;
    cam.left = x0;
    cam.right = x1;
    cam.bottom = y0;
    cam.top = y1;
    cam.near = Math.max(0.5, -z1 - 2);
    cam.far = -z0 + 2;
    cam.updateProjectionMatrix();
    this.sun.target.updateMatrixWorld();
  }
}
