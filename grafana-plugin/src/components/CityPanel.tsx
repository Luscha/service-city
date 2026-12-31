import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { css } from '@emotion/css';
import { LoadingState, type GrafanaTheme2, type PanelProps } from '@grafana/data';
import { config, getTemplateSrv, locationService } from '@grafana/runtime';
import {
  Button,
  ContextMenu,
  LoadingPlaceholder,
  MenuGroup,
  MenuItem,
  Spinner,
  useStyles2,
  useTheme2,
} from '@grafana/ui';
import { CityApp } from '@city/app/cityApp';
import { CONDITION_LABEL, fmtErr, fmtMs, fmtRate } from '@city/app/format';
import { decidePower, probePower, type PowerDecision } from '@city/app/power';
import type { Condition } from '@city/model/incidents';
import type { Service } from '@city/model/types';
import { PLUGIN_ID } from '../constants';
import { cacheKey, loadCache, saveCache } from '../data/cache';
import { frameRows } from '../data/frames';
import { resolveDatasource, runtimeDeps } from '../data/datasources';
import { exploreUrl, promQuery, traceQL } from '../data/links';
import { effectiveOptions } from '../data/power';
import { hasData, mapToDataset, type Mapped, type RoleRows, type ServiceMeta } from '../data/mapping';
import { loadRegistry, parseRegistry, registryKey, saveRegistry } from '../data/registry';
import { framesByRole, isTracedInventory } from '../data/roles';
import { scopeOf, scopeTag } from '../data/scope';
import { rulesFor } from '../data/rules';
import { TraceWalkers } from '../data/traceWalkers';
import type { CityInstanceState, CityOptions } from '../types';
import { contextLostMessage, watchContext, webglUnavailableMessage } from './webgl';

declare let __webpack_public_path__: string;

/** Assets ship in the plugin's own static folder: public/plugins/<id>/city/. */
function assetBase(): string {
  let base = `${config.appSubUrl ?? ''}/public/plugins/${PLUGIN_ID}/`;
  try {
    if (typeof __webpack_public_path__ === 'string' && __webpack_public_path__) {
      base = __webpack_public_path__;
    }
  } catch {
    // not bundled by webpack (tests)
  }
  return `${base.replace(/\/?$/, '/')}city/`;
}

const dashboardUid = () => /\/d\/([^/]+)/.exec(locationService.getLocation().pathname)?.[1];

interface Info {
  s: Service;
  meta: ServiceMeta;
  cond: Condition;
}

/** The building under the pointer, with its data as of the last pick or data update. */
interface Pointer extends Info {
  id: string;
  x: number;
  y: number;
}

/** A clicked building, with its data captured when the menu opened. */
interface Menu extends Info {
  x: number;
  y: number;
}

const NO_ROWS: RoleRows = { rate: [], errors: [], p95: [], edges: [], edgeErrors: [] };

type Props = PanelProps<CityOptions> & { onInstanceStateChange?: (state: CityInstanceState) => void };

/**
 * Antialiasing is fixed when the WebGL context is created, so a change of power mode remounts the
 * city; so does a lost WebGL context, which cannot be drawn into again.
 */
export const CityPanel = (props: Props) => {
  const mode = props.options.powerMode ?? 'auto';
  const power = useMemo(() => decidePower(mode, probePower), [mode]);
  const [generation, setGeneration] = useState(0);
  const rebuild = useCallback(() => setGeneration((g) => g + 1), []);
  return <City key={`${power.power}:${generation}`} {...props} power={power} rebuild={rebuild} />;
};

