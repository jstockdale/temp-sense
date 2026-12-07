// Shapes of the hub's JSON, and the two calls the page makes.

export interface ReadingJson {
  sensor_id: string;
  time: string;
  time_ms: number;
  object_c: number;
  ambient_c: number;
  seq: number;
  source: string;
  rssi: number | null;
}

/** The moments of one kettle-to-press cycle, on the hub's clock. Null where it has not happened. */
export interface CycleJson {
  heating_at_ms: number | null;
  /** True when the sensor came on after the burner was lit, so the lit time is worked out, not seen. */
  heating_estimated: boolean;
  boil_at_ms: number | null;
  burner_off_at_ms: number | null;
  pour_at_ms: number | null;
  /** When the brew timer started: the end of the pour, or a tap on "Start brew timer". */
  brew_at_ms: number | null;
  pour_manual: boolean;
  press_at_ms: number | null;
  /** When "Pressed" was tapped. */
  pressed_at_ms: number | null;
  ended_at_ms: number | null;
}

export type KettleState = 'idle' | 'heating' | 'boiling' | 'resting';
export type BrewState = 'pouring' | 'steeping' | 'press';
export type ModeState = KettleState | BrewState;

/** One brew being timed. */
export interface BrewJson {
  /** Names this brew in a command. */
  id: number;
  state: BrewState;
  since_ms: number;
  cycle: CycleJson;
}

/** The kettle by itself: it can be back on the heat while a brew is being timed. */
export interface KettleJson {
  state: KettleState;
  since_ms: number;
  heating_at_ms: number | null;
  heating_estimated: boolean;
  boil_at_ms: number | null;
  burner_off_at_ms: number | null;
  /** True when it was lit while a brew was being timed: lifting it starts no brew timer. */
  for_water: boolean;
}

export interface ModeJson {
  id: string;
  /** What to show first: the brew to be pressed soonest, or with no brew the kettle. */
  state: ModeState;
  since_ms: number;
  boil_eta_ms: number | null;
  progress: number | null;
  /** True once the reading is well past this kettle's usual boil level and still climbing. */
  level_passed: boolean;
  /** What the estimate goes by: the level the kettle boiled at last time, or how long it usually takes. */
  eta_basis: 'level' | 'time' | null;
  /** True once the reading has climbed far faster than with water in the kettle. */
  too_fast: boolean;
  /** While heating: the boil looks to be seconds away or just begun, but cannot be called yet. */
  coming_to_boil: boolean;
  /** While heating: the estimate is a minute or more shorter or longer than this kettle's usual time. */
  pace: 'quicker' | 'slower' | null;
  /** How long this kettle usually takes from lit to the boil, when known. */
  usual_boil_ms: number | null;
  /** While heating: false until the hub is sure it is the burner. */
  confirmed: boolean;
  kettle_away: boolean;
  steep_seconds: number;
  plateau_c: number | null;
  cycle: CycleJson;
  last_cycle: CycleJson | null;
  /** The kettle, whatever else is going on. The estimates above are about it. */
  kettle: KettleJson;
  /** The brews being timed, the one to be pressed soonest first. */
  brews: BrewJson[];
  /** The last pour taken as hot water, while it can still be made a brew. */
  water_pour: { id: number; at_ms: number } | null;
}

/** What a button was pressed on, where the page shows more than one thing. */
export type CommandTarget = { brew: number } | { target: 'kettle' };

export interface ModeInfoJson {
  id: string;
  label: string;
  description: string;
}

export interface EventJson {
  time: string;
  time_ms: number;
  type: string;
  manual: boolean;
  detail: Record<string, unknown>;
}

export interface SettingsPatch {
  name?: string | null;
  location?: string | null;
  watching?: string | null;
  mode?: string | null;
  steep_seconds?: number;
}

export interface SensorJson {
  id: string;
  name: string;
  /** The name the sensor broadcasts, before any name chosen on the page. */
  device_name: string | null;
  location: string | null;
  watching: string | null;
  mode: ModeJson | null;
  /** The hub's clock when it wrote this. */
  now_ms: number;
  online: boolean;
  age_s: number | null;
  latest: ReadingJson | null;
  rssi: number | null;
  heard: Record<string, string>;
  fault: { error: string; time: string } | null;
  firmware: string | null;
  period_ms: number | null;
  /** The time between readings as the hub has seen it. */
  observed_ms: number | null;
  /** How complete the last ten minutes of readings are, or null before the hub can tell. */
  delivery: { window_s: number; expected: number; received: number; filled: number; percent: number } | null;
  power_save: boolean | null;
  /** How the hub can change the sensor's own settings right now, if it can. */
  settable: 'usb' | 'bluetooth' | null;
  emissivity: number | null;
  first_seen: string;
}

interface Stats {
  mean: number[];
  min: number[];
  max: number[];
}

export interface HistoryJson {
  sensor_id: string;
  from_ms: number;
  to_ms: number;
  bucket_ms: number;
  resolution: 'readings' | 'minutes';
  time_ms: number[];
  count: number[];
  object_c: Stats;
  ambient_c: Stats;
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

export const fetchSensors = (): Promise<SensorJson[]> => getJson('/api/sensors');

/** A stretch of time to ask for: a range ending now ("3h"), or fixed ends in milliseconds since the epoch. */
export type When = string | { from: number; to: number };

/** The query parameters that pick out `when`. */
export function whenParams(when: When): Record<string, string> {
  return typeof when === 'string' ? { range: when } : { from: String(when.from), to: String(when.to) };
}

export function fetchHistory(sensorId: string, when: When, points: number, signal?: AbortSignal): Promise<HistoryJson> {
  const query = new URLSearchParams({ sensor: sensorId, ...whenParams(when), points: String(points) });
  return getJson(`/api/history?${query}`, signal);
}

export const fetchModes = (): Promise<ModeInfoJson[]> => getJson('/api/modes');

export function fetchEvents(sensorId: string, when: When, signal?: AbortSignal): Promise<EventJson[]> {
  return getJson(`/api/sensors/${encodeURIComponent(sensorId)}/events?${new URLSearchParams(whenParams(when))}`, signal);
}

async function sendJson<T>(method: string, url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

export function saveSettings(sensorId: string, patch: SettingsPatch): Promise<SensorJson> {
  return sendJson('PUT', `/api/sensors/${encodeURIComponent(sensorId)}/settings`, patch);
}

export function sendCommand(
  sensorId: string,
  action: 'pour' | 'pressed' | 'done' | 'reset' | 'brew_pour',
  target?: CommandTarget,
): Promise<SensorJson> {
  return sendJson('POST', `/api/sensors/${encodeURIComponent(sensorId)}/command`, { action, ...target });
}

export interface DevicePatch {
  period_ms?: number;
  power_save?: boolean;
  device_name?: string;
}

/** Changes settings kept on the sensor itself. Only works while the hub can reach it. */
export function saveDeviceSettings(sensorId: string, patch: DevicePatch): Promise<SensorJson> {
  return sendJson('PUT', `/api/sensors/${encodeURIComponent(sensorId)}/device`, patch);
}
