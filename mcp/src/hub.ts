// How the MCP server reads the hub: over the hub's own HTTP API, and only
// with GET. Nothing here can change a setting, a timer or a sensor.

export interface HubAnswer {
  status: number;
  /** The parsed JSON, or the text if it was not JSON. */
  body: unknown;
}

/** Fetches one path of the hub's API, such as "/api/sensors". */
export type HubGet = (path: string) => Promise<HubAnswer>;

/** Something went wrong that the person asking should be told in these words. */
export class HubError extends Error {}

export function httpHub(baseUrl: string, timeoutMs = 5000): HubGet {
  return async (path) => {
    let response: Response;
    try {
      response = await fetch(new URL(path, baseUrl), {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const why = error instanceof Error && error.name === 'TimeoutError' ? `did not answer within ${timeoutMs / 1000} s` : 'could not be reached';
      throw new HubError(
        `The temp-sense hub at ${baseUrl} ${why}, so nothing is known about the stove right now. ` +
          'Is the hub running? (Its address is set with TEMP_SENSE_URL.)',
      );
    }
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Left as text.
    }
    return { status: response.status, body };
  };
}

// The parts of the hub's answers that are read here. See hub/src/server.ts.

export interface CycleJson {
  heating_at_ms: number | null;
  heating_estimated: boolean;
  boil_at_ms: number | null;
  burner_off_at_ms: number | null;
  pour_at_ms: number | null;
  brew_at_ms: number | null;
  pour_manual: boolean;
  press_at_ms: number | null;
  pressed_at_ms: number | null;
  ended_at_ms: number | null;
}

export type KettleState = 'idle' | 'heating' | 'boiling' | 'resting';
export type BrewState = 'pouring' | 'steeping' | 'press';

export interface ModeJson {
  id: string;
  boil_eta_ms: number | null;
  level_passed: boolean;
  too_fast: boolean;
  coming_to_boil: boolean;
  pace: 'quicker' | 'slower' | null;
  usual_boil_ms: number | null;
  confirmed: boolean;
  kettle_away: boolean;
  steep_seconds: number;
  last_cycle: CycleJson | null;
  kettle: {
    state: KettleState;
    since_ms: number;
    heating_at_ms: number | null;
    heating_estimated: boolean;
    boil_at_ms: number | null;
    burner_off_at_ms: number | null;
    for_water: boolean;
  };
  brews: { id: number; state: BrewState; since_ms: number; cycle: CycleJson }[];
  water_pour: { id: number; at_ms: number } | null;
}

export interface SensorJson {
  id: string;
  name: string;
  location: string | null;
  watching: string | null;
  mode: ModeJson | null;
  online: boolean;
  age_s: number | null;
  latest: { time_ms: number; object_c: number; ambient_c: number } | null;
  fault: { error: string; time: string } | null;
  /** The hub's clock when this was written. */
  now_ms: number;
}

export interface EventJson {
  time_ms: number;
  type: string;
  manual: boolean;
  detail: Record<string, unknown>;
}

export interface HistoryJson {
  from_ms: number;
  to_ms: number;
  bucket_ms: number;
  time_ms: number[];
  count: number[];
  object_c: { mean: number[]; min: number[]; max: number[] };
  ambient_c: { mean: number[]; min: number[]; max: number[] };
}
