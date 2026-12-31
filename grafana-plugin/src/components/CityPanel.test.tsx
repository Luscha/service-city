import React from 'react';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { FieldType, LoadingState, getDefaultTimeRange, toDataFrame, type PanelData } from '@grafana/data';
import { serviceId, type Dataset, type Service } from '@city/model/types';
import { cacheKey, loadCache, saveCache } from '../data/cache';
import { loadRegistry, registryKey } from '../data/registry';
import type { RoleRows } from '../data/mapping';
import { DEFAULT_OPTIONS } from '../types';
import { CityPanel } from './CityPanel';

const mockVars: Record<string, string> = {};
const mockVarNames: string[] = [];
const mockDatasources = [
  { uid: 't-prod', type: 'tempo', name: 'Tempo - Prod' },
  { uid: 't-test', type: 'tempo', name: 'Tempo - Test SCW' },
];

const show = (ds: Dataset) => {
  mockApp.services = new Map(ds.services.map((s) => [serviceId(s), s]));
  return Promise.resolve([] as string[]);
};

const mockApp = {
  init: jest.fn(() => Promise.resolve()),
  start: jest.fn(),
  stop: jest.fn(),
  dispose: jest.fn(),
  setDataset: jest.fn((ds: Dataset, ..._a: unknown[]) => show(ds)),
  update: jest.fn((ds: Dataset, ..._a: unknown[]) => show(ds)),
  setLayoutSeed: jest.fn((..._a: unknown[]) => Promise.resolve([] as string[])),
  incidents: { thresholds: {}, incidents: new Map() },
  setShadowQuality: jest.fn(),
  setTimeOfDay: jest.fn(),
  resize: jest.fn(),
  fire: { settings: {} },
  labels: { settings: {}, setFont: jest.fn() },
  auto: { settings: {}, setEnabled: jest.fn() },
  renderer: { setPixelRatio: jest.fn(), domElement: document.createElement('canvas') },
  walkers: null,
  cars: { setCount: jest.fn() },
  services: new Map<string, Service>(),
  pickAt: jest.fn((..._a: unknown[]): string | null => null),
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
    Button: ({ children, onClick }: { children: React.ReactNode; onClick: () => void }) => (
      <button onClick={onClick}>{children}</button>
    ),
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
  getTemplateSrv: () => ({ getVariables: () => mockVarNames.map((name) => ({ name })) }),
  getDataSourceSrv: () => ({
    getInstanceSettings: (v: string) => mockDatasources.find((d) => d.uid === v || d.name === v),
  }),
}));

const KEY = cacheKey('dash', 1);

const rateFrame = (service: string, value: number, ns = 'core') =>
  toDataFrame({
    refId: 'rate',
    fields: [
      { name: 'Time', type: FieldType.time, values: [1] },
      { name: 'Value', type: FieldType.number, values: [value], labels: { service, k8s_namespace_name: ns } },
    ],
  });

