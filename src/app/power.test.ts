import { describe, expect, it } from 'vitest';
import { decidePower, weakGpu, weakRenderer } from './power';

describe('weakRenderer', () => {
  it.each([
    ['V3D 4.2.14.0', 'V3D'],
    ['Broadcom V3D 7.1.7', 'V3D'],
    ['ANGLE (Broadcom, V3D 4.2, OpenGL ES 3.1 Mesa 23.2.1)', 'V3D'],
    ['VideoCore IV HW', 'VideoCore'],
    ['Mali-G52 MC2', 'Mali'],
    ['ANGLE (ARM, Mali-G610, OpenGL ES 3.2)', 'Mali'],
    ['Adreno (TM) 640', 'Adreno'],
    ['PowerVR Rogue GE8320', 'PowerVR'],
    ['llvmpipe (LLVM 15.0.7, 256 bits)', 'llvmpipe'],
    ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', 'SwiftShader'],
    ['Gallium 0.4 on softpipe', 'softpipe'],
  ])('%s is weak', (s, family) => {
    expect(weakRenderer(s)).toBe(family);
  });

  it.each([
    'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    'AMD Radeon RX 7900 XTX (radeonsi, navi31, LLVM 17.0.6, DRM 3.54, 6.6.0)',
    'Mesa Intel(R) UHD Graphics 620 (KBL GT2)',
    'Apple M2',
    '',
  ])('%s is not weak', (s) => {
    expect(weakRenderer(s)).toBeNull();
  });
});

describe('weakGpu', () => {
  it('Firefox on a Raspberry Pi: sanitized renderer, Broadcom vendor', () => {
    expect(weakGpu('Generic Renderer', 'Broadcom')).toBe('Broadcom');
  });

  it('a Broadcom vendor is weak whatever the renderer says', () => {
    expect(weakGpu('Mesa', 'Broadcom')).toBe('Broadcom');
  });

  it.each(['ARM', 'Qualcomm', 'Imagination Technologies'])('Generic Renderer with vendor %s is weak', (vendor) => {
    expect(weakGpu('Generic Renderer', vendor)).toMatch(/\(Generic Renderer\)$/);
  });

  it('a renderer match still wins and a weak family in the vendor counts', () => {
    expect(weakGpu('V3D 4.2', 'Broadcom')).toBe('V3D');
    expect(weakGpu('Generic Renderer', 'Mali')).toBe('Mali');
  });

  it.each([
    ['Generic Renderer', 'Mozilla'],
    ['Generic Renderer', 'Intel'],
    ['Generic Renderer', ''],
    ['AMD Radeon RX 7900 XTX', 'AMD'],
    ['Apple M2', 'Apple'],
  ])('%s / %s is not weak', (renderer, vendor) => {
    expect(weakGpu(renderer, vendor)).toBeNull();
  });
});

describe('decidePower', () => {
  const never = () => {
    throw new Error('probed');
  };

  it('honours an explicit mode without probing', () => {
    expect(decidePower('full', never)).toEqual({ power: 'full', reason: 'option' });
    expect(decidePower('low', never)).toEqual({ power: 'low', reason: 'option' });
  });

  it('auto goes low on a weak GPU', () => {
    expect(decidePower('auto', () => ({ renderer: 'V3D 7.1', deviceMemory: 8 }))).toEqual({ power: 'low', reason: 'V3D' });
  });

  it('auto goes low for Firefox on a Raspberry Pi (no deviceMemory)', () => {
    expect(decidePower('auto', () => ({ renderer: 'Generic Renderer', vendor: 'Broadcom' }))).toEqual({ power: 'low', reason: 'Broadcom' });
  });

  it('auto goes low with 4 GiB or less', () => {
    expect(decidePower('auto', () => ({ renderer: 'Apple M2', deviceMemory: 4 })).power).toBe('low');
    expect(decidePower('auto', () => ({ renderer: 'Apple M2', deviceMemory: 8 })).power).toBe('full');
  });

  it('auto stays full when nothing is known', () => {
    expect(decidePower('auto', () => ({ renderer: '' })).power).toBe('full');
  });
});
