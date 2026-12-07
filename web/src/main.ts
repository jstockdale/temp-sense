// The temp-sense page. Three views of the same live data:
//
//   overview   every sensor as a card (the home view once there are two or more)
//   sensor     one sensor: its mode, current readings and history
//   focus      one sensor filling the screen, to read from across the room
//
// The address after the # picks the view: "#/" is home, "#/s/<id>" a sensor,
// "#/s/<id>/focus" its full-screen view.

import {
  fetchEvents, fetchHistory, fetchModes, fetchSensors, saveDeviceSettings, saveSettings, sendCommand, whenParams, type CommandTarget, type When,
  type DevicePatch, type EventJson, type HistoryJson, type ReadingJson, type SensorJson,
} from './api.js';
import { formatTime, gapThreshold, HistoryChart, toChartData, type Marker } from './chart.js';
import { ModePanel, type Action, type PanelHost } from './mode-panel.js';
import {
  alarmCadence, boilCadence, brewChime, choose, chosen, fanfare, keepRinging, NONE, pressCadence, setSound, soundState, soundWanted, SOUNDS,
  stopRinging, type SoundName,
} from './sound.js';
import { formatAge, formatBucket, formatClock, formatSpan, formatTemperature, parseSteep, type Unit } from './units.js';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const RANGES = ['1h', '3h', '6h', '12h', '24h', '3d', '7d', '30d'];
const HOUR_MS = 3_600_000;
const RANGE_MS: Record<string, number> = {
  '1h': HOUR_MS, '3h': 3 * HOUR_MS, '6h': 6 * HOUR_MS, '12h': 12 * HOUR_MS, '24h': 24 * HOUR_MS,
  '3d': 72 * HOUR_MS, '7d': 168 * HOUR_MS, '30d': 720 * HOUR_MS,
};
const TABLE_ROWS = 500;

// What a failed read reported by the sensor means, in plain words.
const FAULTS: Record<string, string> = {
  no_ack: 'the infrared sensor is not answering (check its four wires)',
  short_read: 'the infrared sensor sent an incomplete answer',
  bad_checksum: 'readings from the infrared sensor are arriving corrupted (check the wiring)',
  sensor_flag: 'the infrared sensor reports an internal error',
};