const City = (props: Props & { power: PowerDecision; rebuild: () => void }) => {
  const {
    data,
    width,
    height,
    id: panelId,
    timeRange,
    replaceVariables,
    onInstanceStateChange,
    power,
    rebuild,
  } = props;
  const options = useMemo(() => effectiveOptions(props.options, power.power), [props.options, power.power]);
  const theme = useTheme2();
  const styles = useStyles2(getStyles);
  const box = useRef<HTMLDivElement>(null);
  const appRef = useRef<CityApp | null>(null);
  const traceRef = useRef<TraceWalkers | null>(null);
  const mappedRef = useRef<Mapped | null>(null);
  const built = useRef(false);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const lastState = useRef('');
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [glError, setGlError] = useState<string | null>(null);
  const [contextLost, setContextLost] = useState(false);
  const [hasCity, setHasCity] = useState(false);
  const [fromCache, setFromCache] = useState(false);
  const [tip, setTip] = useState<Pointer | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const down = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    let app: CityApp;
    try {
      app = new CityApp(box.current!, {
        assetBase: assetBase(),
        pixelRatioCap: options.pixelRatio,
        lowPower: power.power === 'low',
        still: power.power === 'low',
        walkers: {
          maxWalkers: options.maxWalkers,
          animHz: options.animHz,
          lodNear: options.lodNear,
          lodFar: options.lodFar,
          shadows: options.walkerShadows,
        },
        fire: { budget: options.particleBudget },
        autoCamera: { enabled: options.autoCamera, resumeAfter: options.autoResume },
        labels: { mode: options.labels, fontFamily: theme.typography.fontFamily },
        layoutSeed: options.layoutSeed,
      });
    } catch (e) {
      // The renderer needs the mounted container, so its failure can only surface here.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setGlError(webglUnavailableMessage(e));
      return;
    }
    appRef.current = app;
    const unwatch = watchContext(app.renderer.domElement, {
      lost: () => {
        app.stop();
        setContextLost(true);
      },
      restored: rebuild,
    });
    // Handle for browser automation (screenshots, perf checks); not part of any API.
    (box.current as HTMLDivElement & { serviceCity?: CityApp }).serviceCity = app;
    box.current!.dataset.serviceCity = '';
    box.current!.dataset.power = power.power;
    let cancelled = false;
    app
      .init()
      .then(() => {
        if (cancelled) {
          return;
        }
        traceRef.current = new TraceWalkers(app);
        (box.current as HTMLDivElement & { serviceCityTraces?: TraceWalkers }).serviceCityTraces = traceRef.current;
        setReady(true);
        app.start();
      })
      .catch((e) => !cancelled && setError(`Could not load the city assets: ${e?.message ?? e}`));
    return () => {
      cancelled = true;
      unwatch();
      traceRef.current?.dispose();
      traceRef.current = null;
      app.dispose();
      appRef.current = null;
    };
    // The app lives as long as the panel; option changes are applied below without recreating it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Options that tune the running app.
  useEffect(() => {
    const app = appRef.current;
    if (!app) {
      return;
    }
    Object.assign(app.incidents.thresholds, {
      warnError: options.warnError,
      burnError: options.burnError,
      warnLatency: options.warnLatency,
      burnLatency: options.burnLatency,
      burnoutSeconds: options.burnoutSeconds,
      calmSeconds: options.calmSeconds,
    });
    app.setShadowQuality(options.shadowQuality);
    app.fire.settings.budget = options.particleBudget;
    app.labels.settings.mode = options.labels;
    app.labels.setFont(theme.typography.fontFamily);
    app.auto.settings.resumeAfter = options.autoResume;
    app.auto.setEnabled(options.autoCamera);
    app.setTimeOfDay(options.timeMode === 'clock' ? 'clock' : options.hour);
    app.renderer.setPixelRatio(Math.min(window.devicePixelRatio, options.pixelRatio));
    app.resize();
    if (app.walkers) {
      Object.assign(app.walkers.settings, {
        maxWalkers: options.maxWalkers,
        animHz: options.animHz,
        lodNear: options.lodNear,
        lodFar: options.lodFar,
      });
      app.walkers.setShadows(options.walkerShadows);
    }
    app.cars.setCount(options.cars);
    app.setLayoutSeed(options.layoutSeed);
    if (app.still) {
      app.redrawInterval = options.redrawInterval;
      app.maxFps = options.overlayFps;
    }
  }, [ready, options, theme]);

  const roles = useMemo(() => framesByRole(data.series, options), [data.series, options]);
  const rules = useMemo(() => rulesFor(options.rulesPreset, options.rules), [options.rulesPreset, options.rules]);

  const rows = useMemo<RoleRows>(
    () => ({
      rate: roles.rate.flatMap(frameRows),
      errors: roles.errors.flatMap(frameRows),
      p95: roles.p95.flatMap(frameRows),
      edges: roles.edges.flatMap(frameRows),
      edgeErrors: roles.edgeErrors.flatMap(frameRows),
      inventory: roles.inventory.filter((f) => !isTracedInventory(f.refId, options)).flatMap(frameRows),
      tracedInventory: roles.inventory.filter((f) => isTracedInventory(f.refId, options)).flatMap(frameRows),
    }),
    [roles, options]
  );
  const noData = useMemo(() => !hasData(rows), [rows]);
  // Whether the panel asks for the data at all, from the request's refIds: an empty answer to a
  // configured panel is a quiet window or a slow backend, not a setup problem.
  const configured = useMemo(() => {
    const asked = (data.request?.targets ?? []).map((t) => ({ refId: t.refId, fields: [], length: 0 }));
    const r = framesByRole(asked, options);
    return r.rate.length + r.edges.length + r.inventory.length > 0;
  }, [data.request, options]);

  const info = (id: string | null | undefined): Info | null => {
    const app = appRef.current;
    const s = id ? app?.services.get(id) : undefined;
    const meta = id ? mappedRef.current?.meta.get(id) : undefined;
    if (!app || !s || !meta) {
      return null;
    }
    return { s, meta, cond: app.incidents.incidents.get(id!)?.condition ?? 'healthy' };
  };

  // Resolved on every render: variables change without the options changing.
  const variableNames = getTemplateSrv()
    .getVariables()
    .map((v) => v.name);
  const scope = scopeTag(scopeOf(data.request?.targets, variableNames, (v) => replaceVariables(v)));

  // Data -> dataset; the core diffs it against the running city. Until the first query returns, the
  // last rows of this panel (if any) draw the city; fresh rows always replace them in place. An
  // answer without data turns every building dark: old values must not pass for live ones.
  useEffect(() => {
    const app = appRef.current;
    const loading = data.state === LoadingState.Loading || data.state === LoadingState.NotStarted;
    if (!ready || !app) {
      return;
    }
    const cKey = cacheKey(dashboardUid(), panelId);
    const fresh = !loading && !noData;
    const empty = !loading && noData;
    const source = fresh ? rows : empty ? NO_ROWS : !built.current ? loadCache(cKey, Date.now(), scope) : null;
    if (!source) {
      return;
    }
    const key = registryKey(dashboardUid(), panelId);
    const frozen = parseRegistry(options.registry);
    const mapped = mapToDataset(
      source,
      {
        rules: rules.rules,
        tierScale: options.tierScale,
        tierMin: options.tierMin,
        tierMax: options.tierMax,
        latencyUnit: options.latencyUnit,
      },
      frozen ?? loadRegistry(key),
      scope
    );
    if (empty && !built.current && !mapped.dataset.services.length) {
      return;
    }
    if (fresh) {
      if (!frozen) {
        saveRegistry(key, mapped.registry);
      }
      saveCache(cKey, rows, Date.now(), scope);
    }
    mappedRef.current = mapped;
    const ds = mapped.dataset;
    const first = !built.current;
    built.current = true;
    const run = chain.current.then(() => (first ? app.setDataset(ds, false) : app.update(ds)));
    chain.current = run.then(
      () => undefined,
      () => undefined
    );
    run.then(
      () => {
        setHasCity(true);
        // An open tooltip follows the new values (or closes if its building is gone).
        setTip((t) => {
          const i = t && info(t.id);
          return t && i ? { ...t, ...i } : null;
        });
      },
      (e) => setError(`City update failed: ${e?.message ?? e}`)
    );
    setFromCache(!fresh && !empty);
    if (!fresh) {
      return;
    }
    const state: CityInstanceState = {
      registry: JSON.stringify(frozen ?? mapped.registry),
      services: ds.services.length,
      districts: [...new Set(ds.services.map((s) => s.namespace))].sort(),
      power: { mode: power.power, reason: power.reason },
    };
    const json = JSON.stringify(state);
    if (json !== lastState.current) {
      lastState.current = json;
      onInstanceStateChange?.(state);
    }
  }, [
    ready,
    rows,
    noData,
    rules,
    data.state,
    options.registry,
    options.tierScale,
    options.tierMin,
    options.tierMax,
    options.latencyUnit,
    panelId,
    onInstanceStateChange,
    power,
    scope,
  ]);

  const deps = runtimeDeps((v) => replaceVariables(v));
  const tempo = resolveDatasource(options.tracesDatasource, 'tempo', data.request?.targets, deps);
  const prom = resolveDatasource(options.metricsDatasource, 'prometheus', data.request?.targets, deps);
  const tempoUid = tempo.ds?.uid ?? '';

  // Optional: walkers that replay real traces.
  useEffect(() => {
    const tw = traceRef.current;
    if (!tw || !ready) {
      return;
    }
    tw.configure({
      enabled: options.traceWalkers,
      datasourceUid: tempoUid,
      sample: options.traceSample,
      byName: mappedRef.current?.byName ?? new Map(),
    });
    if (options.traceWalkers) {
      tw.refresh(roles.traces);
    }
  }, [ready, roles, options.traceWalkers, tempoUid, options.traceSample]);

  const onMove = (e: React.PointerEvent) => {
    if (menu || e.buttons) {
      return;
    }
    const id = appRef.current?.pickAt(e.clientX, e.clientY);
    const r = box.current!.getBoundingClientRect();
    const hit = info(id);
    setTip(id && hit ? { ...hit, id, x: e.clientX - r.left, y: e.clientY - r.top } : null);
  };
  const onDown = (e: React.PointerEvent) => (down.current = { x: e.clientX, y: e.clientY });
  const onClick = (e: React.MouseEvent) => {
    const d = down.current;
    if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) {
      return;
    }
    const hit = info(appRef.current?.pickAt(e.clientX, e.clientY));
    if (hit) {
      setTip(null);
      setMenu({ ...hit, x: e.clientX, y: e.clientY });
    }
  };

  const loading = data.state === LoadingState.Loading || data.state === LoadingState.NotStarted;
  // Grafana reports a failed request in `error`; `errors` carries per-query failures.
  const failure =
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    data.errors?.[0]?.message ?? data.error?.message ?? 'The query failed.';
  // Grafana shows a failed query in the panel header; the overlay only says why there is no data.
  const noDataHint =
    noData && !loading
      ? data.state === LoadingState.Error
        ? hasCity
          ? `${failure} Every building is dark until the queries answer again.`
          : failure
        : !configured
          ? 'The panel needs a query with refId "rate" (or A), "edges" (or D) or "inventory".'
          : hasCity
            ? 'The queries returned no series in this time range, so every building is dark. Check the time range, the queries and the data source.'
            : 'The queries returned no series in this time range. Check the time range, the queries and the data source.'
      : null;
  const fatal = glError ?? (contextLost ? contextLostMessage : null) ?? error;
  const tipInfo = fatal ? null : tip;
  const menuInfo = menu;
  const promUid = prom.ds?.uid ?? '';
  const variable =
    options.serviceVariable &&
    getTemplateSrv()
      .getVariables()
      .some((v) => v.name === options.serviceVariable)
      ? options.serviceVariable
      : null;

  return (
    <div className={styles.wrap} style={{ width, height }}>
      <div
        ref={box}
        className={styles.city}
        onPointerMove={onMove}
        onPointerLeave={() => setTip(null)}
        onPointerDown={onDown}
        onClick={onClick}
      />
      {!hasCity && !fatal && !noDataHint && (
        <div className={styles.center} data-testid="city-loading">
          <LoadingPlaceholder text="Building the city…" />
        </div>
      )}
      {hasCity && (loading || fromCache) && (
        <div
          className={styles.note}
          data-testid="city-status"
          title={fromCache ? 'Showing the last known state while fresh data loads' : 'Refreshing'}
        >
          {loading && <Spinner inline size="sm" />}
          {fromCache && <span>cached</span>}
        </div>
      )}
      {noDataHint && !fatal && (
        <div className={hasCity ? styles.veil : styles.center} data-testid="city-nodata">
          <div className={styles.noData}>
            <div className={styles.noDataTitle}>No data</div>
            <div>{noDataHint}</div>
          </div>
        </div>
      )}
      {fatal && (
        <div className={styles.center} data-testid="city-fatal">
          <div className={styles.noData}>
            <div>{fatal}</div>
            {contextLost && !glError && (
              <Button size="sm" variant="secondary" icon="sync" onClick={rebuild} className={styles.reload}>
                Reload panel
              </Button>
            )}
          </div>
        </div>
      )}
      {rules.error && !fatal && <div className={styles.error}>{rules.error}</div>}
      {tipInfo && (
        <div
          className={styles.tip}
          data-testid="city-tooltip"
          style={{ left: Math.min(tip!.x + 14, width - 230), top: Math.min(tip!.y + 14, height - 110) }}
        >
          <div className={styles.tipTitle}>{tipInfo.meta.name}</div>
          <div className={styles.dim}>
            {tipInfo.meta.district} · {tipInfo.meta.kind}
            {tipInfo.meta.shared && tipInfo.meta.namespace ? ` · namespace ${tipInfo.meta.namespace}` : ''}
          </div>
          {tipInfo.meta.unmonitored ? (
            <div className={styles.dim}>In the inventory, but no service in Tempo reports it.</div>
          ) : (
            <div className={styles.red}>
              <span>{fmtRate(tipInfo.s.requestRate)}</span>
              <span>{fmtErr(tipInfo.s.errorRate)}</span>
              <span>{fmtMs(tipInfo.s.p95ms)}</span>
            </div>
          )}
          <div className={styles.state} data-cond={tipInfo.cond}>
            {CONDITION_LABEL[tipInfo.cond]}
          </div>
          {tipInfo.meta.unattributed && (
            <div className={styles.dim}>Some calls name this service without a namespace and are left out.</div>
          )}
        </div>
      )}
      {menu && menuInfo && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          renderMenuItems={() => (
            <MenuGroup label={menuInfo.meta.name}>
              {tempo.ds ? (
                <MenuItem
                  label="View traces"
                  icon="gf-traces"
                  url={exploreUrl(
                    {
                      datasource: { type: 'tempo', uid: tempo.ds.uid },
                      query: {
                        queryType: 'traceql',
                        query: traceQL(menuInfo.meta.name),
                        limit: 20,
                        tableType: 'traces',
                      },
                    },
                    timeRange.raw,
                    config.bootData.user?.orgId
                  )}
                />
              ) : (
                <div title={tempo.reason}>
                  <MenuItem label="View traces" description={tempo.reason} icon="gf-traces" disabled />
                </div>
              )}
              <div title={prom.reason}>
                <MenuItem
                  label="Request rate"
                  icon="graph-bar"
                  disabled={!promUid}
                  url={
                    promUid
                      ? exploreUrl(
                          {
                            datasource: { type: 'prometheus', uid: promUid },
                            query: {
                              expr: promQuery(options.linkRateQuery, menuInfo.meta.name, menuInfo.meta.namespace),
                              range: true,
                            },
                          },
                          timeRange.raw,
                          config.bootData.user?.orgId
                        )
                      : undefined
                  }
                />
              </div>
              <div title={prom.reason}>
                <MenuItem
                  label="Errors"
                  icon="exclamation-triangle"
                  disabled={!promUid}
                  url={
                    promUid
                      ? exploreUrl(
                          {
                            datasource: { type: 'prometheus', uid: promUid },
                            query: {
                              expr: promQuery(options.linkErrorQuery, menuInfo.meta.name, menuInfo.meta.namespace),
                              range: true,
                            },
                          },
                          timeRange.raw,
                          config.bootData.user?.orgId
                        )
                      : undefined
                  }
                />
              </div>
              {variable && (
                <MenuItem
                  label={`Follow in dashboard ($${variable})`}
                  icon="crosshair"
                  onClick={() => locationService.partial({ [`var-${variable}`]: menuInfo.meta.name }, true)}
                />
              )}
            </MenuGroup>
          )}
        />
      )}
    </div>
  );
};

