// The temp-sense page: current readings pushed live from the hub, and a
// history chart for a chosen time range.

import { fetchHistory, fetchSensors, type HistoryJson, type ReadingJson, type SensorJson } from './api.js';
import { formatTime, gapThreshold, HistoryChart, toChartData } from './chart.js';
import { formatAge, formatBucket, formatTemperature, type Unit } from './units.js';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const RANGES = ['1h', '6h', '24h', '7d', '30d'];
const RANGE_MS: Record<string, number> = {
  '1h': 3_600_000, '6h': 21_600_000, '24h': 86_400_000, '7d': 604_800_000, '30d': 2_592_000_000,
};
const TABLE_ROWS = 500;

// What a failed read reported by the sensor means, in plain words.
const FAULTS: Record<string, string> = {
  no_ack: 'the infrared sensor is not answering (check its four wires)',
  short_read: 'the infrared sensor sent an incomplete answer',
  bad_checksum: 'readings from the infrared sensor are arriving corrupted (check the wiring)',
  sensor_flag: 'the infrared sensor reports an internal error',
};

function stored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = localStorage.getItem(key) as T | null;
    return value !== null && allowed.includes(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private browsing: the choice just does not survive a reload.
  }
}

const state = {
  sensors: new Map<string, SensorJson>(),
  /** performance.now() when each sensor's newest reading reached this page, less its age then. */
  readingAt: new Map<string, number>(),
  selected: null as string | null,
  unit: stored<Unit>('temp-sense.unit', ['C', 'F'], 'C'),
  range: stored('temp-sense.range', RANGES, '24h'),
  history: null as HistoryJson | null,
  connected: false,
};

const chart = new HistoryChart($('chart'), $('tooltip'));
let historyRequest: AbortController | null = null;
let historyTimer: number | undefined;

function selectedSensor(): SensorJson | null {
  return state.selected ? (state.sensors.get(state.selected) ?? null) : null;
}

function noteSensor(sensor: SensorJson): void {
  state.sensors.set(sensor.id, sensor);
  if (sensor.age_s !== null) state.readingAt.set(sensor.id, performance.now() - sensor.age_s * 1000);
  if (!state.selected || !state.sensors.has(state.selected)) {
    // The sensor chosen last time on this device, else whichever reported most recently.
    const newest = [...state.sensors.values()].sort(
      (a, b) => (b.latest?.time_ms ?? 0) - (a.latest?.time_ms ?? 0),
    )[0]!;
    select(stored('temp-sense.sensor', [...state.sensors.keys()], newest.id));
  }
  renderPicker();
}

function select(sensorId: string): void {
  if (state.selected === sensorId) return;
  state.selected = sensorId;
  state.history = null;
  renderCurrent();
  void loadHistory();
}

// ---------------------------------------------------------------- render

function renderPicker(): void {
  const picker = $<HTMLSelectElement>('sensor-picker');
  picker.hidden = state.sensors.size < 2;
  picker.replaceChildren(
    ...[...state.sensors.values()].map((sensor) => {
      const option = document.createElement('option');
      option.value = sensor.id;
      option.textContent = sensor.name;
      option.selected = sensor.id === state.selected;
      return option;
    }),
  );
}

function renderCurrent(): void {
  const sensor = selectedSensor();
  const latest = sensor?.latest ?? null;
  $('sensor-name').textContent = sensor?.name ?? 'temp-sense';
  document.title = latest
    ? `${formatTemperature(latest.object_c, state.unit)} · ${sensor!.name}`
    : (sensor?.name ?? 'temp-sense');
  $('object-value').textContent = formatTemperature(latest?.object_c, state.unit);
  $('ambient-value').textContent = formatTemperature(latest?.ambient_c, state.unit);
  renderStatus();
  renderAge();
}