// Which mode events are drawn on the chart, and what they are called there.
const MARKER_LABELS: Record<string, string> = {
  heating: 'Lit', boil: 'Boil', burner_off: 'Off', pour: 'Pour', press_due: 'Press',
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

type Route = { view: 'home' } | { view: 'sensor' | 'focus'; id: string };

const state = {
  sensors: new Map<string, SensorJson>(),
  /** performance.now() when each sensor's newest reading reached this page, less its age then. */
  readingAt: new Map<string, number>(),
  /** The hub's clock minus this device's, so countdowns agree with the hub. */
  clockOffset: 0,
  unit: stored<Unit>('temp-sense.unit', ['C', 'F'], 'C'),
  range: stored('temp-sense.range', RANGES, '24h'),
  /**
   * Where the chart's right-hand edge is, in hub time, when the person has
   * scrolled back; null while the chart follows the present.
   */
  viewEnd: null as number | null,
  history: null as HistoryJson | null,
  events: [] as EventJson[],
  cycles: [] as EventJson[],
  connected: false,
  /** What each sensor's mode was last seen doing, to notice a step being taken. */
  lastState: new Map<string, string>(),
  /** The brews last seen for each sensor and what each had got to, to notice "press now" arriving. */
  lastBrews: new Map<string, Map<number, string>>(),
  /** When this page first saw each sensor's kettle boiling (the boil sound counts from here). */
  boilSeen: new Map<string, number>(),
};

const hubNow = (): number => Date.now() + state.clockOffset;

// ----------------------------------------------------------------- route

function parseRoute(): Route {
  const match = /^#\/s\/([^/]+)(\/focus)?$/.exec(location.hash);
  if (!match) return { view: 'home' };
  return { view: match[2] ? 'focus' : 'sensor', id: decodeURIComponent(match[1]!).toUpperCase() };
}

/** The view to show. With a single sensor, home is that sensor's page. */
function route(): Route {
  const asked = parseRoute();
  if (asked.view !== 'home' && state.sensors.has(asked.id)) return asked;
  if (state.sensors.size === 1) return { view: 'sensor', id: [...state.sensors.keys()][0]! };
  return { view: 'home' };
}

const sensorHref = (id: string, focus = false): string => `#/s/${encodeURIComponent(id)}${focus ? '/focus' : ''}`;

function shownSensor(): SensorJson | null {
  const current = route();
  return current.view === 'home' ? null : (state.sensors.get(current.id) ?? null);
}

// ---------------------------------------------------------------- shared

const panelHost: PanelHost = {
  soundState,
  act(sensorId: string, action: Action, target?: CommandTarget): void {
    if (action === 'sound') {
      // With every sound set to None the switch would change nothing that
      // can be heard: go to where the sounds are chosen instead.
      if (soundState() === 'none') openSettings(true);
      else void setSound(!soundWanted()).then(render);
      return;
    }
    sendCommand(sensorId, action, target)
      .then(noteSensor)
      .then(render)
      .catch((error: unknown) => window.alert(`That did not go through: ${(error as Error).message}`));
  },
};

function whereLine(sensor: SensorJson): string {
  const parts: string[] = [];
  if (sensor.location) parts.push(sensor.location);
  if (sensor.watching) parts.push(`watching ${sensor.watching}`);
  return parts.join(' · ');
}

function statusOf(sensor: SensorJson | null): { state: string; text: string } {
  if (!state.connected) return { state: 'offline', text: 'No connection to the hub. Retrying…' };
  if (!sensor) return { state: 'waiting', text: 'Waiting for a sensor…' };
  if (sensor.fault) return { state: 'fault', text: `Sensor fault: ${FAULTS[sensor.fault.error] ?? sensor.fault.error}` };
  if (sensor.online) return { state: 'online', text: 'Online' };
  if (!sensor.latest) return { state: 'offline', text: 'Offline' };
  return { state: 'offline', text: `Offline since ${formatTime(sensor.latest.time_ms, hubNow() - sensor.latest.time_ms)}` };
}

function setStatus(node: HTMLElement, text: HTMLElement, sensor: SensorJson | null): void {
  const status = statusOf(sensor);
  node.dataset.state = status.state;
  text.textContent = status.text;
}

/** Seconds since a sensor's newest reading, or null before there is one. */
function secondsSince(sensor: SensorJson): number | null {
  const at = state.readingAt.get(sensor.id);
  return at === undefined ? null : (performance.now() - at) / 1000;
}

/**
 * How old a reading may be and still count as "just now": one more second
 * than the time between readings (3 s for a sensor reading every 2 s), so a
 * sensor that is reporting on time says "just now" without a break.
 */
function freshFor(sensor: SensorJson): number {
  return (sensor.period_ms ?? 2000) / 1000 + 1;
}

function ageOf(sensor: SensorJson): string {
  const seconds = secondsSince(sensor);
  return seconds === null ? '–' : formatAge(seconds, freshFor(sensor));
}

function noteSensor(sensor: SensorJson): void {
  state.sensors.set(sensor.id, sensor);
  state.clockOffset = sensor.now_ms - Date.now();
  if (sensor.age_s !== null) state.readingAt.set(sensor.id, performance.now() - sensor.age_s * 1000);

  // A step that is worth hearing has just happened (sound.ts lists the sounds).
  // Each brew is followed by itself: there can be two, and the kettle may be
  // back on the heat beside them.
  const mode = sensor.mode;
  const brews = new Map((mode?.brews ?? []).map((brew) => [brew.id, brew.state as string]));
  const brewsBefore = state.lastBrews.get(sensor.id);
  state.lastBrews.set(sensor.id, brews);
  if (brewsBefore !== undefined) {
    let due = false;
    let begun = false;
    for (const [id, stage] of brews) {
      const was = brewsBefore.get(id);
      if (stage === 'press' && was !== 'press') due = true;
      else if (stage === 'steeping' && was === 'pouring') begun = true;
    }
    // Time to press: the fanfare once, then the repeating chime takes over (updateRinging).
    if (due) fanfare();
    else if (begun) brewChime();
  }
  const now = mode
    ? `${mode.kettle.state}|${[...brews].map(([id, stage]) => `${id}:${stage}`).join(',')}|${mode.water_pour?.id ?? ''}`
    : '';
  const before = state.lastState.get(sensor.id);
  state.lastState.set(sensor.id, now);
  // A step in the cycle just happened: fetch its marker for the chart.
  if (before !== undefined && before !== now && sensor.id === shownSensor()?.id) void loadHistory();
  updateRinging();
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// -------------------------------------------------------------- overview

interface Card {
  root: HTMLAnchorElement;
  name: HTMLElement;
  where: HTMLElement;
  status: HTMLElement;
  statusText: HTMLElement;
  panelNode: HTMLElement;
  panel: ModePanel;
  object: HTMLElement;
  ambient: HTMLElement;
  age: HTMLElement;
}
const cards = new Map<string, Card>();

function buildCard(sensor: SensorJson): Card {
  const root = make('a', 'card sensor-card');
  root.href = sensorHref(sensor.id);
  const head = make('div', 'sensor-card-head');
  const titles = make('div', '');
  const name = make('h2', '');
  const where = make('p', 'where');
  titles.append(name, where);
  const status = make('p', 'status');
  const statusText = make('span', '');
  status.append(make('span', 'status-icon'), statusText);
  head.append(titles, status);

  const panelNode = make('div', 'mode-panel mode-panel-card');
  const temps = make('p', 'sensor-card-temps');
  const object = make('strong', '');
  const ambient = make('strong', '');
  const age = make('span', 'sensor-card-age');
  const objectPart = make('span', 'sensor-card-temp');
  objectPart.append(make('span', 'key key-object'), object, ' object');
  const ambientPart = make('span', 'sensor-card-temp');
  ambientPart.append(make('span', 'key key-ambient'), ambient, ' ambient');
  temps.append(objectPart, ambientPart, age);

  root.append(head, panelNode, temps);
  $('cards').append(root);
  return { root, name, where, status, statusText, panelNode, panel: new ModePanel(panelNode, 'card', panelHost), object, ambient, age };
}

function renderOverview(): void {
  for (const [id, card] of cards) {
    if (!state.sensors.has(id)) {
      card.root.remove();
      cards.delete(id);
    }
  }
  for (const sensor of state.sensors.values()) {
    let card = cards.get(sensor.id);
    if (!card) {
      card = buildCard(sensor);
      cards.set(sensor.id, card);
    }
    card.name.textContent = sensor.name;
    card.where.textContent = whereLine(sensor) || ' ';
    setStatus(card.status, card.statusText, sensor);
    card.root.dataset.state = sensor.mode?.state ?? '';
    card.panelNode.hidden = sensor.mode === null;
    card.panel.update(sensor, hubNow());
    // With no mode, the temperature is what the card is for, so it is shown large.
    card.root.classList.toggle('sensor-card-plain', sensor.mode === null);
    card.object.textContent = formatTemperature(sensor.latest?.object_c, state.unit);
    card.ambient.textContent = formatTemperature(sensor.latest?.ambient_c, state.unit);
    card.age.textContent = ageOf(sensor);
  }
}

// ---------------------------------------------------------------- sensor

const chart = new HistoryChart($('chart'), $('tooltip'));
const pagePanel = new ModePanel($('mode-panel'), 'page', panelHost);
let historyRequest: AbortController | null = null;
let historyTimer: number | undefined;
let historyFor = '';

function renderSensor(sensor: SensorJson | null): void {
  const latest = sensor?.latest ?? null;
  $('back-link').hidden = state.sensors.size < 2;
  $('sensor-name').textContent = sensor?.name ?? 'temp-sense';
  const where = sensor ? whereLine(sensor) : '';
  $('sensor-where').textContent = where;
  $('sensor-where').hidden = where === '';
  setStatus($('status'), $('status-text'), sensor);

  const select = $<HTMLSelectElement>('mode-select');
  select.disabled = sensor === null;
  if (document.activeElement !== select) select.value = sensor?.mode?.id ?? '';
  $<HTMLButtonElement>('edit-button').disabled = sensor === null;

  $('mode-panel').hidden = !sensor?.mode;
  if (sensor) pagePanel.update(sensor, hubNow());

  $('object-value').textContent = formatTemperature(latest?.object_c, state.unit);
  $('ambient-value').textContent = formatTemperature(latest?.ambient_c, state.unit);
  $('object-note').textContent = sensor?.watching ?? 'What the sensor is pointed at';
  renderAge(sensor);
  if (sensor) $<HTMLAnchorElement>('focus-link').href = sensorHref(sensor.id, true);

  if (sensor && historyFor !== sensor.id) {
    historyFor = sensor.id;
    state.viewEnd = null;
    chart.resetY();
    state.history = null;
    state.events = [];
    state.cycles = [];
    void loadHistory();
  }
}

function renderAge(sensor: SensorJson | null): void {
  $('age-value').textContent = sensor ? ageOf(sensor) : '–';
  // Which links delivered something within half a minute of the newest reading.
  const parts: string[] = [];
  let complete: string | null = null;
  if (sensor?.latest) {
    const recent = (source: string): boolean => {
      const heard = sensor.heard[source];
      return heard !== undefined && sensor.latest!.time_ms - Date.parse(heard) < 30_000;
    };
    if (recent('ble')) {
      parts.push(sensor.rssi === null ? 'Bluetooth' : `Bluetooth ${sensor.rssi} dBm`);
      // Once there is a minute of readings to judge by, say how complete they are, on a line of its own.
      const delivery = sensor.delivery;
      if (delivery && delivery.window_s >= 60) {
        complete = `${Math.floor(delivery.percent)}% of readings`;
        // Those that only arrived inside a later broadcast, if that is 1% or more.
        const recovered = delivery.received > 0 ? Math.round((100 * delivery.filled) / delivery.received) : 0;
        if (recovered >= 1) complete += ` (${recovered}% recovered)`;
      }
    }
    if (recent('serial')) parts.push('USB');
    if (recent('sim')) parts.push('Simulated');
  }
  // While the headline says "just now", the exact age goes here, in small print.
  const seconds = sensor ? secondsSince(sensor) : null;
  const exact = seconds !== null && seconds < freshFor(sensor!) ? `${Math.round(seconds)} s ago` : null;
  const via = parts.length > 0 ? `${exact ? 'via' : 'Via'} ${parts.join(' and ')}` : null;
  $('link-note').textContent = [exact, via].filter((part) => part !== null).join(' · ') || ' ';
  $('delivery-note').textContent = complete ?? '\u00a0';
}

/** The stretch the chart should show: a range ending now, or fixed ends once scrolled back. */
function chartWhen(): When {
  if (state.viewEnd === null) return state.range;
  return { from: Math.round(state.viewEnd - RANGE_MS[state.range]!), to: Math.round(state.viewEnd) };
}

/** The earliest the chart's right-hand edge may go: half a chart before the sensor's first reading. */
function earliestEnd(sensor: SensorJson): number {
  return Math.min(hubNow(), Date.parse(sensor.first_seen) + RANGE_MS[state.range]! / 2);
}

/** How many milliseconds of the chart `px` pixels across the plot are. */
function pixelsToTime(px: number): number {
  const width = $('chart').querySelector<HTMLElement>('.u-over')?.clientWidth || $('chart').clientWidth;
  return (px / Math.max(1, width)) * RANGE_MS[state.range]!;
}

/**
 * Moves the chart through time by `deltaMs` (negative is earlier). Reaching
 * the present goes back to live. Returns false if there was nowhere to go
 * and nothing is being loaded.
 */
function moveView(deltaMs: number): boolean {
  const sensor = shownSensor();
  if (!sensor) return false;
  const now = hubNow();
  const end = Math.max(earliestEnd(sensor), (state.viewEnd ?? now) + deltaMs);
  // Moving later and landing close to the present means "back to live": a
  // step back and a step forward would otherwise stop a few seconds short of
  // it, because time went on in between. Close is a twentieth of the chart.
  const margin = deltaMs > 0 ? RANGE_MS[state.range]! / 20 : 1000;
  const next = end >= now - margin ? null : end;
  if (next === state.viewEnd && deltaMs !== 0) return false;
  state.viewEnd = next;
  render();
  void loadHistory();
  return true;
}

function renderControls(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>('#ranges button')) {
    button.setAttribute('aria-pressed', String(button.dataset.range === state.range));
  }
  // Scrolling back in time: say plainly that the chart is not live, and offer the way back.
  const sensor = shownSensor();
  const live = state.viewEnd === null;
  $<HTMLButtonElement>('later').disabled = live;
  $<HTMLButtonElement>('earlier').disabled = !sensor || (state.viewEnd ?? hubNow()) <= earliestEnd(sensor) + 1000;
  const chip = $<HTMLButtonElement>('live');
  chip.dataset.live = String(live);
  chip.disabled = live;
  // The chart's own subtitle says which stretch is on screen.
  chip.textContent = live ? 'Live' : 'Paused';
  chip.title = live ? 'The chart follows new readings as they arrive' : 'The chart is showing the past and is not updating. Click to return to live.';
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-unit]')) {
    button.setAttribute('aria-pressed', String(button.dataset.unit === state.unit));
  }
}