/** Grafana's answer to an instant query with an empty result: the fields, no rows. */
const emptyFrame = (refId = 'rate') =>
  toDataFrame({
    refId,
    fields: [
      { name: 'Time', type: FieldType.time, values: [] },
      { name: 'Value', type: FieldType.number, values: [] },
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
  return { update: (d: PanelData) => act(async () => r.rerender(ui(d))), unmount: () => r.unmount() };
}

const lastServices = () => {
  const calls = [...mockApp.setDataset.mock.calls, ...mockApp.update.mock.calls];
  const last = mockApp.update.mock.calls.at(-1) ?? mockApp.setDataset.mock.calls.at(-1);
  return calls.length ? (last![0] as Dataset).services : [];
};

beforeEach(() => {
  window.localStorage.clear();
  [mockApp.setDataset, mockApp.update, mockApp.start, mockApp.stop, mockWalkers.configure].forEach((m) =>
    m.mockClear()
  );
  mockApp.services = new Map();
  mockApp.pickAt.mockReset();
  mockApp.pickAt.mockReturnValue(null);
  Object.keys(mockVars).forEach((k) => delete mockVars[k]);
  mockVarNames.length = 0;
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
    expect(screen.getByTestId('city-nodata')).toHaveTextContent(/No data.*upstream timeout/);
    expect(screen.queryByTestId('city-loading')).toBeNull();
  });

  it('names the query roles when the result has no data', async () => {
    await panel(dataOf(LoadingState.Done, []));
    expect(screen.getByTestId('city-nodata')).toHaveTextContent(/No data.*"rate".*"edges".*"inventory"/);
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

describe('CityPanel without data', () => {
  const asked: Partial<PanelData> = {
    request: { targets: [{ refId: 'rate' }] } as PanelData['request'],
  };

  it('says "No data" on the first load when the README query answers with an empty frame', async () => {
    await panel(dataOf(LoadingState.Done, [emptyFrame()], asked));
    expect(screen.getByTestId('city-nodata')).toHaveTextContent(/No data.*no series in this time range/);
    expect(mockApp.setDataset).not.toHaveBeenCalled();
    expect(screen.queryByTestId('city-loading')).toBeNull();
  });

  it('turns every building dark with a message when a later answer is empty, and keeps the cache', async () => {
    const { update } = await panel(
      dataOf(LoadingState.Done, [rateFrame('api', 2), rateFrame('db', 1)], { ...asked, errors: undefined })
    );
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));
    for (const series of [[emptyFrame()], []]) {
      mockApp.update.mockClear();
      await update(dataOf(LoadingState.Done, series, asked));
      await waitFor(() => expect(mockApp.update).toHaveBeenCalledTimes(1));
      expect(lastServices().map((s) => [s.name, s.silent, s.requestRate, s.errorRate])).toEqual([
        ['api', true, 0, 0],
        ['db', true, 0, 0],
      ]);
      expect(screen.getByTestId('city-nodata')).toHaveTextContent(/No data.*every building is dark/);
      expect(screen.queryByTestId('city-status')).toBeNull();
    }
    expect(loadCache(KEY)!.rate.map((r) => r.labels.service)).toEqual(['api', 'db']);

    await update(dataOf(LoadingState.Done, [rateFrame('api', 3)], asked));
    await waitFor(() => expect(screen.queryByTestId('city-nodata')).toBeNull());
    expect(lastServices().find((s) => s.name === 'api')!.silent).toBe(false);
  });

  it('a lone value without labels is no data', async () => {
    const lone = toDataFrame({
      refId: 'rate',
      fields: [
        { name: 'Time', type: FieldType.time, values: [1] },
        { name: 'Value', type: FieldType.number, values: [0] },
      ],
    });
    await panel(dataOf(LoadingState.Done, [lone], asked));
    expect(screen.getByTestId('city-nodata')).toHaveTextContent('No data');
  });

  it('a failed query does not leave the last values up as live', async () => {
    const { update } = await panel(dataOf(LoadingState.Done, [rateFrame('api', 2)], asked));
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));
    await update(dataOf(LoadingState.Error, [], { ...asked, errors: [{ message: 'bad gateway' }] }));
    await waitFor(() => expect(mockApp.update).toHaveBeenCalledTimes(1));
    expect(lastServices().every((s) => s.silent)).toBe(true);
    expect(screen.getByTestId('city-nodata')).toHaveTextContent(/bad gateway.*dark/);
  });
});

describe('CityPanel tooltip', () => {
  it('follows new data while it is open', async () => {
    const { update } = await panel(dataOf(LoadingState.Done, [rateFrame('api', 2)]));
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));
    mockApp.pickAt.mockReturnValue('core/api');
    fireEvent.pointerMove(document.querySelector('[data-service-city]')!, { clientX: 5, clientY: 5 });
    expect(screen.getByTestId('city-tooltip')).toHaveTextContent('2.0 req/s');

    await update(dataOf(LoadingState.Done, [rateFrame('api', 7)]));
    await waitFor(() => expect(screen.getByTestId('city-tooltip')).toHaveTextContent('7.0 req/s'));
  });

  it('closes when its building leaves the city', async () => {
    mockVarNames.push('namespace');
    mockVars.namespace = 'a';
    const req = { request: { targets: [{ refId: 'rate', expr: 'x{namespace="$namespace"}' }] } as never };
    const { update } = await panel(dataOf(LoadingState.Done, [rateFrame('api', 2)], req));
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));
    mockApp.pickAt.mockReturnValue('core/api');
    fireEvent.pointerMove(document.querySelector('[data-service-city]')!, { clientX: 5, clientY: 5 });
    expect(screen.getByTestId('city-tooltip')).toBeInTheDocument();
    mockVars.namespace = 'b';
    await update(dataOf(LoadingState.Done, [rateFrame('web', 1, 'other')], req));
    await waitFor(() => expect(screen.queryByTestId('city-tooltip')).toBeNull());
  });
});