function renderStatus(): void {
  const sensor = selectedSensor();
  const status = $('status');
  let stateName = 'waiting';
  let text = 'Waiting for a sensor…';
  if (!state.connected) {
    text = 'No connection to the hub. Retrying…';
    stateName = 'offline';
  } else if (sensor?.fault) {
    stateName = 'fault';
    text = `Sensor fault: ${FAULTS[sensor.fault.error] ?? sensor.fault.error}`;
  } else if (sensor?.online) {
    stateName = 'online';
    text = 'Online';
  } else if (sensor) {
    stateName = 'offline';
    text = sensor.latest ? `Offline since ${formatTime(sensor.latest.time_ms, Date.now() - sensor.latest.time_ms)}` : 'Offline';
  }
  status.dataset.state = stateName;
  $('status-text').textContent = text;
}

function renderAge(): void {
  const sensor = selectedSensor();
  const at = sensor ? state.readingAt.get(sensor.id) : undefined;
  $('age-value').textContent = at === undefined ? '–' : formatAge((performance.now() - at) / 1000);

  // Which links delivered something within half a minute of the newest reading.
  const parts: string[] = [];
  if (sensor?.latest) {
    const recent = (source: string): boolean => {
      const heard = sensor.heard[source];
      return heard !== undefined && sensor.latest!.time_ms - Date.parse(heard) < 30_000;
    };
    if (recent('ble')) parts.push(sensor.rssi === null ? 'Bluetooth' : `Bluetooth ${sensor.rssi} dBm`);
    if (recent('serial')) parts.push('USB');
    if (recent('sim')) parts.push('Simulated');
  }
  $('link-note').textContent = parts.length > 0 ? `Via ${parts.join(' and ')}` : ' ';
}

function renderRangeButtons(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>('#ranges button')) {
    button.setAttribute('aria-pressed', String(button.dataset.range === state.range));
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-unit]')) {
    button.setAttribute('aria-pressed', String(button.dataset.unit === state.unit));
  }
}

function renderHistory(): void {
  const history = state.history;
  const sensor = selectedSensor();
  if (!history || !sensor) return;
  const span = history.to_ms - history.from_ms;
  const empty = history.time_ms.length === 0;
  $('chart-empty').hidden = !empty;

  chart.set(toChartData(history, state.unit, gapThreshold(history, sensor.period_ms)), state.unit);

  const averaged = history.count.some((n) => n > 1);
  $('chart-sub').textContent = empty
    ? `°${state.unit}`
    : averaged
      ? `°${state.unit} · ${formatBucket(history.bucket_ms)} averages; the shaded band runs from each period's lowest to highest reading`
      : `°${state.unit} · every reading`;

  // Summary of the object temperature over the range. The mean weights each
  // bucket by how many readings it holds.
  const stats = $('stats');
  stats.replaceChildren();
  if (!empty) {
    const total = history.count.reduce((sum, n) => sum + n, 0);
    const weighted = (values: number[]): number =>
      values.reduce((sum, value, i) => sum + value * history.count[i]!, 0) / total;
    const entries: [string, number][] = [
      ['Object low', Math.min(...history.object_c.min)],
      ['Object average', weighted(history.object_c.mean)],
      ['Object high', Math.max(...history.object_c.max)],
      ['Ambient average', weighted(history.ambient_c.mean)],
    ];
    for (const [label, value] of entries) {
      const group = document.createElement('div');
      const term = document.createElement('dt');
      term.textContent = label;
      const definition = document.createElement('dd');
      definition.textContent = formatTemperature(value, state.unit);
      group.append(term, definition);
      stats.append(group);
    }
  }

  // The same numbers as a table, newest first.
  const body = $('table-body');
  body.replaceChildren();
  const first = Math.max(0, history.time_ms.length - TABLE_ROWS);
  for (let i = history.time_ms.length - 1; i >= first; i--) {
    const row = document.createElement('tr');
    const cells = [
      formatTime(history.time_ms[i]!, Math.max(span, 86_400_001)),
      formatTemperature(history.object_c.mean[i], state.unit),
      formatTemperature(history.object_c.min[i], state.unit),
      formatTemperature(history.object_c.max[i], state.unit),
      formatTemperature(history.ambient_c.mean[i], state.unit),
      String(history.count[i]),
    ];
    cells.forEach((text, column) => {
      const cell = document.createElement('td');
      cell.textContent = text;
      if (column > 0) cell.className = 'num';
      row.append(cell);
    });
    body.append(row);
  }
  const shown = history.time_ms.length - first;
  $('table-note').textContent = empty
    ? 'No readings in this time range.'
    : `${shown === history.time_ms.length ? 'All' : `The newest ${shown} of`} ${history.time_ms.length} ${formatBucket(history.bucket_ms)} periods in the chart, newest first.`;

  const query = new URLSearchParams({ sensor: sensor.id, range: state.range });
  $<HTMLAnchorElement>('csv-link').href = `/api/export.csv?${query}`;
  $<HTMLAnchorElement>('history-link').href = `/api/history?${query}`;
}