/** The stretch of time a drag in progress has pulled the chart to, which the loaded readings may not cover yet. */
let dragWindow: { from: number; to: number } | null = null;

function renderHistory(): void {
  const history = state.history;
  const sensor = shownSensor();
  if (!history || !sensor || history.sensor_id !== sensor.id) return;
  const span = history.to_ms - history.from_ms;
  const empty = history.time_ms.length === 0;
  $('chart-empty').hidden = !empty;

  const markers: Marker[] = [];
  for (const event of state.events) {
    if (event.type === 'boil_withdrawn') {
      // The boil before this was called too soon and taken back: no marker for it.
      const taken = markers.map((marker) => marker.label).lastIndexOf(MARKER_LABELS.boil!);
      if (taken >= 0) markers.splice(taken, 1);
    } else if (event.type in MARKER_LABELS) {
      markers.push({ time: event.time_ms, label: MARKER_LABELS[event.type]! });
    }
  }
  chart.set(toChartData(history, state.unit, gapThreshold(history, sensor.period_ms)), state.unit, markers);
  // Readings asked for a moment ago, drawn under a chart that has been pulled
  // further since. Once no drag is going on, the axis is free to fit again.
  if (dragWindow) chart.showTime(dragWindow.from, dragWindow.to);
  else chart.holdY(false);

  const averaged = history.count.some((n) => n > 1);
  // Scrolled back: lead with which stretch this is (to the minute), since it is not the present.
  const minute = Math.max(span, HOUR_MS + 1);
  const past = state.viewEnd === null ? '' : `Not live: ${formatTime(history.from_ms, minute)} to ${formatTime(history.to_ms, minute)} · `;
  $('chart-sub').textContent = past + (empty
    ? `°${state.unit}`
    : averaged
      ? `°${state.unit} · ${formatBucket(history.bucket_ms)} averages; the shaded band runs from each period's lowest to highest reading`
      : `°${state.unit} · every reading`);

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
      group.append(make('dt', '', label), make('dd', '', formatTemperature(value, state.unit)));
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
    cells.forEach((text, column) => row.append(make('td', column > 0 ? 'num' : '', text)));
    body.append(row);
  }
  const shown = history.time_ms.length - first;
  $('table-note').textContent = empty
    ? 'No readings in this time range.'
    : `${shown === history.time_ms.length ? 'All' : `The newest ${shown} of`} ${history.time_ms.length} ${formatBucket(history.bucket_ms)} periods in the chart, newest first.`;

  const query = new URLSearchParams({ sensor: sensor.id, ...whenParams(chartWhen()) });
  $<HTMLAnchorElement>('csv-link').href = `/api/export.csv?${query}`;
  $<HTMLAnchorElement>('history-link').href = `/api/history?${query}`;
  renderCycles(sensor);
}

