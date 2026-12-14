import * as THREE from 'three';

/** Atlas cells (4x4) built from Kenney Particle Pack sprites. */
export const SPRITES = [
  'fire_01', 'fire_02', 'flame_05', 'flame_06',
  'flame_03', 'smoke_01', 'smoke_02', 'smoke_04',
  'smoke_07', 'smoke_08', 'circle_05', 'light_01',
  'spark_01', 'spark_02', 'scorch_03', 'scorch_01',
] as const;
export type SpriteName = (typeof SPRITES)[number];
export const cell = (n: SpriteName): number => SPRITES.indexOf(n);

/** White-on-alpha sprites packed into one texture so every particle shares a single draw call. */
export async function loadAtlas(baseUrl: string): Promise<THREE.Texture> {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size * 4;
  const ctx = canvas.getContext('2d')!;
  const root = baseUrl.replace(/\/$/, '');
  await Promise.all(
    SPRITES.map(async (name, k) => {
      const img = new Image();
      img.src = `${root}/kenney-particle-pack/sprites/${name}.png`;
      await img.decode();
      ctx.drawImage(img, (k % 4) * size, Math.floor(k / 4) * size, size, size);
    }),
  );
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  return tex;
}

const VERT = /* glsl */ `
  attribute vec4 iPos;   // xyz, size
  attribute vec4 iColor; // rgb, alpha
  attribute vec2 iMisc;  // rotation, atlas cell
  varying vec4 vColor;
  varying vec2 vUv;
  #include <fog_pars_vertex>
  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(iPos.xyz, 1.0);
    float c = cos(iMisc.x), s = sin(iMisc.x);
    vec2 corner = vec2(c * position.x - s * position.y, s * position.x + c * position.y);
    mvPosition.xy += corner * iPos.w;
    gl_Position = projectionMatrix * mvPosition;
    float cellIdx = iMisc.y;
    vec2 cellXY = vec2(mod(cellIdx, 4.0), 3.0 - floor(cellIdx / 4.0));
    vUv = (cellXY + uv) / 4.0;
    vColor = iColor;
    #include <fog_vertex>
  }`;

const FRAG = /* glsl */ `
  uniform sampler2D map;
  uniform float additive;
  varying vec4 vColor;
  varying vec2 vUv;
  #include <fog_pars_fragment>
  void main() {
    vec4 t = texture2D(map, vUv);
    float a = t.a * vColor.a;
    if (a < 0.003) discard;
    vec3 col = vColor.rgb * mix(vec3(1.0), t.rgb, 0.35);
    // Additive layers write premultiplied colour; smoke uses straight alpha.
    gl_FragColor = additive > 0.5 ? vec4(col * a, a) : vec4(col, a);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }`;

/**
 * One GPU-instanced billboard layer: a quad per particle, per-instance position/size/colour/
 * rotation/atlas cell. Particles live in flat typed arrays and are simulated on the CPU.
 */
export class ParticleLayer {
  readonly mesh: THREE.Mesh;
  readonly capacity: number;
  count = 0;
  private geo: THREE.InstancedBufferGeometry;
  private iPos: THREE.InstancedBufferAttribute;
  private iColor: THREE.InstancedBufferAttribute;
  private iMisc: THREE.InstancedBufferAttribute;
  // Simulation state (structure of arrays).
  readonly p: Float32Array; // x y z
  readonly v: Float32Array; // vx vy vz
  readonly age: Float32Array;
  readonly life: Float32Array;
  readonly size: Float32Array; // start, end
  readonly rot: Float32Array; // angle, spin
  readonly cellIdx: Float32Array;
  readonly ramp: Uint8Array;
  readonly alpha: Float32Array;
  readonly drag: Float32Array;
  private order: Uint32Array;
  private depth: Float32Array;

