import { PanelPlugin } from '@grafana/data';
import { CityPanel } from './components/CityPanel';
import { DatasourceEditor } from './components/DatasourceEditor';
import { PowerEditor } from './components/PowerEditor';
import { RegistryEditor } from './components/RegistryEditor';
import { migrateOptions } from './data/migrate';
import { CityOptions, DEFAULT_OPTIONS as D } from './types';

const DATA = ['Data mapping'];
const HEALTH = ['Health thresholds'];
const STABLE = ['Layout stability'];
const LINKS = ['Links'];
const VIEW = ['View'];
const PERF = ['Performance'];
const TRACES = ['Traces as walkers'];

const roleInput = (path: keyof CityOptions, role: string) => ({
  path,
  name: `Queries for "${role}"`,
  description: `refIds of the queries that return ${role}, comma-separated. Empty: queries whose refId is "${role}" or starts with it ("${role}2", "${role}_x"), else the next unused of A..F.`,
  defaultValue: '',
  category: DATA,
  settings: { placeholder: role },
});

export const plugin = new PanelPlugin<CityOptions>(CityPanel).setNoPadding().setPanelOptions((b) => {
  b.addRadio({
    path: 'rulesPreset',
    name: 'District rules',
    description:
      'How services are grouped into districts. Generic: namespace label, else the name prefix before the first "-". Custom: your own rules, kept in the dashboard JSON.',
    defaultValue: D.rulesPreset,
    category: DATA,
    settings: {
      options: [
        { value: 'generic', label: 'Generic' },
        { value: 'custom', label: 'Custom' },
      ],
    },
  })
    .addTextInput({
      path: 'rules',
      name: 'Custom rules (JSON)',
      description:
        'Ordered list of {match, district, style, kind, onlyKind, latencyBaselineMs}. First match wins. district may use $1 and ${namespace}; style: downtown|commercial|residential|industrial|auto; kind: api|gateway|database|worker|collector|frontend|auto.',
      defaultValue: D.rules,
      category: DATA,
      settings: { useTextarea: true, rows: 12 },
      showIf: (o) => o.rulesPreset === 'custom',
    })
    .addRadio({
      path: 'tierScale',
      name: 'Building height scale',
      description: 'Auto spreads the request-rate range of the data itself (log scale) over five tiers.',
      defaultValue: D.tierScale,
      category: DATA,
      settings: {
        options: [
          { value: 'auto', label: 'Auto (data range)' },
          { value: 'absolute', label: 'Decades' },
          { value: 'custom', label: 'Custom range' },
        ],
      },
    })
    .addNumberInput({
      path: 'tierMin',
      name: 'Lowest tier at (req/s)',
      defaultValue: D.tierMin,
      category: DATA,
      showIf: (o) => o.tierScale === 'custom',
    })
    .addNumberInput({
      path: 'tierMax',
      name: 'Highest tier at (req/s)',
      defaultValue: D.tierMax,
      category: DATA,
      showIf: (o) => o.tierScale === 'custom',
    })
    .addRadio({
      path: 'latencyUnit',
      name: 'p95 query unit',
      defaultValue: D.latencyUnit,
      category: DATA,
      settings: {
        options: [
          { value: 's', label: 'seconds' },
          { value: 'ms', label: 'milliseconds' },
        ],
      },
    })
    .addTextInput(roleInput('roleRate', 'rate'))
    .addTextInput(roleInput('roleErrors', 'errors'))
    .addTextInput(roleInput('roleP95', 'p95'))
    .addTextInput(roleInput('roleEdges', 'edges'))
    .addTextInput(roleInput('roleEdgeErrors', 'edgeErrors'))
    .addTextInput(roleInput('roleTraces', 'traces'))
    .addTextInput({
      ...roleInput('roleInventory', 'inventory'),
      description:
        'refIds of the queries that list known services (a "service" label per row, optionally "namespace"), comma-separated. Each gets a building even without traffic. Empty: queries whose refId starts with "inventory".',
    })
    .addTextInput({
      path: 'inventoryTraced',
      name: 'Inventory queries from traces',
      description:
        'Inventory refIds whose services are known to have traces (e.g. span metrics over 1 day): they show as idle, not as "no traces". Empty: inventory refIds containing "trace" or "span".',
      defaultValue: '',
      category: DATA,
      settings: { placeholder: 'inventoryTraces' },
    })

    .addSliderInput({
      path: 'warnError',
      name: 'Smoke at error rate',
      defaultValue: D.warnError,
      category: HEALTH,
      settings: { min: 0.005, max: 0.2, step: 0.005 },
    })
    .addSliderInput({
      path: 'burnError',
      name: 'Fire at error rate',
      defaultValue: D.burnError,
      category: HEALTH,
      settings: { min: 0.01, max: 0.5, step: 0.005 },
    })
    .addSliderInput({
      path: 'warnLatency',
      name: 'Smoke at p95 × baseline',
      defaultValue: D.warnLatency,
      category: HEALTH,
      settings: { min: 1, max: 10, step: 0.1 },
    })
    .addSliderInput({
      path: 'burnLatency',
      name: 'Fire at p95 × baseline',
      defaultValue: D.burnLatency,
      category: HEALTH,
      settings: { min: 1.5, max: 20, step: 0.1 },
    })
    .addNumberInput({
      path: 'burnoutSeconds',
      name: 'Burnt out after (s of failing)',
      defaultValue: D.burnoutSeconds,
      category: HEALTH,
      settings: { min: 5 },
    })
    .addNumberInput({
      path: 'calmSeconds',
      name: 'Calm-down delay (s)',
      defaultValue: D.calmSeconds,
      category: HEALTH,
      settings: { min: 0 },
    })

    .addTextInput({
      path: 'layoutSeed',
      name: 'Layout seed',
      description:
        'Any number or word. It picks the street grid, block sizes and where each district starts: the same seed and services always give the same city. Change it to reshuffle the city.',
      defaultValue: D.layoutSeed,
      category: STABLE,
      settings: { placeholder: D.layoutSeed },
    })
    .addCustomEditor({
      id: 'registry',
      path: 'registry',
      name: 'Frozen city',
      description:
        'Buildings keep their plots in first-seen order, stored per browser. Freeze that order here so every viewer sees the same city.',
      defaultValue: D.registry,
      category: STABLE,
      editor: RegistryEditor,
    })

    .addCustomEditor({
      id: 'tracesDatasource',
      path: 'tracesDatasource',
      name: 'Tempo data source',
      description:
        'Optional override for "View traces" and trace walkers. Empty (default): the data source of the first Tempo query. Accepts a uid, a name or text with variables, e.g. Tempo - ${env}.',
      defaultValue: D.tracesDatasource,
      category: LINKS,
      editor: DatasourceEditor,
      settings: { type: 'tempo' },
    })
    .addCustomEditor({
      id: 'metricsDatasource',
      path: 'metricsDatasource',
      name: 'Prometheus data source',
      description:
        'Optional override for the "Request rate" and "Errors" links. Empty (default): the data source of the first Prometheus query. Accepts a uid, a name or text with variables, e.g. Prometheus - ${env}.',
      defaultValue: D.metricsDatasource,
      category: LINKS,
      editor: DatasourceEditor,
      settings: { type: 'prometheus' },
    })
    .addTextInput({
      path: 'linkRateQuery',
      name: 'Request rate link query',
      description: '${service} is the service name, ${namespace} its namespace label (empty without one).',
      defaultValue: D.linkRateQuery,
      category: LINKS,
      settings: { useTextarea: true, rows: 3 },
    })
    .addTextInput({
      path: 'linkErrorQuery',
      name: 'Errors link query',
      description:
        "The default shows both parts of a building's error rate: its own spans' error ratio and the failed share of calls into it. ${service} and ${namespace} as above.",
      defaultValue: D.linkErrorQuery,
      category: LINKS,
      settings: { useTextarea: true, rows: 3 },
    })
    .addTextInput({
      path: 'serviceVariable',
      name: 'Dashboard variable',
      description: '"Follow in dashboard" sets this variable to the service, so other panels can follow.',
      defaultValue: D.serviceVariable,
      category: LINKS,
    })

    .addRadio({
      path: 'labels',
      name: 'Labels',
      defaultValue: D.labels,
      category: VIEW,
      settings: {
        options: [
          { value: 'off', label: 'Off' },
          { value: 'names', label: 'Names' },
          { value: 'red', label: 'Names + RED' },
          { value: 'incidents', label: 'Incidents only' },
        ],
      },
    })
    .addBooleanSwitch({
      path: 'autoCamera',
      name: 'Auto camera',
      description: 'Cinematic tour that visits incidents. Any input pauses it.',
      defaultValue: D.autoCamera,
      category: VIEW,
    })
    .addNumberInput({
      path: 'autoResume',
      name: 'Resume tour after idle (s)',
      defaultValue: D.autoResume,
      category: VIEW,
      settings: { min: 3 },
      showIf: (o) => o.autoCamera,
    })
    .addRadio({
      path: 'timeMode',
      name: 'Time of day',
      defaultValue: D.timeMode,
      category: VIEW,
      settings: {
        options: [
          { value: 'fixed', label: 'Fixed' },
          { value: 'clock', label: 'Follow the clock' },
        ],
      },
    })
    .addSliderInput({
      path: 'hour',
      name: 'Hour',
      defaultValue: D.hour,
      category: VIEW,
      settings: { min: 5, max: 21, step: 0.25 },
      showIf: (o) => o.timeMode === 'fixed',
    })

    .addCustomEditor({
      id: 'powerMode',
      path: 'powerMode',
      name: 'Power mode',
      description:
        'Low power is a still city for weak GPUs such as a Raspberry Pi: the 3D scene is drawn only when something in it changes (new data, damage, camera, size) and walkers, cars, smoke and fire move as sprites on top of it at 24 fps. The auto camera cuts between views instead of flying. Pixel ratio 1, no antialiasing or fire lights, at most 30 walkers, 300 particles and 6 cars. It overrides the options below without changing them. Auto picks it on mobile and software GPUs (V3D, Broadcom, Mali, Adreno, llvmpipe, ...) or with 4 GB of memory or less.',
      defaultValue: D.powerMode,
      category: PERF,
      editor: PowerEditor,
    })
    .addSliderInput({
      path: 'redrawInterval',
      name: 'Redraw interval (s)',
      description:
        'Low power (still city) only: the least time between two redraws of the 3D picture caused by fires, damage or a building changing look. 0 redraws as soon as something changes. New data, a resize, the time of day and auto-camera cuts always redraw right away; dragging the camera redraws at most twice a second.',
      defaultValue: D.redrawInterval,
      category: PERF,
      settings: { min: 0, max: 30, step: 1 },
      showIf: (o) => o.powerMode !== 'full',
    })
    .addSliderInput({
      path: 'overlayFps',
      name: 'Overlay fps',
      description:
        'Low power (still city) only: frame rate of the walkers, cars, smoke and fire drawn over the still picture. Lower it if the browser spends too much CPU drawing them.',
      defaultValue: D.overlayFps,
      category: PERF,
      settings: { min: 10, max: 30, step: 1 },
      showIf: (o) => o.powerMode !== 'full',
    })
    .addSliderInput({
      path: 'maxWalkers',
      name: 'Max walkers',
      defaultValue: D.maxWalkers,
      category: PERF,
      settings: { min: 0, max: 400, step: 10 },
    })
    .addSliderInput({
      path: 'animHz',
      name: 'Walker animation rate (Hz)',
      defaultValue: D.animHz,
      category: PERF,
      settings: { min: 5, max: 60, step: 1 },
    })
    .addSliderInput({
      path: 'lodNear',
      name: 'Full detail within',
      defaultValue: D.lodNear,
      category: PERF,
      settings: { min: 2, max: 80, step: 1 },
    })
    .addSliderInput({
      path: 'lodFar',
      name: 'Frozen beyond',
      defaultValue: D.lodFar,
      category: PERF,
      settings: { min: 5, max: 200, step: 1 },
    })
    .addBooleanSwitch({ path: 'walkerShadows', name: 'Walker shadows', defaultValue: D.walkerShadows, category: PERF })
    .addSliderInput({
      path: 'particleBudget',
      name: 'Fire particle budget',
      defaultValue: D.particleBudget,
      category: PERF,
      settings: { min: 200, max: 6000, step: 100 },
    })
    .addRadio({
      path: 'shadowQuality',
      name: 'Shadow quality',
      defaultValue: D.shadowQuality,
      category: PERF,
      settings: { options: (['off', 'low', 'medium', 'high'] as const).map((v) => ({ value: v, label: v })) },
    })
    .addSliderInput({
      path: 'cars',
      name: 'Cars',
      defaultValue: D.cars,
      category: PERF,
      settings: { min: 0, max: 60, step: 1 },
    })
    .addSliderInput({
      path: 'pixelRatio',
      name: 'Max pixel ratio',
      defaultValue: D.pixelRatio,
      category: PERF,
      settings: { min: 0.5, max: 2, step: 0.25 },
    })

    .addBooleanSwitch({
      path: 'traceWalkers',
      name: 'Walkers follow real traces',
      description: 'Needs a Tempo TraceQL search query (role "traces"). Falls back to service-graph walkers.',
      defaultValue: D.traceWalkers,
      category: TRACES,
    })
    .addSliderInput({
      path: 'traceSample',
      name: 'Traces fetched per refresh',
      defaultValue: D.traceSample,
      category: TRACES,
      settings: { min: 1, max: 50, step: 1 },
      showIf: (o) => o.traceWalkers,
    });
});

plugin.setMigrationHandler(migrateOptions);