/** Past kettle-to-press cycles, with how long each part took. */
function renderCycles(sensor: SensorJson): void {
  $('cycles-card').hidden = sensor.mode === null;
  if (sensor.mode === null) return;
  const body = $('cycles-body');
  body.replaceChildren();
  const span = (from: unknown, to: unknown): string =>
    typeof from === 'number' && typeof to === 'number' && to >= from ? formatSpan(to - from) : '–';
  for (const event of [...state.cycles].reverse()) {
    const d = event.detail;
    const started = typeof d.heating_at === 'number' ? d.heating_at : typeof d.pour_at === 'number' ? d.pour_at : event.time_ms;
    // The real press time where "Pressed" was tapped, otherwise when the timer said to press.
    const pressed = typeof d.pressed_at === 'number' ? d.pressed_at : d.press_at;
    // The brew is timed from when the water was in; older cycles only have when the kettle was lifted.
    const brewed = typeof d.brew_at === 'number' ? d.brew_at : d.pour_at;
    const cells = [
      // "about": the sensor came on after the burner was lit, and the time was worked out from the climb.
      (d.heating_estimated === true ? 'about ' : '') + formatTime(started, 86_400_001),
      span(d.heating_at, d.boil_at),
      span(d.boil_at, d.burner_off_at),
      span(d.burner_off_at, d.pour_at),
      // A boil poured as hot water has no brew.
      d.how === 'water'
        ? 'hot water'
        : span(brewed, pressed) + (typeof d.pressed_at === 'number' ? '' : typeof d.press_at === 'number' ? ' (timer)' : ''),
      d.how === 'water' ? '–' : span(d.heating_at, pressed),
    ];
    const row = document.createElement('tr');
    cells.forEach((text, column) => row.append(make('td', column > 0 ? 'num' : '', text)));
    body.append(row);
  }
  $('cycles-note').textContent =
    state.cycles.length === 0
      ? 'None in the last 30 days. A cycle is listed once its brew timer has finished.'
      : 'The last 30 days, newest first. A dash means that step was not seen. Brew is pour to press where "Pressed" was tapped, otherwise the timer\'s length. ' +
        'A kettle boiled again for more hot water has a line of its own, with no brew.';
}

