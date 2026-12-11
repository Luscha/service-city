import type { NavGraph } from '../layout/types';

/** A* over the pedestrian graph. Returns node indices from start to goal, or null when unreachable. */
export function findPath(g: NavGraph, start: number, goal: number): number[] | null {
  if (start === goal) return [start];
  const n = g.nodes.length;
  const gScore = new Float64Array(n).fill(Infinity);
  const fScore = new Float64Array(n).fill(Infinity);
  const came = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const goalNode = g.nodes[goal];
  const h = (i: number) => Math.hypot(g.nodes[i].x - goalNode.x, g.nodes[i].z - goalNode.z);
  const heap = new MinHeap();
  gScore[start] = 0;
  fScore[start] = h(start);
  heap.push(start, fScore[start]);
  while (heap.size) {
    const cur = heap.pop();
    if (cur === goal) {
      const path = [cur];
      for (let c = came[cur]; c !== -1; c = came[c]) path.push(c);
      return path.reverse();
    }
    if (closed[cur]) continue;
    closed[cur] = 1;
    const a = g.nodes[cur];
    for (const nb of g.adj[cur]) {
      if (closed[nb]) continue;
      const b = g.nodes[nb];
      // Benches and doors are destinations, not shortcuts.
      if (nb !== goal && (b.kind === 'door' || b.kind === 'bench')) continue;
      const t = gScore[cur] + Math.hypot(a.x - b.x, a.z - b.z);
      if (t < gScore[nb]) {
        gScore[nb] = t;
        came[nb] = cur;
        fScore[nb] = t + h(nb);
        heap.push(nb, fScore[nb]);
      }
    }
  }
  return null;
}

class MinHeap {
  private ids: number[] = [];
  private keys: number[] = [];
  get size(): number {
    return this.ids.length;
  }
  push(id: number, k: number): void {
    this.ids.push(id);
    this.keys.push(k);
    let i = this.ids.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= this.keys[i]) break;
      this.swap(i, p);
      i = p;
    }
  }
  pop(): number {
    const top = this.ids[0];
    const lastId = this.ids.pop()!;
    const lastKey = this.keys.pop()!;
    if (this.ids.length) {
      this.ids[0] = lastId;
      this.keys[0] = lastKey;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < this.ids.length && this.keys[l] < this.keys[m]) m = l;
        if (r < this.ids.length && this.keys[r] < this.keys[m]) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }
  private swap(a: number, b: number): void {
    [this.ids[a], this.ids[b]] = [this.ids[b], this.ids[a]];
    [this.keys[a], this.keys[b]] = [this.keys[b], this.keys[a]];
  }
}
