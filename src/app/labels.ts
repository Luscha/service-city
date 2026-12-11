import * as THREE from 'three';
import type { BuildingPlacement, CityLayout } from '../layout/types';
import type { Condition, Incident, IncidentThresholds } from '../model/incidents';
import type { Service } from '../model/types';
import { CONDITION_LABEL, fmtErr, fmtMs, fmtRate, trigger } from './format';

export type LabelMode = 'off' | 'names' | 'red' | 'incidents';

export interface LabelSettings {
  mode: LabelMode;
  fontFamily: string;
}

export const DEFAULT_LABELS: LabelSettings = { mode: 'incidents', fontFamily: 'system-ui, sans-serif' };

export interface LabelSource {
  layout: CityLayout | null;
  services: Map<string, Service>;
  incidents: Map<string, Incident>;
  thresholds: IncidentThresholds;
  /** Building the auto camera is lingering on; its tag stands out. */
  focus: string | null;
}

interface Tag {
  el: HTMLDivElement;
  html: string;
  cls: string;
  w: number;
  h: number;
  opacity: number;
  occluded: boolean;
  /** Seconds until the next occlusion test (staggered so tests spread over frames). */
  occT: number;
}

const RANK: Record<Condition, number> = { burnt: 3, burning: 4, warning: 2, dark: 0, unmonitored: 0, healthy: 0 };
const INCIDENT: ReadonlySet<Condition> = new Set(['warning', 'burning', 'burnt']);
const STYLE_ID = 'service-city-label-style';
const CSS = `
.sc-labels { position: absolute; inset: 0; overflow: hidden; pointer-events: none; z-index: 1; }
.sc-tag { position: absolute; left: 0; top: 0; padding: 2px 7px 3px; border-radius: 4px; white-space: nowrap;
  background: rgba(20, 24, 32, 0.8); color: #eef1f6; font-size: 11px; line-height: 1.3; font-weight: 500;
  border-left: 3px solid #8a94a8; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35); transform-origin: 50% 100%;
  will-change: transform, opacity; display: none; }
.sc-tag b { font-weight: 600; }
.sc-tag .sc-sub { font-size: 10px; opacity: 0.8; font-variant-numeric: tabular-nums; }
.sc-tag.sc-warning { border-left-color: #f5b73b; }
.sc-tag.sc-warning .sc-sub { color: #ffd27a; opacity: 1; }
.sc-tag.sc-burning { border-left-color: #ff5a1f; background: rgba(58, 14, 6, 0.9); }
.sc-tag.sc-burning .sc-sub { color: #ff9b6b; opacity: 1; }
.sc-tag.sc-burnt { border-left-color: #b9aca2; background: rgba(16, 13, 12, 0.92); }
.sc-tag.sc-dark { border-left-color: #59627a; color: #b9c0cf; }
.sc-tag.sc-unmonitored { border-left-color: #9aa3b2; border-left-style: dashed; background: rgba(46, 50, 58, 0.78); color: #d3d8e0; }
.sc-tag.sc-focus { box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.7), 0 2px 10px rgba(0, 0, 0, 0.5); }
`;

const _v = new THREE.Vector3();
const _dir = new THREE.Vector3();

/**
 * Floating name tags as a pooled DOM overlay, positioned once per frame: cheap for ~100 tags,
 * crisp at any DPI and styled with the host's font. Tags shrink with distance, hide behind
 * buildings (ray vs footprint boxes, a few tests per frame), and are decluttered greedily by
 * priority: the camera's focus first, then incidents by severity, then traffic.
 */
export class Labels {
  readonly settings: LabelSettings;
  readonly root: HTMLDivElement;
  private tags = new Map<string, Tag>();
  private boxes: BuildingPlacement[] = [];
  private boxesOf: CityLayout | null = null;

