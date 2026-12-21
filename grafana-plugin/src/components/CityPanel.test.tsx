import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';
import { FieldType, LoadingState, getDefaultTimeRange, toDataFrame, type PanelData } from '@grafana/data';
import { cacheKey, loadCache, saveCache } from '../data/cache';
import type { RoleRows } from '../data/mapping';
import { DEFAULT_OPTIONS } from '../types';
import { CityPanel } from './CityPanel';

const mockVars: Record<string, string> = {};
const mockDatasources = [
  { uid: 't-prod', type: 'tempo', name: 'Tempo - Prod' },
  { uid: 't-test', type: 'tempo', name: 'Tempo - Test SCW' },
];

const mockApp = {
  init: jest.fn(() => Promise.resolve()),
  start: jest.fn(),
  dispose: jest.fn(),
  setDataset: jest.fn((..._a: unknown[]) => Promise.resolve([] as string[])),
  update: jest.fn((..._a: unknown[]) => Promise.resolve([] as string[])),
  setLayoutSeed: jest.fn((..._a: unknown[]) => Promise.resolve([] as string[])),
  incidents: { thresholds: {}, incidents: new Map() },
  setShadowQuality: jest.fn(),
  setTimeOfDay: jest.fn(),
  resize: jest.fn(),
  fire: { settings: {} },
  labels: { settings: {}, setFont: jest.fn() },
  auto: { settings: {}, setEnabled: jest.fn() },
  renderer: { setPixelRatio: jest.fn() },
  walkers: null,
  cars: { setCount: jest.fn() },
  services: new Map(),
  pickAt: jest.fn(),
  still: false,
  redrawInterval: 2,
  maxFps: 0,
};

jest.mock('@city/app/cityApp', () => ({ CityApp: jest.fn(() => mockApp) }));
const mockWalkers = { dispose: jest.fn(), configure: jest.fn(), refresh: jest.fn() };
jest.mock('../data/traceWalkers', () => ({ TraceWalkers: jest.fn(() => mockWalkers) }));
// Importing the real @grafana/ui leaves a handle open that keeps jest from exiting.
jest.mock('@grafana/ui', () => {
  const { createTheme } = jest.requireActual('@grafana/data');
  const theme = createTheme();
  return {
    LoadingPlaceholder: ({ text }: { text: string }) => <div>{text}</div>,
    Spinner: () => <span role="progressbar" />,
    ContextMenu: () => null,
    MenuGroup: () => null,
    MenuItem: () => null,
    useTheme2: () => theme,
    useStyles2: (fn: (t: unknown) => unknown) => fn(theme),
  };
});
jest.mock('@grafana/runtime', () => ({
  config: { appSubUrl: '', bootData: { user: { orgId: 1 } } },
  locationService: { getLocation: () => ({ pathname: '/d/dash/test' }), partial: jest.fn() },
  getTemplateSrv: () => ({ getVariables: () => [] }),
  getDataSourceSrv: () => ({
    getInstanceSettings: (v: string) => mockDatasources.find((d) => d.uid === v || d.name === v),
  }),
}));

const KEY = cacheKey('dash', 1);

const rateFrame = (service: string, value: number) =>
  toDataFrame({
    refId: 'rate',
    fields: [
      { name: 'Time', type: FieldType.time, values: [1] },
      { name: 'Value', type: FieldType.number, values: [value], labels: { service, k8s_namespace_name: 'core' } },
    ],
  });

const dataOf = (state: LoadingState, series = [rateFrame('api', 2)], extra: Partial<PanelData> = {}): PanelData => ({
  state,
  series,
  timeRange: getDefaultTimeRange(),
  ...extra,
});

const cachedRows = (service: string): RoleRows => ({
  rate: [{ labels: { service, k8s_namespace_name: 'core' }, value: 5 }],
  errors: [],
  p95: [],
  edges: [],
  edgeErrors: [],
});

const names = (call: unknown[]) => (call[0] as { services: Array<{ name: string }> }).services.map((s) => s.name);

async function panel(data: PanelData, options: Partial<typeof DEFAULT_OPTIONS> = {}) {
  const props = {
    data,
    options: { ...DEFAULT_OPTIONS, ...options },
    width: 600,
    height: 400,
    id: 1,
    timeRange: getDefaultTimeRange(),
    replaceVariables: (v: string) => v.replace(/\$\{(\w+)\}/g, (m, n) => mockVars[n] ?? m),
  } as unknown as React.ComponentProps<typeof CityPanel>;
  const ui = (d: PanelData) => <CityPanel {...props} data={d} />;
  let r!: ReturnType<typeof render>;
  await act(async () => {
    r = render(ui(data));
  });
  return { update: (d: PanelData) => act(async () => r.rerender(ui(d))) };
}

beforeEach(() => {
  window.localStorage.clear();
  [mockApp.setDataset, mockApp.update, mockApp.start, mockWalkers.configure].forEach((m) => m.mockClear());
  Object.keys(mockVars).forEach((k) => delete mockVars[k]);
});