describe('CityPanel variable scope', () => {
  it('drops the buildings of the previous variable value, also after a reload', async () => {
    mockVarNames.push('namespace');
    mockVars.namespace = 'shop';
    const req = { request: { targets: [{ refId: 'rate', expr: 'sum(x{namespace="$namespace"})' }] } as never };
    const first = await panel(dataOf(LoadingState.Done, [rateFrame('cart', 2, 'shop')], req));
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));

    mockVars.namespace = 'billing';
    await first.update(dataOf(LoadingState.Done, [rateFrame('invoice', 1, 'billing')], req));
    await waitFor(() => expect(mockApp.update).toHaveBeenCalledTimes(1));
    expect(lastServices().map((s) => s.name)).toEqual(['invoice']);
    first.unmount();

    mockApp.setDataset.mockClear();
    const reloaded = await panel(dataOf(LoadingState.Done, [rateFrame('invoice', 1, 'billing')], req));
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));
    expect(lastServices().map((s) => s.name)).toEqual(['invoice']);

    // Back on the first value, its silent service returns as a dark building on its old plot.
    mockVars.namespace = 'shop';
    await reloaded.update(dataOf(LoadingState.Done, [emptyFrame()], req));
    await waitFor(() => expect(mockApp.update).toHaveBeenCalled());
    expect(lastServices().map((s) => [s.name, s.silent, s.createdAt])).toEqual([['cart', true, 1]]);
    expect(loadRegistry(registryKey('dash', 1)).services.map((e) => e.n)).toEqual(['cart', 'invoice']);
  });
});

describe('CityPanel WebGL', () => {
  const CityAppMock = jest.requireMock('@city/app/cityApp').CityApp as jest.Mock;

  it('says WebGL is unavailable when the renderer cannot be created', async () => {
    CityAppMock.mockImplementationOnce(() => {
      throw new Error('Error creating WebGL context.');
    });
    await panel(dataOf(LoadingState.Done));
    expect(screen.getByTestId('city-fatal')).toHaveTextContent(/needs WebGL 2.*Error creating WebGL context/);
    expect(screen.queryByTestId('city-loading')).toBeNull();
    expect(screen.queryByText('Reload panel')).toBeNull();
  });

  it('shows a message when the context is lost and rebuilds the city when it comes back', async () => {
    CityAppMock.mockClear();
    mockApp.dispose.mockClear();
    await panel(dataOf(LoadingState.Done));
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(1));
    const canvas = mockApp.renderer.domElement;
    const lost = new Event('webglcontextlost', { cancelable: true });
    await act(async () => {
      canvas.dispatchEvent(lost);
    });
    expect(lost.defaultPrevented).toBe(true);
    expect(mockApp.stop).toHaveBeenCalled();
    expect(screen.getByTestId('city-fatal')).toHaveTextContent(/took back the 3D graphics/);

    await act(async () => {
      canvas.dispatchEvent(new Event('webglcontextrestored'));
    });
    expect(mockApp.dispose).toHaveBeenCalledTimes(1);
    expect(CityAppMock).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(mockApp.setDataset).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('city-fatal')).toBeNull();
  });

  it('offers to reload the panel while the context stays lost', async () => {
    CityAppMock.mockClear();
    mockApp.dispose.mockClear();
    await panel(dataOf(LoadingState.Done, [rateFrame('api', 2)]), { powerMode: 'low' });
    await act(async () => {
      mockApp.renderer.domElement.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    });
    await act(async () => fireEvent.click(screen.getByText('Reload panel')));
    expect(mockApp.dispose).toHaveBeenCalledTimes(1);
    expect(CityAppMock).toHaveBeenCalledTimes(2);
    expect(CityAppMock.mock.calls[1][1]).toMatchObject({ still: true, lowPower: true });
    expect(screen.queryByTestId('city-fatal')).toBeNull();
  });

  it('stops listening to the canvas once unmounted', async () => {
    const canvas = mockApp.renderer.domElement;
    const remove = jest.spyOn(canvas, 'removeEventListener');
    const p = await panel(dataOf(LoadingState.Done));
    p.unmount();
    expect(remove.mock.calls.map((c) => c[0]).sort()).toEqual(['webglcontextlost', 'webglcontextrestored']);
    remove.mockRestore();
  });
});
