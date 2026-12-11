import type { DataFrame } from '@grafana/data';
import { getBackendSrv } from '@grafana/runtime';
import type { CityApp } from '@city/app/cityApp';
import type { RouteHop } from '@city/npc/walkers';
import { routeOf, spansOf, traceIds } from './traces';

export interface TraceWalkerConfig {
  enabled: boolean;
  datasourceUid: string;
  sample: number;
  /** service name -> serviceId */
  byName: Map<string, string>;
}

/**
 * Replays real traces as walkers: trace ids come from a TraceQL search query in the panel, each
 * sampled trace is fetched through Grafana's data source proxy, and its service hops become a
 * walker's route. Span time is compressed onto a calm scale: slow hops queue longer at the door,
 * failed hops sprint. Without traces the city keeps its full service-graph walkers.
 */
export class TraceWalkers {
  private cfg: TraceWalkerConfig = { enabled: false, datasourceUid: '', sample: 12, byName: new Map() };
  private seen = new Set<string>();
  private queue: RouteHop[][] = [];
  private timer: ReturnType<typeof setInterval>;
  private generation = 0;
  readonly stats = { fetched: 0, failed: 0, routes: 0, spawned: 0 };
  /** Whether the Tempo behind the proxy has the v2 trace API (unknown until the first fetch). */
  private v2: boolean | undefined;

  constructor(private app: CityApp) {
    this.timer = setInterval(() => this.spawnNext(), 900);
  }

  configure(cfg: TraceWalkerConfig): void {
    if (cfg.datasourceUid !== this.cfg.datasourceUid) {
      // Trace ids, the queue and the API version belong to the previous data source.
      this.generation++;
      this.seen.clear();
      this.queue = [];
      this.v2 = undefined;
    }
    this.cfg = cfg;
    if (!cfg.enabled) {
      this.queue = [];
      this.setEdgeWalkers(true);
    }
  }

  /** New search results: fetch the traces not replayed yet (up to `sample`). */
  async refresh(frames: DataFrame[]): Promise<void> {
    const { enabled, datasourceUid, sample } = this.cfg;
    if (!enabled || !datasourceUid) {
      return this.setEdgeWalkers(true);
    }
    const ids = traceIds(frames)
      .filter((id) => !this.seen.has(id))
      .slice(0, sample);
    if (!ids.length && !this.queue.length) {
      this.setEdgeWalkers(traceIds(frames).length === 0);
      return;
    }
    const gen = ++this.generation;
    const routes = await Promise.all(
      ids.map((id) =>
        this.fetchRoute(id).catch(() => {
          this.stats.failed++;
          return null;
        })
      )
    );
    this.stats.fetched += ids.length;
    if (gen !== this.generation) {
      return;
    }
    for (const id of ids) {
      this.seen.add(id);
    }
    if (this.seen.size > 2000) {
      this.seen = new Set([...this.seen].slice(-1000));
    }
    for (const r of routes) {
      if (r) {
        this.queue.push(r);
        this.stats.routes++;
      }
    }
    this.setEdgeWalkers(this.queue.length === 0 && routes.every((r) => !r));
  }

  /**
   * Tempo's v2 trace API answers a trace that is gone with an empty 200, so expired search hits
   * do not show up as failed requests; Tempo without v2 gets the v1 path.
   */
  private async fetchRoute(traceId: string): Promise<RouteHop[] | null> {
    const base = `/api/datasources/proxy/uid/${encodeURIComponent(this.cfg.datasourceUid)}/api`;
    const get = (path: string) =>
      getBackendSrv().get(`${base}${path}/${encodeURIComponent(traceId)}`, undefined, undefined, {
        showErrorAlert: false,
      });
    let res: unknown;
    if (this.v2 !== false) {
      try {
        res = await get('/v2/traces');
        this.v2 = true;
      } catch (e) {
        if ((e as { status?: number })?.status !== 404 || this.v2) {
          throw e;
        }
        this.v2 = false;
      }
    }
    if (this.v2 === false) {
      res = await get('/traces');
    }
    return routeOf(spansOf(res), this.cfg.byName);
  }

  private spawnNext(): void {
    const w = this.app.walkers;
    if (!w || !this.cfg.enabled) {
      return;
    }
    const route = this.queue.shift();
    if (route && w.spawnRoute(route)) {
      this.stats.spawned++;
    }
  }

  /** Trace walkers take over most of the street; service-graph walkers fill in at a third. */
  private setEdgeWalkers(on: boolean): void {
    if (this.app.walkers) {
      this.app.walkers.edgeDensity = on ? 1 : 0.35;
    }
  }

  dispose(): void {
    clearInterval(this.timer);
    this.queue = [];
  }
}
