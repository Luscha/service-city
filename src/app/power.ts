export type PowerMode = 'auto' | 'full' | 'low';
export type EffectivePower = 'full' | 'low';

export interface PowerProbe {
  /** Unmasked WebGL renderer string, '' when unknown. */
  renderer: string;
  /** navigator.deviceMemory in GiB, undefined where the browser does not expose it. */
  deviceMemory?: number;
}

export interface PowerDecision {
  power: EffectivePower;
  /** Why: 'option', a renderer match, 'deviceMemory <= 4' or 'desktop GPU'. */
  reason: string;
}

const WEAK_GPU = /\b(V3D|VideoCore|Mali|Adreno|PowerVR|llvmpipe|SwiftShader|softpipe)/i;

/** The weak-GPU family a renderer string belongs to, or null. */
export function weakRenderer(renderer: string): string | null {
  return WEAK_GPU.exec(renderer)?.[1] ?? null;
}

export function decidePower(mode: PowerMode, probe: () => PowerProbe): PowerDecision {
  if (mode !== 'auto') return { power: mode, reason: 'option' };
  const p = probe();
  const gpu = weakRenderer(p.renderer);
  if (gpu) return { power: 'low', reason: gpu };
  if (p.deviceMemory !== undefined && p.deviceMemory <= 4) return { power: 'low', reason: 'deviceMemory <= 4' };
  return { power: 'full', reason: p.renderer || 'unknown GPU' };
}

let cached: PowerProbe | null = null;

/** Reads the GPU once per page from a throwaway WebGL context, released right away. */
export function probePower(): PowerProbe {
  if (cached) return cached;
  let renderer = '';
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      renderer = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    // No WebGL at all: leave the decision to deviceMemory.
  }
  const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  cached = { renderer, deviceMemory: typeof deviceMemory === 'number' ? deviceMemory : undefined };
  return cached;
}
