import * as THREE from 'three';

/** Per-building damage uniforms, shared by all of that building's damage materials. */
export interface DamageUniforms {
  [k: string]: THREE.IUniform;
  uDamage: { value: number };
  uFire: { value: number };
  uTime: { value: number };
  uSeed: { value: number };
  /** Geometry-space box of the mesh, and where the fire started inside it. */
  uMin: { value: THREE.Vector3 };
  uSize: { value: THREE.Vector3 };
  uOrigin: { value: THREE.Vector3 };
}

export function damageUniforms(geometry: THREE.BufferGeometry, seed: number): DamageUniforms {
  geometry.computeBoundingBox();
  const box = geometry.boundingBox!;
  const size = box.getSize(new THREE.Vector3());
  const r = (k: number) => ((Math.sin(seed * 12.9898 + k * 78.233) * 43758.5453) % 1 + 1) % 1;
  // Fire starts on the roof towards one side; charring spreads from there.
  const origin = new THREE.Vector3(box.min.x + size.x * (0.15 + 0.7 * r(1)), box.max.y, box.min.z + size.z * (r(2) < 0.5 ? 0.1 : 0.9));
  return {
    uDamage: { value: 0 },
    uFire: { value: 0 },
    uTime: { value: 0 },
    uSeed: { value: (seed % 1000) / 37.0 },
    uMin: { value: box.min.clone() },
    uSize: { value: size.max(new THREE.Vector3(1e-3, 1e-3, 1e-3)) },
    uOrigin: { value: origin },
  };
}

const COMMON = /* glsl */ `
  uniform float uDamage; uniform float uFire; uniform float uTime; uniform float uSeed;
  uniform vec3 uMin; uniform vec3 uSize; uniform vec3 uOrigin;
  varying vec3 vDmgPos;
  float dHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  float dNoise(vec3 x) {
    vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(dHash(i), dHash(i + vec3(1, 0, 0)), f.x), mix(dHash(i + vec3(0, 1, 0)), dHash(i + vec3(1, 1, 0)), f.x), f.y),
               mix(mix(dHash(i + vec3(0, 0, 1)), dHash(i + vec3(1, 0, 1)), f.x), mix(dHash(i + vec3(0, 1, 1)), dHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
  }
  // How far charring has spread to this point (0..1).
  float dChar() {
    vec3 rel = (vDmgPos - uMin) / uSize;
    vec3 o = (uOrigin - uMin) / uSize;
    float n = dNoise(vDmgPos * 5.0 + uSeed) - 0.5;
    return smoothstep(0.0, 0.3, uDamage * 1.7 - length((rel - o) * vec3(1.0, 1.3, 1.0)) * 0.9 + n * 0.55);
  }
  // Holes appear above half damage, never in the bottom of the walls.
  bool dHole() {
    if (uDamage < 0.45) return false;
    float h = (vDmgPos.y - uMin.y) / uSize.y;
    float t = (uDamage - 0.45) * 1.25 * smoothstep(0.12, 0.35, h) * (0.55 + 0.7 * dChar());
    return dNoise(vDmgPos * 6.5 + uSeed * 3.1) < t * 0.62;
  }
`;

/** Sag, lean and a crumpled roofline, growing with the square of damage (seeded per building). */
const DEFORM = /* glsl */ `
  vDmgPos = transformed;
  {
    float h = clamp((transformed.y - uMin.y) / uSize.y, 0.0, 1.0);
    float d2 = uDamage * uDamage;
    float n = dNoise(transformed * 3.0 + uSeed);
    transformed.y -= d2 * uSize.y * (0.03 + 0.05 * n) * h;
    transformed.xz += d2 * h * h * uSize.y * 0.05 * vec2(cos(uSeed * 6.28), sin(uSeed * 6.28));
    float roof = smoothstep(0.8, 1.0, h);
    transformed.y -= roof * d2 * uSize.y * 0.14 * dNoise(transformed * 7.0 + uSeed * 1.7);
  }
`;

/**
 * Clone of a building material with the damage stages compiled in: spreading char, glass that
 * glows while burning and goes black after, noise holes (with a dark inside on back faces) and
 * deformation. All damaged buildings share one program; only uniforms differ.
 */
export function damageMaterial(src: THREE.MeshStandardMaterial, u: DamageUniforms): THREE.MeshStandardMaterial {
  const m = src.clone();
  m.side = THREE.DoubleSide;
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${COMMON}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${DEFORM}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${COMMON}`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n  if (dHole()) discard;\n  float dmgChar = dChar(); float dmgGlass = 0.0;`)
      .replace(
        '#include <map_fragment>',
        /* glsl */ `#include <map_fragment>
        {
          vec3 c = diffuseColor.rgb;
          // Palette glass: blue-dominant texels (#6794d9, #d0e8ff in the Kenney colormaps).
          dmgGlass = step(0.45, c.b) * step(0.25, c.b - c.r) * step(c.r * 1.15, c.g);
          vec3 soot = c * 0.1 + vec3(0.025, 0.02, 0.016);
          diffuseColor.rgb = mix(c, soot, dmgChar * 0.92);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.015), dmgGlass * smoothstep(0.15, 0.55, uDamage));
          if (!gl_FrontFacing) diffuseColor.rgb = vec3(0.03, 0.024, 0.02);
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
        {
          float flick = 0.55 + 0.45 * sin(uTime * 13.0 + dHash(floor(vDmgPos * 9.0)) * 40.0) * sin(uTime * 5.3 + dHash(floor(vDmgPos * 4.0)) * 9.0);
          totalEmissiveRadiance += dmgGlass * uFire * vec3(2.4, 0.75, 0.12) * flick;
          float ember = dNoise(vDmgPos * 11.0 + vec3(0.0, -uTime * 0.6, 0.0));
          totalEmissiveRadiance += dmgChar * uFire * smoothstep(0.74, 0.92, ember) * vec3(1.1, 0.22, 0.03);
          if (!gl_FrontFacing) totalEmissiveRadiance += uFire * vec3(0.5, 0.14, 0.03);
        }`,
      );
  };
  m.customProgramCacheKey = () => 'building-damage-v1';
  return m;
}

/** Shadow-map material honouring the same holes and deformation. */
export function damageDepthMaterial(u: DamageUniforms): THREE.MeshDepthMaterial {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${COMMON}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${DEFORM}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${COMMON}`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n  if (dHole()) discard;`);
  };
  m.customProgramCacheKey = () => 'building-damage-depth-v1';
  return m;
}