  constructor(map: THREE.Texture, capacity: number, readonly additive: boolean, private sorted: boolean) {
    this.capacity = capacity;
    const quad = new THREE.PlaneGeometry(1, 1);
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.index = quad.index;
    this.geo.setAttribute('position', quad.getAttribute('position'));
    this.geo.setAttribute('uv', quad.getAttribute('uv'));
    this.iPos = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.iColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.iMisc = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 2), 2).setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('iPos', this.iPos);
    this.geo.setAttribute('iColor', this.iColor);
    this.geo.setAttribute('iMisc', this.iMisc);
    this.geo.instanceCount = 0;
    const mat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { map: { value: null }, additive: { value: additive ? 1 : 0 } }]),
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      fog: true,
      blending: additive ? THREE.CustomBlending : THREE.NormalBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    });
    mat.uniforms.map.value = map;
    this.mesh = new THREE.Mesh(this.geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = additive ? 12 : 11;
    this.p = new Float32Array(capacity * 3);
    this.v = new Float32Array(capacity * 3);
    this.age = new Float32Array(capacity);
    this.life = new Float32Array(capacity);
    this.size = new Float32Array(capacity * 2);
    this.rot = new Float32Array(capacity * 2);
    this.cellIdx = new Float32Array(capacity);
    this.ramp = new Uint8Array(capacity);
    this.alpha = new Float32Array(capacity);
    this.drag = new Float32Array(capacity);
    this.order = new Uint32Array(capacity);
    this.depth = new Float32Array(capacity);
  }

  spawn(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, s0: number, s1: number, cellId: number, ramp: number, alpha: number, drag = 0): boolean {
    if (this.count >= this.capacity) return false;
    const k = this.count++;
    this.p[k * 3] = x; this.p[k * 3 + 1] = y; this.p[k * 3 + 2] = z;
    this.v[k * 3] = vx; this.v[k * 3 + 1] = vy; this.v[k * 3 + 2] = vz;
    this.age[k] = 0;
    this.life[k] = life;
    this.size[k * 2] = s0; this.size[k * 2 + 1] = s1;
    this.rot[k * 2] = Math.random() * Math.PI * 2;
    this.rot[k * 2 + 1] = (Math.random() - 0.5) * 1.2;
    this.cellIdx[k] = cellId;
    this.ramp[k] = ramp;
    this.alpha[k] = alpha;
    this.drag[k] = drag;
    return true;
  }

  private kill(k: number): void {
    const last = --this.count;
    if (k === last) return;
    for (let c = 0; c < 3; c++) {
      this.p[k * 3 + c] = this.p[last * 3 + c];
      this.v[k * 3 + c] = this.v[last * 3 + c];
    }
    this.age[k] = this.age[last];
    this.life[k] = this.life[last];
    this.size[k * 2] = this.size[last * 2]; this.size[k * 2 + 1] = this.size[last * 2 + 1];
    this.rot[k * 2] = this.rot[last * 2]; this.rot[k * 2 + 1] = this.rot[last * 2 + 1];
    this.cellIdx[k] = this.cellIdx[last];
    this.ramp[k] = this.ramp[last];
    this.alpha[k] = this.alpha[last];
    this.drag[k] = this.drag[last];
  }

  /** Integrate, colour through the ramp, and upload. `colorOf` writes rgba for (ramp, t, alpha). */
  update(dt: number, wind: THREE.Vector3, buoyancy: number, camera: THREE.Camera, colorOf: (ramp: number, t: number, a: number, out: Float32Array, o: number) => void): void {
    for (let k = this.count - 1; k >= 0; k--) {
      this.age[k] += dt;
      if (this.age[k] >= this.life[k]) {
        this.kill(k);
        continue;
      }
      const d = Math.max(0, 1 - this.drag[k] * dt);
      this.v[k * 3] = this.v[k * 3] * d + wind.x * dt * 0.6;
      this.v[k * 3 + 1] = this.v[k * 3 + 1] * d + buoyancy * dt;
      this.v[k * 3 + 2] = this.v[k * 3 + 2] * d + wind.z * dt * 0.6;
      this.p[k * 3] += this.v[k * 3] * dt;
      this.p[k * 3 + 1] += this.v[k * 3 + 1] * dt;
      this.p[k * 3 + 2] += this.v[k * 3 + 2] * dt;
      this.rot[k * 2] += this.rot[k * 2 + 1] * dt;
    }
    if (!this.mesh.visible) return;
    const n = this.count;
    for (let k = 0; k < n; k++) this.order[k] = k;
    if (this.sorted && n > 1) {
      // Back to front for straight-alpha smoke.
      const e = camera.matrixWorldInverse.elements;
      for (let k = 0; k < n; k++) this.depth[k] = e[2] * this.p[k * 3] + e[6] * this.p[k * 3 + 1] + e[10] * this.p[k * 3 + 2] + e[14];
      const idx = Array.from(this.order.subarray(0, n));
      idx.sort((a, b) => this.depth[a] - this.depth[b]);
      for (let k = 0; k < n; k++) this.order[k] = idx[k];
    }
    const pos = this.iPos.array as Float32Array, col = this.iColor.array as Float32Array, misc = this.iMisc.array as Float32Array;
    for (let o = 0; o < n; o++) {
      const k = this.order[o];
      const t = this.age[k] / this.life[k];
      pos[o * 4] = this.p[k * 3];
      pos[o * 4 + 1] = this.p[k * 3 + 1];
      pos[o * 4 + 2] = this.p[k * 3 + 2];
      pos[o * 4 + 3] = this.size[k * 2] + (this.size[k * 2 + 1] - this.size[k * 2]) * t;
      colorOf(this.ramp[k], t, this.alpha[k], col, o * 4);
      misc[o * 2] = this.rot[k * 2];
      misc[o * 2 + 1] = this.cellIdx[k];
    }
    this.geo.instanceCount = n;
    this.iPos.needsUpdate = this.iColor.needsUpdate = this.iMisc.needsUpdate = true;
    this.iPos.clearUpdateRanges();
    this.iPos.addUpdateRange(0, n * 4);
    this.iColor.clearUpdateRanges();
    this.iColor.addUpdateRange(0, n * 4);
    this.iMisc.clearUpdateRanges();
    this.iMisc.addUpdateRange(0, n * 2);
  }
}
