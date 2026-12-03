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

export interface SensorJson {
  id: string;
  name: string;
  online: boolean;
  age_s: number | null;
  latest: ReadingJson | null;
  rssi: number | null;
  heard: Record<string, string>;
  fault: { error: string; time: string } | null;
  firmware: string | null;
  period_ms: number | null;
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

export function fetchHistory(sensorId: string, range: string, points: number, signal?: AbortSignal): Promise<HistoryJson> {
  const query = new URLSearchParams({ sensor: sensorId, range, points: String(points) });
  return getJson(`/api/history?${query}`, signal);
}
