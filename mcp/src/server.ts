// An MCP server that lets an assistant ask a temp-sense hub what is going on
// at the stove: is the burner lit, is the kettle boiling, how long until the
// coffee is to be pressed, what happened this morning.
//
// It only reads. The hub's page is where timers are started and stopped, by
// someone standing at the kettle.
//
// Every answer is JSON in one text block, starting with `summary`: a sentence
// or two saying the same thing in words. Times are written in the local time
// of the machine this runs on, with its offset from UTC.

import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  HubError,
  type CycleJson,
  type EventJson,
  type HistoryJson,
  type HubGet,
  type ModeJson,
  type SensorJson,
} from './hub.js';

export const SERVER_NAME = 'temp-sense';

const INSTRUCTIONS =
  'Reads a temp-sense hub: an infrared sensor aimed at a kettle on a stove, and a brew timer that starts when the kettle ' +
  'is poured. Read-only. What it says about the burner is worked out from the temperature of that one kettle: it knows ' +
  'nothing of other burners, and it is a help, not a safeguard. While `online` is false the state is as it was when the ' +
  'sensor was last heard, not as it is now; say so when it matters.';

// ---------------------------------------------------------------- wording

/** 2026-12-07T09:20:04-08:00: local time with its offset, so it can be read and compared. */
export function localIso(ms: number): string {
  const date = new Date(ms);
  const two = (value: number): string => String(Math.trunc(Math.abs(value))).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  return (
    `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}` +
    `T${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}` +
    `${offset >= 0 ? '+' : '-'}${two(offset / 60)}:${two(offset % 60)}`
  );
}

const iso = (ms: number | null): string | null => (ms === null ? null : localIso(ms));
/** The time of day alone, for a sentence. */
const clock = (ms: number): string => localIso(ms).slice(11, 19);
const seconds = (ms: number): number => Math.round(ms / 1000);