describe('CityPanel states', () => {
  it('shows a loading indicator while the first query runs and no city exists', async () => {
    await panel(dataOf(LoadingState.Loading, []));
    expect(screen.getByTestId('city-loading')).toHaveTextContent('Building the city…');
    await waitFor(() => expect(mockApp.start).toHaveBeenCalled());
    expect(mockApp.setDataset).not.toHaveBeenCalled();
    expect(screen.getByTestId('city-loading')).toBeInTheDocument();
  });

  it('shows the query error instead of a blank box', async () => {
    await panel(dataOf(LoadingState.Error, [], { errors: [{ message: 'upstream timeout' }] }));
    expect(screen.getByText('upstream timeout')).toBeInTheDocument();
    expect(screen.queryByTestId('city-loading')).toBeNull();
  });

  it('names the query roles when the result has no data', async () => {
    await panel(dataOf(LoadingState.Done, []));
    expect(screen.getByText(/No data/)).toHaveTextContent(/"rate".*"edges".*"inventory"/);
    expect(screen.queryByTestId('city-loading')).toBeNull();
  });

  it('builds the city from fresh data and then keeps it while refreshing', async () => {
    const { update } = await panel(dataOf(LoadingState.Done));
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('city-loading')).toBeNull());
    expect(screen.queryByTestId('city-status')).toBeNull();

    await update(dataOf(LoadingState.Loading));
    expect(screen.getByTestId('city-status')).not.toHaveTextContent('cached');
    expect(screen.queryByTestId('city-loading')).toBeNull();

    await update(dataOf(LoadingState.Done, [rateFrame('api', 9)]));
    await waitFor(() => expect(mockApp.update).toHaveBeenCalledTimes(1));
    expect(mockApp.setDataset).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('city-status')).toBeNull();
  });
});

describe('CityPanel cache', () => {
  it('draws the cached rows while loading, then updates in place with fresh data', async () => {
    saveCache(KEY, cachedRows('cached-svc'));
    const { update } = await panel(dataOf(LoadingState.Loading, []));
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));
    expect(names(mockApp.setDataset.mock.calls[0])).toContain('cached-svc');
    await waitFor(() => expect(screen.getByTestId('city-status')).toHaveTextContent('cached'));
    expect(screen.queryByTestId('city-loading')).toBeNull();

    await update(dataOf(LoadingState.Done, [rateFrame('fresh-svc', 3)]));
    await waitFor(() => expect(mockApp.update).toHaveBeenCalledTimes(1));
    expect(mockApp.setDataset).toHaveBeenCalledTimes(1);
    expect(names(mockApp.update.mock.calls[0])).toContain('fresh-svc');
    await waitFor(() => expect(screen.queryByTestId('city-status')).toBeNull());
    expect(loadCache(KEY)!.rate.map((r) => r.labels.service)).toEqual(['fresh-svc']);
  });

  it('never lets the cache override data that is already fresh', async () => {
    saveCache(KEY, cachedRows('cached-svc'));
    await panel(dataOf(LoadingState.Done, [rateFrame('fresh-svc', 3)]));
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));
    expect(names(mockApp.setDataset.mock.calls[0])).toEqual(expect.arrayContaining(['fresh-svc']));
    expect(names(mockApp.setDataset.mock.calls[0])).not.toContain('cached-svc');
    expect(screen.queryByTestId('city-status')).toBeNull();
  });

  it('does not use the cache once the query ended without data', async () => {
    saveCache(KEY, cachedRows('cached-svc'));
    await panel(dataOf(LoadingState.Done, []));
    await act(async () => {});
    expect(mockApp.setDataset).not.toHaveBeenCalled();
    expect(screen.getByText(/No data/)).toBeInTheDocument();
  });

  it('ignores an expired cache', async () => {
    saveCache(KEY, cachedRows('cached-svc'), Date.now() - 25 * 3600 * 1000);
    await panel(dataOf(LoadingState.Loading, []));
    await waitFor(() => expect(mockApp.start).toHaveBeenCalled());
    await act(async () => {});
    expect(mockApp.setDataset).not.toHaveBeenCalled();
    expect(screen.getByTestId('city-loading')).toBeInTheDocument();
  });
});