/** Loads what the chart should show. `light` leaves the list of past cycles alone: for the many loads of a drag. */
async function loadHistory(light = false): Promise<void> {
  const sensor = shownSensor();
  if (!sensor) return;
  historyRequest?.abort();
  const request = new AbortController();
  historyRequest = request;
  window.clearTimeout(historyTimer);
  // While new data loads the old chart stays up, dimmed: no blank frame.
  $('chart').dataset.loading = String(state.history === null || state.history.sensor_id !== sensor.id);
  try {
    // About one bucket per 1.5 px of chart. The floor covers a chart that has
    // not been laid out yet (a background tab reports a width of 0).
    const points = Math.max(320, Math.min(900, Math.round($('chart').clientWidth / 1.5)));
    const none: Promise<EventJson[]> = Promise.resolve([]);
    const [history, events, month] = await Promise.all([
      fetchHistory(sensor.id, chartWhen(), points, request.signal),
      sensor.mode ? fetchEvents(sensor.id, chartWhen(), request.signal) : none,
      sensor.mode && !light ? fetchEvents(sensor.id, '30d', request.signal) : none,
    ]);
    if (request.signal.aborted) return;
    state.history = history;
    state.events = events;
    if (!light) state.cycles = month.filter((event) => event.type === 'cycle');
    renderHistory();
    $('chart').dataset.loading = 'false';
  } catch (error) {
    if (request.signal.aborted) return;
    // A chart left where it was dragged to goes back to what it has.
    if (!dragWindow && state.history) {
      chart.showTime(state.history.from_ms, state.history.to_ms);
      chart.holdY(false);
    }
    console.warn('history failed', error);
  }
  // Keep the chart moving: reload once per bucket, at least every 10 s and at
  // most once a minute. A chart scrolled back to the past stays as it is.
  if (state.viewEnd !== null) return;
  const every = Math.min(60_000, Math.max(10_000, state.history?.bucket_ms ?? 10_000));
  historyTimer = window.setTimeout(() => void loadHistory(), every);
}

// ----------------------------------------------------------------- focus

const focusPanel = new ModePanel($('focus-panel'), 'focus', panelHost);
type ScreenLock = { release(): Promise<void> };
let screenLock: ScreenLock | null = null;

function renderFocus(sensor: SensorJson): void {
  $('focus-title').textContent = [sensor.name, sensor.location].filter(Boolean).join(' · ');
  $<HTMLAnchorElement>('focus-exit').href = sensorHref(sensor.id);
  setStatus($('focus-status'), $('focus-status-text'), sensor);
  $('focus-panel').hidden = sensor.mode === null;
  focusPanel.update(sensor, hubNow());
  const temp = $('focus-temp');
  // With no mode, the temperature is the whole view; with one, it is a footnote.
  temp.classList.toggle('focus-temp-hero', sensor.mode === null);
  temp.textContent =
    sensor.mode === null
      ? formatTemperature(sensor.latest?.object_c, state.unit)
      : `${sensor.watching ?? 'Object'} ${formatTemperature(sensor.latest?.object_c, state.unit)} · ${ageOf(sensor)}`;
}

/** Keeps the screen on in the focus view, where the browser allows it (secure pages only). */
function holdScreen(on: boolean): void {
  const api = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<ScreenLock> } }).wakeLock;
  if (on && !screenLock && api) {
    api.request('screen').then((held) => (screenLock = held)).catch(() => {});
  } else if (!on && screenLock) {
    void screenLock.release().catch(() => {});
    screenLock = null;
  }
}

// ---------------------------------------------------------------- render

function render(): void {
  const current = route();
  const sensor = current.view === 'home' ? null : (state.sensors.get(current.id) ?? null);
  // Home with no sensor yet shows the empty sensor page, which says it is waiting.
  const view = current.view !== 'home' ? current.view : state.sensors.size < 2 ? 'sensor' : 'overview';
  $('view-overview').hidden = view !== 'overview';
  $('view-sensor').hidden = view !== 'sensor';
  $('view-focus').hidden = view !== 'focus';
  document.body.classList.toggle('focus-mode', view === 'focus');
  holdScreen(view === 'focus');
  renderControls();

  if (view === 'overview') renderOverview();
  else if (view === 'sensor') renderSensor(sensor);
  else if (sensor) renderFocus(sensor);

  // The tab's title follows the brews: one to press now, or else the one due soonest.
  const brews = sensor?.mode?.brews ?? [];
  const next = brews[0]?.cycle.press_at_ms ?? null;
  if (sensor && brews.some((brew) => brew.state === 'press')) {
    document.title = `PRESS NOW · ${sensor.name}`;
  } else if (sensor && next !== null) {
    document.title = `${formatClock((next - hubNow()) / 1000)} to press · ${sensor.name}`;
  } else if (sensor?.latest) {
    document.title = `${formatTemperature(sensor.latest.object_c, state.unit)} · ${sensor.name}`;
  } else {
    document.title = sensor?.name ?? 'temp-sense';
  }
}