/** "43 s", "3 min 20 s", "1 h 12 min". */
export function span(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} s`;
  if (total < 3600) {
    const rest = total % 60;
    return rest === 0 ? `${Math.floor(total / 60)} min` : `${Math.floor(total / 60)} min ${rest} s`;
  }
  const minutes = Math.round(total / 60);
  if (minutes < 48 * 60) return minutes % 60 === 0 ? `${minutes / 60} h` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `${Math.round(minutes / 1440)} days`;
}

const degrees = (value: number): string => `${value.toFixed(1)} °C`;

// ------------------------------------------------------------- the answers

function sensorHead(sensor: SensorJson): Record<string, unknown> {
  return { id: sensor.id, name: sensor.name, location: sensor.location, watching: sensor.watching };
}

/** Said first whenever the hub is not hearing the sensor: everything after it is old. */
function staleness(sensor: SensorJson): string | null {
  if (sensor.online) return null;
  if (sensor.latest === null) return 'The hub has never had a reading from this sensor.';
  return (
    `The sensor has not been heard for ${span(sensor.now_ms - sensor.latest.time_ms)} (last at ${clock(sensor.latest.time_ms)}), ` +
    'so this is how things stood then, not how they are now.'
  );
}

function kettleSentence(mode: ModeJson, now: number): string {
  const kettle = mode.kettle;
  const forWater = kettle.for_water ? ' It was lit while a brew was being timed, so it is taken to be for more hot water.' : '';
  switch (kettle.state) {
    case 'idle':
      return mode.kettle_away
        ? 'The kettle is off the stove, so the sensor cannot tell whether the burner is lit.'
        : 'No burner is lit under the kettle, as far as the sensor can tell.';
    case 'heating': {
      if (!mode.confirmed) {
        return (
          `Something began warming in front of the sensor ${span(now - kettle.since_ms)} ago. It may be the burner being lit: ` +
          'the hub settles that within about two minutes.'
        );
      }
      const lit = kettle.heating_at_ms ?? kettle.since_ms;
      let text =
        `The burner is lit under the kettle: since ${kettle.heating_estimated ? 'about ' : ''}${clock(lit)}, ${span(now - lit)} ago.`;
      if (mode.too_fast) {
        text += ' The reading is climbing far faster than it does with water in the kettle: it is probably empty.';
      } else if (mode.coming_to_boil) {
        text += ' It is coming to the boil.';
      } else if (mode.boil_eta_ms !== null) {
        text +=
          mode.boil_eta_ms > now + 5000
            ? ` The boil is expected in about ${span(mode.boil_eta_ms - now)}, at ${clock(mode.boil_eta_ms)}.`
            : ' The boil is expected any moment.';
      } else {
        text += ' There is no estimate of the boil yet.';
      }
      return text + forWater;
    }
    case 'boiling':
      return `The kettle is boiling and the burner is still lit: boiling since ${clock(kettle.since_ms)}, ${span(now - kettle.since_ms)} ago.${forWater}`;
    case 'resting':
      return (
        `The burner was turned off at ${clock(kettle.since_ms)}, ${span(now - kettle.since_ms)} ago` +
        `${kettle.boil_at_ms === null ? ', before the kettle was seen to boil' : ''}. The kettle has not been poured.`
      );
  }
}

function brewSentence(brew: ModeJson['brews'][number], now: number): string {
  const pressAt = brew.cycle.press_at_ms;
  switch (brew.state) {
    case 'pouring':
      return `water going in since ${clock(brew.since_ms)}${pressAt === null ? '' : `, to be pressed at ${clock(pressAt)}`}`;
    case 'steeping':
      return pressAt === null ? 'steeping' : `steeping, to be pressed in ${span(pressAt - now)}, at ${clock(pressAt)}`;
    case 'press':
      return `to be pressed now: its timer ran out ${span(now - (pressAt ?? brew.since_ms))} ago`;
  }
}

function stoveStatus(sensor: SensorJson): Record<string, unknown> {
  const now = sensor.now_ms;
  const mode = sensor.mode;
  const said: string[] = [];
  const stale = staleness(sensor);
  if (stale) said.push(stale);
  if (sensor.fault) said.push(`The sensor reports a fault (${sensor.fault.error}).`);

  if (mode === null) {
    said.push('Coffee mode is off for this sensor, so the hub is not working out whether a burner is lit: only the temperatures are known.');
  } else {
    said.push(kettleSentence(mode, now));
    if (mode.brews.length > 0) {
      said.push(`${mode.brews.length === 1 ? 'A brew is' : `${mode.brews.length} brews are`} being timed (see coffee_status).`);
    }
  }
  if (sensor.latest) {
    said.push(
      mode?.kettle_away
        ? `With the kettle away the sensor reads ${degrees(sensor.latest.object_c)}, which is not the kettle; the sensor itself is at ${degrees(sensor.latest.ambient_c)}.`
        : `The kettle reads ${degrees(sensor.latest.object_c)}; the sensor itself is at ${degrees(sensor.latest.ambient_c)}.`,
    );
  }

  const kettle = mode?.kettle;
  return {
    summary: said.join(' '),
    sensor: sensorHead(sensor),
    as_of: localIso(now),
    online: sensor.online,
    reading: sensor.latest
      ? { object_c: sensor.latest.object_c, ambient_c: sensor.latest.ambient_c, at: localIso(sensor.latest.time_ms), age_s: sensor.age_s }
      : null,
    fault: sensor.fault?.error ?? null,
    mode: mode?.id ?? null,
    kettle:
      mode && kettle
        ? {
            // idle: nothing going on. heating, boiling: burner lit. resting: burner off, kettle not yet poured.
            state: kettle.state,
            since: localIso(kettle.since_ms),
            for_s: seconds(now - kettle.since_ms),
            // null when it cannot be told: a warming not yet confirmed as a burner, or the kettle lifted off the stove.
            burner_lit:
              kettle.state === 'boiling' ? true
              : kettle.state === 'heating' ? (mode.confirmed ? true : null)
              : kettle.state === 'idle' && mode.kettle_away ? null
              : false,
            lit_at: iso(kettle.heating_at_ms),
            lit_at_estimated: kettle.heating_estimated,
            boil_at: iso(kettle.boil_at_ms),
            burner_off_at: iso(kettle.burner_off_at_ms),
            boil_expected_at: kettle.state === 'heating' ? iso(mode.boil_eta_ms) : null,
            boil_in_s: kettle.state === 'heating' && mode.boil_eta_ms !== null ? seconds(mode.boil_eta_ms - now) : null,
            coming_to_boil: mode.coming_to_boil,
            probably_empty: mode.too_fast,
            off_the_stove: mode.kettle_away,
            for_hot_water: kettle.for_water,
            usual_time_to_boil_s: mode.usual_boil_ms === null ? null : seconds(mode.usual_boil_ms),
          }
        : null,
    brews_being_timed: mode?.brews.length ?? 0,
  };
}

function cycleTimes(cycle: CycleJson): Record<string, unknown> {
  return {
    lit_at: iso(cycle.heating_at_ms),
    lit_at_estimated: cycle.heating_estimated,
    boil_at: iso(cycle.boil_at_ms),
    burner_off_at: iso(cycle.burner_off_at_ms),
    poured_at: iso(cycle.pour_at_ms),
    // True when the timer was started by a tap on the page, not by the kettle being lifted.
    poured_by_tap: cycle.pour_manual,
    timer_started_at: iso(cycle.brew_at_ms),
    press_due_at: iso(cycle.press_at_ms),
    pressed_at: iso(cycle.pressed_at_ms),
    ended_at: iso(cycle.ended_at_ms),
  };
}

function coffeeStatus(sensor: SensorJson): Record<string, unknown> {
  const now = sensor.now_ms;
  const mode = sensor.mode;
  const said: string[] = [];
  const stale = staleness(sensor);

  if (mode === null) {
    said.push('Coffee mode is off for this sensor, so no brew is being timed.');
  } else {
    if (mode.brews.length === 0) {
      said.push('No brew is being timed.');
    } else if (mode.brews.length === 1) {
      said.push(`One brew: ${brewSentence(mode.brews[0]!, now)}.`);
    } else {
      said.push(`${mode.brews.length} brews: ${mode.brews.map((brew, i) => `(${i + 1}) ${brewSentence(brew, now)}`).join('; ')}.`);
    }
    if (mode.water_pour) {
      said.push(`Hot water was poured at ${clock(mode.water_pour.at_ms)}, ${span(now - mode.water_pour.at_ms)} ago, and started no timer.`);
    }
    if (mode.kettle.state !== 'idle') said.push(kettleSentence(mode, now));
    const last = mode.last_cycle;
    if (mode.brews.length === 0 && last && last.pour_at_ms !== null) {
      said.push(
        `The last brew was poured at ${clock(last.pour_at_ms)}, ${span(now - last.pour_at_ms)} ago` +
          `${last.pressed_at_ms === null ? '' : `, and pressed at ${clock(last.pressed_at_ms)}`}.`,
      );
    }
  }
  // Brew timers run on the hub's clock and do not need the sensor; the kettle does.
  if (stale) said.push(`${stale} (Brew timers keep running without it.)`);

  return {
    summary: said.join(' '),
    sensor: sensorHead(sensor),
    as_of: localIso(now),
    online: sensor.online,
    mode: mode?.id ?? null,
    steep_seconds: mode?.steep_seconds ?? null,
    // The one to be pressed soonest first.
    brews: (mode?.brews ?? []).map((brew) => ({
      id: brew.id,
      // pouring: water going in. steeping: timer running. press: timer has run out.
      state: brew.state,
      // Negative once the timer has run out.
      seconds_to_press: brew.cycle.press_at_ms === null ? null : seconds(brew.cycle.press_at_ms - now),
      ...cycleTimes(brew.cycle),
    })),
    // A kettle lifted while a brew was already being timed: taken as hot water, no timer started.
    hot_water_pour: mode?.water_pour ? { at: localIso(mode.water_pour.at_ms), ago_s: seconds(now - mode.water_pour.at_ms) } : null,
    kettle: mode ? { state: mode.kettle.state, since: localIso(mode.kettle.since_ms) } : null,
    last_cycle: mode?.last_cycle ? cycleTimes(mode.last_cycle) : null,
  };
}

/** An event's details, with the times in them written as times. */
function eventDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    out[key] = key.endsWith('_at') && typeof value === 'number' ? localIso(value) : value;
  }
  return out;
}

// ------------------------------------------------------------ the server

const sensorArg = z
  .string()
  .optional()
  .describe('Which sensor, by id or name. Leave out when the hub has only one.');
const rangeArg = (fallback: string) =>
  z
    .string()
    .regex(/^\d+(\.\d+)?[smhd]$/, 'a number and a unit: 90m, 24h, 7d')
    .optional()
    .describe(`How far back from now (or from \`to\`): a number and s, m, h or d, such as 90m, 24h, 7d. Default ${fallback}.`);