describe('CityPanel data source resolution', () => {
  const withQuery = (uid: string): Partial<PanelData> => ({
    request: { targets: [{ refId: 'traces', datasource: { type: 'tempo', uid } }] } as PanelData['request'],
  });
  const lastUid = () => mockWalkers.configure.mock.calls.at(-1)?.[0].datasourceUid;

  it('hands the trace walkers the uid behind a named option', async () => {
    mockVars.env = 'Test SCW';
    await panel(dataOf(LoadingState.Done), { traceWalkers: true, tracesDatasource: 'Tempo - ${env}' });
    await waitFor(() => expect(lastUid()).toBe('t-test'));
  });

  it('follows the query data source when the option is empty, and re-resolves on a variable change', async () => {
    mockVars.env = 'Test SCW';
    const data = dataOf(LoadingState.Done, [rateFrame('api', 2)], withQuery('Tempo - ${env}'));
    const { update } = await panel(data, { traceWalkers: true });
    await waitFor(() => expect(lastUid()).toBe('t-test'));

    mockVars.env = 'Prod';
    await update({ ...data });
    await waitFor(() => expect(lastUid()).toBe('t-prod'));
  });

  it('gives the walkers no data source when the option names an unknown one', async () => {
    await panel(dataOf(LoadingState.Done, [rateFrame('api', 2)], withQuery('t-test')), {
      traceWalkers: true,
      tracesDatasource: 'Tempo - Nowhere',
    });
    await waitFor(() => expect(mockWalkers.configure).toHaveBeenCalled());
    expect(lastUid()).toBe('');
  });
});

describe('CityPanel power mode', () => {
  const CityAppMock = jest.requireMock('@city/app/cityApp').CityApp as jest.Mock;
  const ctorOpts = () => CityAppMock.mock.calls.at(-1)?.[1];

  it('low power is a still city with capped performance options, and a mode change remounts the city', async () => {
    CityAppMock.mockClear();
    mockApp.dispose.mockClear();
    mockApp.cars.setCount.mockClear();
    const states: unknown[] = [];
    const props = {
      data: dataOf(LoadingState.Done),
      options: { ...DEFAULT_OPTIONS, powerMode: 'low' as const },
      width: 600,
      height: 400,
      id: 1,
      timeRange: getDefaultTimeRange(),
      replaceVariables: (v: string) => v,
      onInstanceStateChange: (s: unknown) => states.push(s),
    } as unknown as React.ComponentProps<typeof CityPanel>;
    let r!: ReturnType<typeof render>;
    await act(async () => {
      r = render(<CityPanel {...props} />);
    });
    expect(ctorOpts()).toMatchObject({
      lowPower: true,
      still: true,
      pixelRatioCap: 1,
      walkers: { maxWalkers: 30, shadows: false },
      fire: { budget: 300 },
    });
    expect(mockApp.cars.setCount).toHaveBeenLastCalledWith(6);
    expect(mockApp.setShadowQuality).toHaveBeenLastCalledWith('off');
    await waitFor(() => expect(states.at(-1)).toMatchObject({ power: { mode: 'low', reason: 'option' } }));

    await act(async () => r.rerender(<CityPanel {...props} options={{ ...props.options, powerMode: 'full' }} />));
    expect(mockApp.dispose).toHaveBeenCalledTimes(1);
    expect(CityAppMock).toHaveBeenCalledTimes(2);
    expect(ctorOpts()).toMatchObject({
      lowPower: false,
      still: false,
      pixelRatioCap: DEFAULT_OPTIONS.pixelRatio,
      walkers: { maxWalkers: DEFAULT_OPTIONS.maxWalkers },
    });
    expect(mockApp.cars.setCount).toHaveBeenLastCalledWith(DEFAULT_OPTIONS.cars);
  });

  it('passes the redraw interval and overlay fps to a still city', async () => {
    mockApp.still = true;
    const props = {
      data: dataOf(LoadingState.Done),
      options: { ...DEFAULT_OPTIONS, powerMode: 'low' as const, redrawInterval: 0, overlayFps: 12 },
      width: 600,
      height: 400,
      id: 1,
      timeRange: getDefaultTimeRange(),
      replaceVariables: (v: string) => v,
    } as unknown as React.ComponentProps<typeof CityPanel>;
    try {
      await act(async () => {
        render(<CityPanel {...props} />);
      });
      await waitFor(() => expect(mockApp.maxFps).toBe(12));
      expect(mockApp.redrawInterval).toBe(0);
    } finally {
      mockApp.still = false;
      mockApp.redrawInterval = 2;
      mockApp.maxFps = 0;
    }
  });

  it('passes the layout seed at mount and applies a new one without remounting', async () => {
    CityAppMock.mockClear();
    mockApp.dispose.mockClear();
    const props = {
      data: dataOf(LoadingState.Done),
      options: { ...DEFAULT_OPTIONS, layoutSeed: 'harbour' },
      width: 600,
      height: 400,
      id: 1,
      timeRange: getDefaultTimeRange(),
      replaceVariables: (v: string) => v,
    } as unknown as React.ComponentProps<typeof CityPanel>;
    let r!: ReturnType<typeof render>;
    await act(async () => {
      r = render(<CityPanel {...props} />);
    });
    expect(ctorOpts()).toMatchObject({ layoutSeed: 'harbour' });
    await act(async () => r.rerender(<CityPanel {...props} options={{ ...props.options, layoutSeed: '42' }} />));
    expect(mockApp.setLayoutSeed).toHaveBeenLastCalledWith('42');
    expect(CityAppMock).toHaveBeenCalledTimes(1);
    expect(mockApp.dispose).not.toHaveBeenCalled();
  });
});