/** Once a second: countdowns and ages. */
function tick(): void {
  render();
  updateRinging();
}

/**
 * Starts, keeps up or stops the sound that repeats. Called on every message
 * from the hub as well as from the once-a-second timer, because the browser
 * slows that timer to as little as once a minute while the page is in a
 * background tab; the hub's messages still arrive on time.
 *
 * What needs saying out loud, most urgent first: an empty kettle on a lit
 * burner, a press that is waiting (the longest-waiting one sets the pace), a
 * boiling kettle.
 */
function updateRinging(): void {
  let waited = -1;
  let boiling = -1;
  let dry = false;
  for (const sensor of state.sensors.values()) {
    const mode = sensor.mode;
    if (mode?.kettle.state === 'heating' && mode.too_fast) dry = true;
    for (const brew of mode?.brews ?? []) {
      if (brew.state === 'press' && brew.cycle.press_at_ms !== null) waited = Math.max(waited, hubNow() - brew.cycle.press_at_ms);
    }
    // The boil sound counts from when this page saw the boil, not from when
    // the boil began: the hub puts that some way back once it is sure, and
    // the first, gentler minute of ringing should not be half over already.
    // (The kettle's own state: it can come to the boil while a brew is being timed.)
    if (mode?.kettle.state === 'boiling') {
      if (!state.boilSeen.has(sensor.id)) state.boilSeen.set(sensor.id, Date.now());
      boiling = Math.max(boiling, Date.now() - state.boilSeen.get(sensor.id)!);
    } else {
      state.boilSeen.delete(sensor.id);
    }
  }
  if (dry) {
    keepRinging('alarm', 'alarm', alarmCadence, 0);
  } else if (pressCadence(waited)) {
    // The fanfare plays first (noteSensor); the chime follows 5 s after the timer ran out.
    keepRinging('press', 'waiting', pressCadence, waited, Math.max(0, 5_000 - waited));
  } else if (boiling >= 0) {
    // A boiling kettle: ring at once, and keep ringing until someone sees to it.
    keepRinging('boil', 'boil', boilCadence, boiling);
  } else {
    stopRinging();
  }
}

// ------------------------------------------------------------------ data

function onReading(reading: ReadingJson): void {
  const sensor = state.sensors.get(reading.sensor_id);
  if (!sensor) return;
  sensor.latest = reading;
  sensor.online = true;
  state.readingAt.set(sensor.id, performance.now());
  render();
  updateRinging();
}

function connect(): void {
  const stream = new EventSource('/api/stream');
  stream.addEventListener('open', () => {
    state.connected = true;
    render();
  });
  stream.addEventListener('sensor', (event) => {
    noteSensor(JSON.parse((event as MessageEvent<string>).data) as SensorJson);
    render();
  });
  stream.addEventListener('reading', (event) => {
    onReading(JSON.parse((event as MessageEvent<string>).data) as ReadingJson);
  });
  // EventSource reconnects by itself; this only updates what the page says.
  stream.addEventListener('error', () => {
    state.connected = false;
    render();
  });
}

// ---------------------------------------------------------------- wiring

$('ranges').addEventListener('click', (event) => {
  const range = (event.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.range;
  if (!range || range === state.range || !RANGES.includes(range)) return;
  state.range = range;
  remember('temp-sense.range', range);
  // A chart scrolled back keeps its right-hand edge, as far as the new range allows.
  if (state.viewEnd !== null) {
    moveView(0);
    return;
  }
  render();
  void loadHistory();
});

// The Edit dialog's sounds: a row for each, with its versions and "None".
// Tapping a version plays it and makes it the one in use on this device;
// None switches that sound off. Either takes effect at once, on a sound that
// is repeating too, and the panel's Sound button follows.
{
  const host = $('sound-choices');
  const chose = (): void => {
    $('sound-none-note').hidden = soundState() !== 'none';
    updateRinging();
    render();
  };
  $('sound-none-note').hidden = soundState() !== 'none';
  for (const name of Object.keys(SOUNDS) as SoundName[]) {
    const row = make('div', 'sound-row');
    row.append(make('span', 'sound-name', SOUNDS[name].label));
    const group = make('div', 'segmented');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', SOUNDS[name].label);
    for (const version of [...SOUNDS[name].versions, { id: NONE, label: 'None' }]) {
      const button = make('button', '', version.label);
      button.type = 'button';
      button.setAttribute('aria-pressed', String(chosen(name) === version.id));
      button.addEventListener('click', () => {
        void choose(name, version.id).then(chose);
        for (const other of group.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === button));
      });
      group.append(button);
    }
    row.append(group);
    host.append(row);
  }
}

// Moving through time: the two buttons step half a chart; dragging the chart
// sideways with one finger or the mouse, or a sideways scroll on a trackpad,
// moves it by as much as it was pushed; the chip goes back to the present.
// The temperature axis: fits everything by itself until someone zooms it.
chart.onZoomChange = ({ zoomed, canZoomIn }) => {
  $<HTMLButtonElement>('y-in').disabled = !canZoomIn;
  $<HTMLButtonElement>('y-out').disabled = !zoomed;
  $<HTMLButtonElement>('y-fit').disabled = !zoomed;
  $('yzoom').dataset.zoomed = String(zoomed);
  $('chart').dataset.zoomed = String(zoomed);
};
$('y-in').addEventListener('click', () => chart.zoomIn());
$('y-out').addEventListener('click', () => chart.zoomOut());
$('y-fit').addEventListener('click', () => chart.resetY());
$('chart').addEventListener('dblclick', () => chart.resetY());