// ------------------------------------------------------------------ data

async function loadHistory(): Promise<void> {
  const sensorId = state.selected;
  if (!sensorId) return;
  historyRequest?.abort();
  const request = new AbortController();
  historyRequest = request;
  window.clearTimeout(historyTimer);
  // While new data loads the old chart stays up, dimmed: no blank frame.
  $('chart').dataset.loading = String(state.history === null || state.history.sensor_id !== sensorId);
  try {
    // About one bucket per 1.5 px of chart. The floor covers a chart that has
    // not been laid out yet (a background tab reports a width of 0).
    const points = Math.max(320, Math.min(900, Math.round($('chart').clientWidth / 1.5)));
    const history = await fetchHistory(sensorId, state.range, points, request.signal);
    if (request.signal.aborted) return;
    state.history = history;
    renderHistory();
    $('chart').dataset.loading = 'false';
  } catch (error) {
    if (request.signal.aborted) return;
    console.warn('history failed', error);
  }
  // Keep the chart moving: reload once per bucket, at least every 10 s and at
  // most once a minute.
  const every = Math.min(60_000, Math.max(10_000, state.history?.bucket_ms ?? 10_000));
  historyTimer = window.setTimeout(() => void loadHistory(), every);
}

function onReading(reading: ReadingJson): void {
  const sensor = state.sensors.get(reading.sensor_id);
  if (!sensor) return;
  sensor.latest = reading;
  sensor.online = true;
  state.readingAt.set(sensor.id, performance.now());
  if (sensor.id === state.selected) renderCurrent();
}

function connect(): void {
  const stream = new EventSource('/api/stream');
  stream.addEventListener('open', () => {
    state.connected = true;
    renderStatus();
  });
  stream.addEventListener('sensor', (event) => {
    noteSensor(JSON.parse((event as MessageEvent<string>).data) as SensorJson);
    renderCurrent();
  });
  stream.addEventListener('reading', (event) => {
    onReading(JSON.parse((event as MessageEvent<string>).data) as ReadingJson);
  });
  // EventSource reconnects by itself; this only updates what the page says.
  stream.addEventListener('error', () => {
    state.connected = false;
    renderStatus();
  });
}

// ---------------------------------------------------------------- wiring

$('ranges').addEventListener('click', (event) => {
  const range = (event.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.range;
  if (!range || range === state.range || !(range in RANGE_MS)) return;
  state.range = range;
  remember('temp-sense.range', range);
  renderRangeButtons();
  void loadHistory();
});

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-unit]')) {
  button.addEventListener('click', () => {
    state.unit = button.dataset.unit === 'F' ? 'F' : 'C';
    remember('temp-sense.unit', state.unit);
    renderRangeButtons();
    renderCurrent();
    renderHistory();
  });
}

$<HTMLSelectElement>('sensor-picker').addEventListener('change', (event) => {
  const id = (event.target as HTMLSelectElement).value;
  remember('temp-sense.sensor', id);
  select(id);
});

renderRangeButtons();
renderCurrent();
window.setInterval(renderAge, 1000);
// Load the sensor list directly as well, so the page fills in even if the
// event stream is slow to open.
fetchSensors()
  .then((sensors) => {
    state.connected = true;
    sensors.forEach(noteSensor);
    renderCurrent();
  })
  .catch((error: unknown) => console.warn('sensor list failed', error));
connect();