const fromArg = z.string().optional().describe('Start time, ISO 8601, in place of `range`.');
const toArg = z.string().optional().describe('End time, ISO 8601. Default: now.');

interface SpanArgs {
  range?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

function spanQuery(args: SpanArgs, fallback: string): URLSearchParams {
  const query = new URLSearchParams();
  for (const [name, value] of [['from', args.from], ['to', args.to]] as const) {
    if (value === undefined) continue;
    if (Number.isNaN(Date.parse(value))) throw new HubError(`\`${name}\` is not a time I can read: give ISO 8601, such as 2026-12-07T09:00:00-08:00.`);
    // Sent as milliseconds, so that an offset's "+" cannot be lost on the way.
    query.set(name, String(Date.parse(value)));
  }
  if (args.from === undefined) query.set('range', args.range ?? fallback);
  return query;
}

/** JSON with one line for each thing at the top, and one for each event or row of a list. */
function tidy(answer: Record<string, unknown>): string {
  const lines = Object.entries(answer).map(([key, value]) =>
    Array.isArray(value) && value.length > 1
      ? `${JSON.stringify(key)}: [\n  ${value.map((item) => JSON.stringify(item)).join(',\n  ')}\n ]`
      : `${JSON.stringify(key)}: ${JSON.stringify(value)}`,
  );
  return `{\n ${lines.join(',\n ')}\n}`;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

export function buildMcpServer(hub: HubGet, version = '0.0.0'): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  /** The hub's answer to a GET, or a HubError saying what it said was wrong. */
  async function read<T>(path: string): Promise<T> {
    const answer = await hub(path);
    if (answer.status >= 200 && answer.status < 300) return answer.body as T;
    const said = (answer.body as { error?: unknown } | null)?.error;
    throw new HubError(typeof said === 'string' ? `The hub says: ${said}.` : `The hub answered ${answer.status} to ${path}.`);
  }

  async function pickSensor(wanted: string | undefined): Promise<SensorJson> {
    const sensors = await read<SensorJson[]>('/api/sensors');
    const known = sensors.map((sensor) => (sensor.name === sensor.id ? sensor.id : `${sensor.name} (${sensor.id})`)).join(', ');
    if (sensors.length === 0) throw new HubError('The hub has not heard from any sensor yet.');
    if (wanted === undefined) {
      if (sensors.length === 1) return sensors[0]!;
      throw new HubError(`The hub knows more than one sensor; say which with \`sensor\`: ${known}.`);
    }
    const key = wanted.trim().toLowerCase();
    const found = sensors.filter((sensor) => sensor.id.toLowerCase() === key || sensor.name.toLowerCase() === key);
    if (found.length === 1) return found[0]!;
    throw new HubError(`${found.length === 0 ? 'No' : 'More than one'} sensor is called "${wanted}". The hub knows: ${known}.`);
  }

  /** Runs a tool: its answer as JSON, or what went wrong in words. */
  async function answer(work: () => Promise<Record<string, unknown>>): Promise<ToolResult> {
    try {
      return { content: [{ type: 'text', text: tidy(await work()) }] };
    } catch (error) {
      if (!(error instanceof HubError)) throw error;
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
  }

  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    'stove_status',
    {
      title: 'Stove and kettle, now',
      description:
        'What the sensor above the stove sees right now: whether the burner under the kettle is lit, whether the kettle is ' +
        'heating, boiling or off the heat, when it is expected to boil, and the temperatures. Use it to answer "is the stove ' +
        'on?" or "has the kettle boiled?". Worked out from the kettle\'s temperature, for that one burner only; check `online`.',
      inputSchema: z.object({ sensor: sensorArg }),
      annotations: readOnly,
    },
    ({ sensor }) => answer(async () => stoveStatus(await pickSensor(sensor))),
  );

  server.registerTool(
    'coffee_status',
    {
      title: 'Coffee brew timers, now',
      description:
        'The brews being timed: for each, when the water went in, when it is to be pressed and how many seconds are left ' +
        '(negative once the timer has run out). Also a pour of hot water that started no timer, and the times of the last ' +
        'finished cycle. Use it to answer "how long until I press the coffee?".',
      inputSchema: z.object({ sensor: sensorArg }),
      annotations: readOnly,
    },
    ({ sensor }) => answer(async () => coffeeStatus(await pickSensor(sensor))),
  );

  server.registerTool(
    'recent_events',
    {
      title: 'What happened at the stove',
      description:
        'What the hub saw and what was tapped on its page over a stretch of time, oldest first: heating (burner lit), boil, ' +
        'burner_off, kettle_lifted, kettle_back, pour, brew (timer started), press_due, pressed, and cycle (one line per ' +
        'finished kettle-to-press round, with all its times). `manual` is true for a tap on the page. Use it to answer ' +
        '"when did the kettle boil this morning?" or "did anyone make coffee today?".',
      inputSchema: z.object({ sensor: sensorArg, range: rangeArg('24h'), from: fromArg, to: toArg }),
      annotations: readOnly,
    },
    (args) =>
      answer(async () => {
        const sensor = await pickSensor(args.sensor);
        const query = spanQuery(args, '24h');
        const events = await read<EventJson[]>(`/api/sensors/${encodeURIComponent(sensor.id)}/events?${query}`);
        return {
          summary: events.length === 0 ? 'Nothing was seen in that time.' : `${events.length} events, from ${clock(events[0]!.time_ms)} to ${clock(events.at(-1)!.time_ms)}.`,
          sensor: sensorHead(sensor),
          as_of: localIso(sensor.now_ms),
          events: events.map((event) => ({ at: localIso(event.time_ms), type: event.type, manual: event.manual, detail: eventDetail(event.detail) })),
        };
      }),
  );

  server.registerTool(
    'history',
    {
      title: 'Temperature history',
      description:
        'Averaged temperatures over a stretch of time, as rows of [time, kettle mean, min, max, sensor-body mean, number of ' +
        'readings]. Stretches with no readings have no row. Use it to look at the shape of a boil or how fast something cooled.',
      inputSchema: z.object({
        sensor: sensorArg,
        range: rangeArg('1h'),
        from: fromArg,
        to: toArg,
        points: z.number().int().min(10).max(500).optional().describe('The most rows to return (10 to 500). Default 60.'),
      }),
      annotations: readOnly,
    },
    (args) =>
      answer(async () => {
        const sensor = await pickSensor(args.sensor);
        const query = spanQuery(args, '1h');
        query.set('sensor', sensor.id);
        query.set('points', String(args.points ?? 60));
        const history = await read<HistoryJson>(`/api/history?${query}`);
        const one = (value: number): number => Math.round(value * 100) / 100;
        return {
          summary:
            history.time_ms.length === 0
              ? 'There are no readings in that time.'
              : `${history.time_ms.length} rows, each the average over ${span(history.bucket_ms)}.`,
          sensor: sensorHead(sensor),
          from: localIso(history.from_ms),
          to: localIso(history.to_ms),
          row_covers_s: seconds(history.bucket_ms),
          columns: ['time', 'object_c', 'object_min_c', 'object_max_c', 'ambient_c', 'readings'],
          rows: history.time_ms.map((time, i) => [
            localIso(time),
            one(history.object_c.mean[i]!),
            one(history.object_c.min[i]!),
            one(history.object_c.max[i]!),
            one(history.ambient_c.mean[i]!),
            history.count[i]!,
          ]),
        };
      }),
  );

  return server;
}
