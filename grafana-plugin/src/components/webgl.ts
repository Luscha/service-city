export const contextLostMessage =
  'The browser took back the 3D graphics (WebGL) context of this panel, usually because too many 3D panels are open at once (Chrome keeps about 16) or the graphics driver restarted. The panel redraws itself if the browser gives the context back.';

export function webglUnavailableMessage(e: unknown): string {
  const detail = e instanceof Error ? e.message : String(e ?? '');
  return `Service City needs WebGL 2, which this browser cannot provide right now: hardware acceleration may be off, the GPU blocklisted, or too many 3D panels open.${detail ? ` (${detail})` : ''}`;
}

/**
 * Follows the WebGL context of a canvas. Calling preventDefault on the loss tells the browser the
 * page can restore it, without which it never sends webglcontextrestored.
 */
export function watchContext(
  canvas: HTMLCanvasElement | undefined,
  on: { lost: () => void; restored: () => void }
): () => void {
  if (!canvas?.addEventListener) {
    return () => {};
  }
  const lost = (e: Event) => {
    e.preventDefault();
    on.lost();
  };
  const restored = () => on.restored();
  canvas.addEventListener('webglcontextlost', lost);
  canvas.addEventListener('webglcontextrestored', restored);
  return () => {
    canvas.removeEventListener('webglcontextlost', lost);
    canvas.removeEventListener('webglcontextrestored', restored);
  };
}