  constructor(container: HTMLElement, settings: Partial<LabelSettings> = {}) {
    this.settings = { ...DEFAULT_LABELS, ...settings };
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.appendChild(style);
    }
    this.root = document.createElement('div');
    this.root.className = 'sc-labels';
    this.root.style.fontFamily = this.settings.fontFamily;
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.appendChild(this.root);
  }

  setFont(fontFamily: string): void {
    this.settings.fontFamily = fontFamily;
    this.root.style.fontFamily = fontFamily;
    for (const t of this.tags.values()) t.w = 0;
  }

  update(dt: number, camera: THREE.PerspectiveCamera, src: LabelSource): void {
    const L = src.layout;
    const mode = this.settings.mode;
    if (!L || mode === 'off') {
      for (const t of this.tags.values()) t.el.style.display = 'none';
      return;
    }
    if (this.boxesOf !== L) {
      this.boxes = [...Object.values(L.buildings), ...L.fillers];
      this.boxesOf = L;
    }
    const W = this.root.clientWidth, H = this.root.clientHeight;
    const wanted: { id: string; tag: Tag; x: number; y: number; s: number; prio: number; dist: number }[] = [];
    const seen = new Set<string>();
    for (const id in L.buildings) {
      const s = src.services.get(id);
      if (!s) continue;
      const inc = src.incidents.get(id);
      const cond: Condition = inc?.condition ?? 'healthy';
      if (mode === 'incidents' && !INCIDENT.has(cond)) continue;
      seen.add(id);
      const b = L.buildings[id];
      let tag = this.tags.get(id);
      if (!tag) {
        const el = document.createElement('div');
        el.className = 'sc-tag';
        this.root.appendChild(el);
        tag = { el, html: '', cls: '', w: 0, h: 0, opacity: 0, occluded: false, occT: Math.random() * 0.25 };
        this.tags.set(id, tag);
      }
      const html = this.content(mode, s, cond, src.thresholds);
      if (html !== tag.html) {
        tag.html = html;
        tag.el.innerHTML = html;
        tag.w = 0;
      }
      const cls = `sc-tag${cond === 'healthy' ? '' : ` sc-${cond}`}${src.focus === id ? ' sc-focus' : ''}`;
      if (cls !== tag.cls) {
        tag.cls = cls;
        tag.el.className = cls;
      }
      _v.set(b.cx, b.y + b.height + 0.18, b.cz);
      const dist = camera.position.distanceTo(_v);
      tag.occT -= dt;
      if (tag.occT <= 0) {
        tag.occT = 0.25;
        tag.occluded = this.occluded(camera.position, _v, id);
      }
      _v.project(camera);
      if (_v.z > 1 || _v.x < -1.15 || _v.x > 1.15 || _v.y < -1.15 || _v.y > 1.2 || tag.occluded) {
        tag.opacity = 0;
        tag.el.style.display = 'none';
        continue;
      }
      const focus = src.focus === id;
      const scale = THREE.MathUtils.clamp(26 / dist, 0.82, 1.08) * (focus ? 1.15 : 1);
      const prio = (focus ? 1000 : 0) + RANK[cond] * 100 + (inc?.severity ?? 0) * 10 + Math.log10(1 + s.requestRate * 1000);
      wanted.push({ id, tag, x: (_v.x * 0.5 + 0.5) * W, y: (-_v.y * 0.5 + 0.5) * H, s: scale, prio, dist });
    }
    for (const [id, t] of this.tags) {
      if (!seen.has(id)) {
        t.el.remove();
        this.tags.delete(id);
      }
    }
    // Measure new or changed tags in one pass (one layout flush).
    for (const w of wanted) {
      if (w.tag.w) continue;
      w.tag.el.style.display = 'block';
      w.tag.el.style.transform = 'none';
    }
    for (const w of wanted) {
      if (w.tag.w) continue;
      w.tag.w = w.tag.el.offsetWidth;
      w.tag.h = w.tag.el.offsetHeight;
    }
    wanted.sort((a, b) => b.prio - a.prio || a.dist - b.dist);
    const placed: [number, number, number, number][] = [];
    const k = Math.min(1, dt * 8);
    for (const w of wanted) {
      const tw = w.tag.w * w.s, th = w.tag.h * w.s;
      const x0 = w.x - tw / 2, y0 = w.y - th - 4;
      const free = !placed.some(([a, b, c, d]) => x0 < c + 3 && x0 + tw > a - 3 && y0 < d + 2 && y0 + th > b - 2);
      if (free) placed.push([x0, y0, x0 + tw, y0 + th]);
      w.tag.opacity += ((free ? 1 : 0) - w.tag.opacity) * k;
      if (w.tag.opacity < 0.02 && !free) {
        w.tag.el.style.display = 'none';
        continue;
      }
      const el = w.tag.el;
      el.style.display = 'block';
      el.style.opacity = w.tag.opacity.toFixed(2);
      el.style.transform = `translate(${(x0 - (w.tag.w - tw) / 2).toFixed(1)}px, ${(y0 - (w.tag.h - th)).toFixed(1)}px) scale(${w.s.toFixed(3)})`;
    }
  }

  private content(mode: LabelMode, s: Service, cond: Condition, th: IncidentThresholds): string {
    const name = `<b>${escape(s.name)}</b>`;
    if (cond === 'unmonitored') return `${name}<div class="sc-sub">${CONDITION_LABEL[cond]}</div>`;
    if (mode === 'names') return name;
    if (mode === 'red') {
      return `${name}<div class="sc-sub">${fmtRate(s.requestRate)} · ${fmtErr(s.errorRate)} · ${fmtMs(s.p95ms)}</div>`;
    }
    return `${name}<div class="sc-sub">${CONDITION_LABEL[cond]} · ${trigger(s, cond, th)}</div>`;
  }

  /** Is the segment camera -> anchor blocked by any other building or filler footprint box? */
  private occluded(cam: THREE.Vector3, anchor: THREE.Vector3, self: string): boolean {
    _dir.copy(anchor).sub(cam);
    const len = _dir.length();
    _dir.divideScalar(len);
    for (const b of this.boxes) {
      if (b.serviceId === self) continue;
      const t = rayBox(cam, _dir, b.cx - b.w / 2, b.y, b.cz - b.d / 2, b.cx + b.w / 2, b.y + b.height * 0.92, b.cz + b.d / 2);
      if (t >= 0 && t < len - 0.2) return true;
    }
    return false;
  }

  dispose(): void {
    this.root.remove();
    this.tags.clear();
  }
}

/** Slab test: distance along the ray to an axis-aligned box, or -1. */
export function rayBox(o: THREE.Vector3, d: THREE.Vector3, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number {
  let tmin = 0, tmax = Infinity;
  const axes: [number, number, number, number][] = [[o.x, d.x, x0, x1], [o.y, d.y, y0, y1], [o.z, d.z, z0, z1]];
  for (const [p, v, lo, hi] of axes) {
    if (Math.abs(v) < 1e-9) {
      if (p < lo || p > hi) return -1;
      continue;
    }
    let a = (lo - p) / v, b = (hi - p) / v;
    if (a > b) [a, b] = [b, a];
    tmin = Math.max(tmin, a);
    tmax = Math.min(tmax, b);
    if (tmin > tmax) return -1;
  }
  return tmin;
}

function escape(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