const getStyles = (theme: GrafanaTheme2) => ({
  wrap: css({ position: 'relative', overflow: 'hidden' }),
  city: css({ position: 'absolute', inset: 0, cursor: 'grab', '&:active': { cursor: 'grabbing' } }),
  note: css({
    position: 'absolute',
    right: theme.spacing(1),
    bottom: theme.spacing(1),
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(0.75),
    padding: theme.spacing(0.25, 0.75),
    borderRadius: theme.shape.radius.pill,
    background: theme.colors.background.primary,
    opacity: 0.85,
    pointerEvents: 'none',
    color: theme.colors.text.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
  }),
  center: css({
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    pointerEvents: 'none',
    background: theme.colors.background.primary,
    color: theme.colors.text.secondary,
  }),
  veil: css({
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    pointerEvents: 'none',
    background: 'rgba(0, 0, 0, 0.35)',
  }),
  noData: css({
    maxWidth: 420,
    padding: theme.spacing(1.5, 2),
    textAlign: 'center',
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.primary,
    color: theme.colors.text.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
    pointerEvents: 'auto',
  }),
  noDataTitle: css({
    color: theme.colors.text.primary,
    fontSize: theme.typography.h5.fontSize,
    marginBottom: theme.spacing(0.5),
  }),
  reload: css({ marginTop: theme.spacing(1) }),
  error: css({
    position: 'absolute',
    left: theme.spacing(1),
    right: theme.spacing(1),
    top: theme.spacing(1),
    padding: theme.spacing(1, 1.5),
    background: theme.colors.background.primary,
    border: `1px solid ${theme.colors.warning.border}`,
    borderRadius: theme.shape.radius.default,
    color: theme.colors.warning.text,
    fontSize: theme.typography.bodySmall.fontSize,
    zIndex: 2,
  }),
  tip: css({
    position: 'absolute',
    pointerEvents: 'none',
    zIndex: 3,
    minWidth: 180,
    padding: theme.spacing(1, 1.5),
    background: theme.colors.background.secondary,
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    boxShadow: theme.shadows.z2,
    color: theme.colors.text.primary,
    fontSize: theme.typography.bodySmall.fontSize,
    lineHeight: 1.5,
  }),
  tipTitle: css({ fontWeight: theme.typography.fontWeightMedium, fontSize: theme.typography.body.fontSize }),
  dim: css({ color: theme.colors.text.secondary }),
  red: css({
    display: 'flex',
    gap: theme.spacing(1.5),
    fontVariantNumeric: 'tabular-nums',
    marginTop: theme.spacing(0.5),
  }),
  state: css({
    marginTop: theme.spacing(0.5),
    fontWeight: theme.typography.fontWeightMedium,
    color: theme.colors.success.text,
    '&[data-cond="warning"]': { color: theme.colors.warning.text },
    '&[data-cond="burning"]': { color: theme.colors.error.text },
    '&[data-cond="burnt"]': { color: theme.colors.error.text },
    '&[data-cond="dark"]': { color: theme.colors.text.disabled },
    '&[data-cond="unmonitored"]': { color: theme.colors.text.secondary },
  }),
});