$('earlier').addEventListener('click', () => moveView(-RANGE_MS[state.range]! / 2));
$('later').addEventListener('click', () => moveView(RANGE_MS[state.range]! / 2));
$('live').addEventListener('click', () => moveView(Infinity));
{
  const host = $('chart');
  // A drag follows whichever way it starts: sideways moves through time; up
  // or down slides a zoomed temperature axis. It is the same for a mouse, a
  // pen and a finger. While everything is fitted there is nothing to slide,
  // and a finger moving up or down scrolls the page as anywhere else (the
  // stylesheet switches that with data-zoomed).
  let drag: {
    x: number;
    y: number;
    pointer: number;
    way: 'time' | 'temperature' | 'neither' | null;
    /** Where the chart's right-hand edge was, and what the view was, when the drag began. */
    end: number;
    viewEnd: number | null;
  } | null = null;
  let fetching: number | undefined;
  host.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    drag = {
      x: event.clientX, y: event.clientY, pointer: event.pointerId, way: null,
      end: state.history?.to_ms ?? hubNow(), viewEnd: state.viewEnd,
    };
  });
  host.addEventListener('pointermove', (event) => {
    const sensor = shownSensor();
    if (!drag || event.pointerId !== drag.pointer || !sensor) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (drag.way === null) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      if (Math.abs(dx) >= Math.abs(dy)) {
        drag.way = 'time';
        // The temperature axis keeps still for the whole drag. In "Fit" it
        // fits the new stretch once the drag is over; set by hand, it stays.
        chart.holdY(true);
      } else {
        drag.way = chart.zoomState.zoomed ? 'temperature' : 'neither';
      }
      if (drag.way !== 'neither') {
        host.setPointerCapture(event.pointerId);
        host.dataset.dragging = 'true';
      }
    }
    if (drag.way === 'time') {
      // Dragging to the right brings earlier readings into view. The chart is
      // redrawn at the new time at once, so the readings and their time
      // labels follow the pointer and the temperature axis stays put; the
      // readings for the part pulled into view are fetched as it goes, a few
      // times a second, so they appear during the drag and not after it.
      const to = Math.min(hubNow(), Math.max(earliestEnd(sensor), drag.end - pixelsToTime(dx)));
      dragWindow = { from: to - RANGE_MS[state.range]!, to };
      chart.showTime(dragWindow.from, dragWindow.to);
      fetching ??= window.setTimeout(() => {
        fetching = undefined;
        if (!dragWindow) return;
        state.viewEnd = dragWindow.to >= hubNow() - 1000 ? null : dragWindow.to;
        render();
        void loadHistory(true);
      }, 120);
    } else if (drag.way === 'temperature') {
      chart.panY(dy);
      drag.y = event.clientY;
    }
  });
  const release = (event: PointerEvent): void => {
    if (!drag || event.pointerId !== drag.pointer) return;
    const { way, end, viewEnd } = drag;
    const shown = dragWindow;
    drag = null;
    dragWindow = null;
    window.clearTimeout(fetching);
    fetching = undefined;
    delete host.dataset.dragging;
    if (way !== 'time' || !shown) return;
    if (event.type === 'pointerup') {
      // Settle exactly where it was let go; as with "Later", ending up close
      // to the present after moving later means back to live.
      const margin = shown.to > end ? RANGE_MS[state.range]! / 20 : 1000;
      state.viewEnd = shown.to >= hubNow() - margin ? null : shown.to;
    } else {
      state.viewEnd = viewEnd; // the drag was taken away (a call, a gesture): back to where it began
    }
    render();
    void loadHistory();
  };
  host.addEventListener('pointerup', release);
  host.addEventListener('pointercancel', release);

  let pushed = 0;
  let settle: number | undefined;
  host.addEventListener(
    'wheel',
    (event) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return; // up and down still scrolls the page
      event.preventDefault();
      pushed += event.deltaX;
      window.clearTimeout(settle);
      settle = window.setTimeout(() => {
        moveView(pixelsToTime(pushed));
        pushed = 0;
      }, 120);
    },
    { passive: false },
  );
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-unit]')) {
  button.addEventListener('click', () => {
    state.unit = button.dataset.unit === 'F' ? 'F' : 'C';
    remember('temp-sense.unit', state.unit);
    render();
    renderHistory();
  });
}

$<HTMLSelectElement>('mode-select').addEventListener('change', (event) => {
  const sensor = shownSensor();
  const select = event.target as HTMLSelectElement;
  if (!sensor) return;
  saveSettings(sensor.id, { mode: select.value === '' ? null : select.value })
    .then((saved) => {
      noteSensor(saved);
      select.blur();
      render();
      void loadHistory();
    })
    .catch((error: unknown) => window.alert(`Could not change the mode: ${(error as Error).message}`));
});

// Settings dialog: name, location, what it watches, and the brew time.
const dialog = $<HTMLDialogElement>('settings-dialog');
$('edit-button').addEventListener('click', () => openSettings());

