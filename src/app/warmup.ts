import * as THREE from 'three';

/**
 * Resolves once the GPU has caught up with every command issued so far, and with KHR_parallel_shader_compile
 * once every program has linked, without blocking the main thread: sync status and completion are
 * polled, and neither query waits in Firefox or Chrome. Shaders compiled before it resolves are
 * ready, so their first use does not stall. Resolves early when `alive` turns false, and after
 * `maxMs` in any case.
 */
export function gpuSettled(renderer: THREE.WebGLRenderer, alive: () => boolean, maxMs = 30000): Promise<void> {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const parallel = renderer.extensions.has('KHR_parallel_shader_compile');
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const t0 = performance.now();
  return new Promise((resolve) => {
    const probe = () => {
      const done =
        !alive() ||
        gl.isContextLost() ||
        performance.now() - t0 > maxMs ||
        ((!sync || gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.SIGNALED) && (!parallel || (renderer.info.programs ?? []).every((p) => (p as unknown as { isReady(): boolean }).isReady())));
      if (!done) {
        setTimeout(probe, 16);
        return;
      }
      if (sync && !gl.isContextLost()) gl.deleteSync(sync);
      resolve();
    };
    setTimeout(probe, 16);
  });
}

/** Resolves on the next animation frame. */
export function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * Runs `fn` with every invisible subtree of `scene` taken out of its parent's child list, so that
 * renderer.compile(), which ignores visibility, prepares only what a render would draw.
 */
function visibleOnly(scene: THREE.Object3D, fn: () => void): void {
  const hidden: [THREE.Object3D[], number, THREE.Object3D][] = [];
  const walk = (o: THREE.Object3D) => {
    for (let i = o.children.length - 1; i >= 0; i--) {
      const c = o.children[i];
      if (!c.visible) {
        hidden.push([o.children, i, c]);
        o.children.splice(i, 1);
      } else walk(c);
    }
  };
  walk(scene);
  try {
    fn();
  } finally {
    for (let k = hidden.length - 1; k >= 0; k--) hidden[k][0].splice(hidden[k][1], 0, hidden[k][2]);
  }
}

/** Every visible mesh of `scene` with its material(s) swapped for `swap(mesh)` (null: left out) while `fn` runs. */
function swapped(scene: THREE.Object3D, swap: (m: THREE.Mesh) => THREE.Material | null, fn: () => void): void {
  const saved: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
  const off: THREE.Object3D[] = [];
  scene.traverseVisible((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    const mat = swap(m);
    if (mat) {
      saved.push([m, m.material]);
      m.material = mat;
    } else if (o.visible) {
      o.visible = false;
      off.push(o);
    }
  });
  try {
    visibleOnly(scene, fn);
  } finally {
    for (const [m, mat] of saved) m.material = mat;
    for (const o of off) o.visible = true;
  }
}

/**
 * Issues the shader compiles for everything a render of `scene` from `camera` into the renderer's
 * current target would draw. Compiling is asynchronous in the browser's GPU process; await
 * gpuSettled() before the first render to keep the link check from blocking.
 */
export function compileVisible(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
  visibleOnly(scene, () => renderer.compile(scene, camera));
}

/** Uploads the textures of everything visible in `scene` now rather than in the middle of its first render. */
export function uploadTextures(renderer: THREE.WebGLRenderer, scene: THREE.Object3D): void {
  const seen = new Set<THREE.Texture>();
  scene.traverseVisible((o) => {
    const m = (o as THREE.Mesh).material;
    if (!m) return;
    for (const mat of Array.isArray(m) ? m : [m]) {
      for (const v of Object.values(mat)) {
        const t = v as THREE.Texture;
        if (t?.isTexture && !seen.has(t) && t.image) {
          seen.add(t);
          renderer.initTexture(t);
        }
      }
    }
  });
}

/** Programs of a depth pass that draws `scene` with `material` as its override material into `target`. */
export function compileOverride(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, material: THREE.Material, target: THREE.WebGLRenderTarget): void {
  const prev = renderer.getRenderTarget();
  renderer.setRenderTarget(target);
  try {
    swapped(scene, () => material, () => renderer.compile(scene, camera));
  } finally {
    renderer.setRenderTarget(prev);
  }
}

const SHADOW_SIDE: Record<THREE.Side, THREE.Side> = { [THREE.FrontSide]: THREE.BackSide, [THREE.BackSide]: THREE.FrontSide, [THREE.DoubleSide]: THREE.DoubleSide };

/**
 * Programs of the shadow pass. WebGLShadowMap draws casters with an internal depth material (or
 * the mesh's customDepthMaterial) set up per mesh; programs are shared by cache key, so stand-ins
 * set up the same way compile the programs it will pick. The stand-ins are pushed to `keep`: their
 * programs live only as long as they do.
 */
export function compileShadowDepth(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, target: THREE.WebGLRenderTarget, keep: THREE.Material[]): void {
  const proxies = new Map<string, THREE.MeshDepthMaterial>();
  const prev = renderer.getRenderTarget();
  // The shadow pass draws without a scene, so its programs are keyed without fog.
  const fog = scene.fog;
  scene.fog = null;
  renderer.setRenderTarget(target);
  try {
    swapped(
      scene,
      (m) => {
        if (!m.castShadow) return null;
        const src = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.MeshStandardMaterial;
        const side = src.shadowSide ?? SHADOW_SIDE[src.side];
        let d = m.customDepthMaterial as THREE.MeshDepthMaterial | undefined;
        if (!d) {
          const key = `${side}|${!!src.map}|${!!src.alphaMap}|${src.alphaTest > 0}|${!!src.displacementMap}`;
          d = proxies.get(key);
          if (!d) {
            d = new THREE.MeshDepthMaterial();
            proxies.set(key, d);
            keep.push(d);
          }
        }
        d.side = side;
        d.map = src.map;
        d.alphaMap = src.alphaMap;
        d.alphaTest = src.alphaToCoverage ? 0.5 : src.alphaTest;
        d.displacementMap = src.displacementMap;
        return d;
      },
      () => renderer.compile(scene, camera),
    );
  } finally {
    scene.fog = fog;
    renderer.setRenderTarget(prev);
  }
}

/**
 * gpuSettled(), then the first-use check of every program, one per frame while they are slow: a
 * driver that links on its own thread can still be busy after the fence, and the check waits for it.
 */
export async function programsSettled(renderer: THREE.WebGLRenderer, alive: () => boolean, maxMs = 30000): Promise<void> {
  await gpuSettled(renderer, alive, maxMs);
  for (const p of [...(renderer.info.programs ?? [])]) {
    if (!alive()) return;
    const t = performance.now();
    (p as unknown as { getUniforms(): unknown }).getUniforms();
    if (performance.now() - t > 4) await nextFrame();
  }
}