/** Opens the Edit dialog for the sensor on screen; `atSounds` brings its list of sounds into view. */
function openSettings(atSounds = false): void {
  const sensor = shownSensor();
  if (!sensor) return;
  $<HTMLInputElement>('field-name').value = sensor.name;
  $<HTMLInputElement>('field-name').placeholder = sensor.device_name ?? sensor.id;
  $<HTMLInputElement>('field-location').value = sensor.location ?? '';
  $<HTMLInputElement>('field-watching').value = sensor.watching ?? '';
  $('field-steep-row').hidden = sensor.mode === null;
  $<HTMLInputElement>('field-steep').value = sensor.mode ? formatClock(sensor.mode.steep_seconds) : '';

  // Settings kept on the sensor can only be changed while the hub can reach it.
  // The interval the sensor has declared, else the hub's own estimate, which
  // jitters by a fraction of a second and so is shown to the nearest second.
  const reachable = sensor.settable !== null;
  $<HTMLInputElement>('field-interval').value =
    sensor.period_ms !== null
      ? String(sensor.period_ms / 1000)
      : sensor.observed_ms !== null
        ? String(Math.max(1, Math.round(sensor.observed_ms / 1000)))
        : '';
  $<HTMLInputElement>('field-interval').defaultValue = $<HTMLInputElement>('field-interval').value;
  $<HTMLInputElement>('field-power').checked = sensor.power_save === true;
  $<HTMLInputElement>('field-device-name').value = sensor.device_name ?? '';
  for (const id of ['field-interval', 'field-power', 'field-device-name']) $<HTMLInputElement>(id).disabled = !reachable;
  $('device-hint').textContent =
    sensor.settable === 'usb'
      ? 'Connected by USB: changes are saved on the sensor at once.'
      : sensor.settable === 'bluetooth'
        ? 'Paired over Bluetooth: changes are sent to the sensor and saved there.'
        : "Plug the sensor into the hub's USB port to change these.";
  $('settings-error').hidden = true;
  dialog.showModal();
  if (atSounds) {
    // The sounds are at the foot of a dialog taller than most screens: bring
    // them to the top of it, and put the focus on them, not on the name
    // field (which would bring up a tablet's keyboard over them).
    // Two frames on, not at once: a dialog that has just opened is laid out
    // again in its first frame, and a scroll made before that is undone
    // (seen in Firefox: it ended up 92 px down, not at the sounds).
    const sounds = document.querySelector<HTMLElement>('.sound-fields')!;
    sounds.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        dialog.scrollTo({ top: dialog.scrollTop + sounds.getBoundingClientRect().top - dialog.getBoundingClientRect().top - 12, behavior: 'instant' });
      }),
    );
  }
}

// A press and release both outside the dialog, on the dimmed page, dismiss
// it as Cancel does. (Both: a drag that starts in a field and ends outside,
// selecting text, must not.) The dimmed page counts as the dialog itself for
// clicks, so it is told apart by where the pointer is.
{
  const outside = (event: MouseEvent): boolean => {
    const box = dialog.getBoundingClientRect();
    return event.target === dialog && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (event) => {
    pressedOutside = outside(event);
  });
  dialog.addEventListener('click', (event) => {
    if (pressedOutside && outside(event)) dialog.close();
    pressedOutside = false;
  });
}
$('settings-cancel').addEventListener('click', () => dialog.close());
$('settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const sensor = shownSensor();
  if (!sensor) return;
  const fail = (message: string): void => {
    $('settings-error').textContent = message;
    $('settings-error').hidden = false;
  };
  const name = $<HTMLInputElement>('field-name').value.trim();
  const patch: Parameters<typeof saveSettings>[1] = {
    // A name equal to the sensor's own is not an override.
    name: name === '' || name === sensor.device_name ? null : name,
    location: $<HTMLInputElement>('field-location').value,
    watching: $<HTMLInputElement>('field-watching').value,
  };
  if (sensor.mode) {
    const steep = parseSteep($<HTMLInputElement>('field-steep').value);
    if (steep === null) {
      fail('Write the brew time as minutes:seconds, such as 3:30.');
      return;
    }
    patch.steep_seconds = steep;
  }
  // Only what was changed is sent to the sensor, and only if it can be reached.
  const device: DevicePatch = {};
  if (sensor.settable !== null) {
    const field = $<HTMLInputElement>('field-interval');
    // Sent only if the person changed what the dialog opened with.
    if (field.value.trim() !== '' && field.value !== field.defaultValue) {
      const seconds = Number(field.value);
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 300) {
        fail('The reading interval must be from 1 to 300 seconds.');
        return;
      }
      device.period_ms = Math.round(seconds * 1000);
    }
    const saving = $<HTMLInputElement>('field-power').checked;
    if (saving !== (sensor.power_save === true)) device.power_save = saving;
    const broadcast = $<HTMLInputElement>('field-device-name').value.trim();
    if (broadcast !== '' && broadcast !== sensor.device_name) device.device_name = broadcast;
  }
  const onSensor = Object.keys(device).length > 0 ? saveDeviceSettings(sensor.id, device) : Promise.resolve(sensor);
  onSensor
    .then(() => saveSettings(sensor.id, patch))
    .then((saved) => {
      noteSensor(saved);
      dialog.close();
      render();
    })
    .catch((error: unknown) => fail((error as Error).message));
});

window.addEventListener('hashchange', () => {
  render();
  void loadHistory();
});

render();
window.setInterval(tick, 1000);
fetchModes()
  .then((modes) => {
    const select = $<HTMLSelectElement>('mode-select');
    for (const mode of modes) {
      const option = document.createElement('option');
      option.value = mode.id;
      option.textContent = mode.label;
      option.title = mode.description;
      select.append(option);
    }
    render();
  })
  .catch((error: unknown) => console.warn('mode list failed', error));
// Load the sensor list directly as well, so the page fills in even if the
// event stream is slow to open.
fetchSensors()
  .then((sensors) => {
    state.connected = true;
    sensors.forEach(noteSensor);
    render();
  })
  .catch((error: unknown) => console.warn('sensor list failed', error));
connect();
