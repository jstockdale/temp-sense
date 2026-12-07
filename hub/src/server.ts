// The hub's HTTP side: the web page, a JSON API, a live event stream, a CSV
// export and a Prometheus endpoint. Everything is read-only.

import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import type { Ingest, SensorState } from './ingest.js';
import type { CoffeeCycle, CoffeeView, CommandTarget } from './modes/coffee.js';
import { MODES, type ModeManager, type SettingsPatch } from './modes/manager.js';
import type { SensorSettings, Store } from './store.js';
import type { DeviceControl, DeviceLink, DeviceSettingsPatch, Reading } from './types.js';

export interface ServerDeps {
  ingest: Ingest;
  store: Store;
  modes: ModeManager;
  /** How settings kept on the sensors themselves are changed; absent if the hub has no way. */
  device?: DeviceControl | null;
  webDir: string | null;
  now?: () => number;
}

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "90m" -> 5400000. Returns null for anything that is not a number and a unit. */
export function parseDuration(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?)([smhd])$/.exec(text.trim());
  if (!match) return null;
  const ms = Number(match[1]) * UNITS[match[2]!]!;
  return ms > 0 ? ms : null;
}

/** Accepts milliseconds since the epoch, or anything Date.parse understands. */
export function parseTime(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

const round = (value: number, places: number): number => Number(value.toFixed(places));

export function readingJson(reading: Reading): Record<string, unknown> {
  return {
    sensor_id: reading.sensorId,
    time: new Date(reading.time).toISOString(),
    time_ms: reading.time,
    object_c: reading.objectC,
    ambient_c: reading.ambientC,
    seq: reading.seq,
    source: reading.source,
    rssi: reading.rssi,
  };
}

function cycleJson(cycle: CoffeeCycle): Record<string, unknown> {
  return {
    heating_at_ms: cycle.heatingAt,
    // True when the sensor came on after the burner was lit and the lit time is worked out, not seen.
    heating_estimated: cycle.heatingEstimated,
    pressed_at_ms: cycle.pressedAt,
    boil_at_ms: cycle.boilAt,
    burner_off_at_ms: cycle.burnerOffAt,
    pour_at_ms: cycle.pourAt,
    // When the brew timer started: the end of the pour, or a tap on "Start brew timer".
    brew_at_ms: cycle.brewAt,
    pour_manual: cycle.pourManual,
    press_at_ms: cycle.pressAt,
    ended_at_ms: cycle.endedAt,
  };
}

/** A mode's state for clients. Times are milliseconds since the epoch on the hub's clock. */
export function modeJson(view: CoffeeView | null): Record<string, unknown> | null {
  if (!view) return null;
  return {
    id: view.mode,
    state: view.state,
    since_ms: view.since,
    boil_eta_ms: view.boilEta === null ? null : Math.round(view.boilEta),
    progress: view.progress === null ? null : round(view.progress, 3),
    // True while heating once the reading is well past this kettle's usual boil level and still climbing.
    level_passed: view.levelPassed,
    // "level" or "time": what the estimate goes by (see README, Coffee mode). Null with no estimate.
    eta_basis: view.etaBasis,
    // True once the reading has climbed far faster than with water in the kettle: probably empty.
    too_fast: view.tooFast,
    coming_to_boil: view.comingToBoil,
    // "quicker" or "slower": the estimate is a minute or more off this kettle's usual time. Null otherwise.
    pace: view.pace,
    usual_boil_ms: view.usualBoilMs,
    confirmed: view.confirmed,
    kettle_away: view.kettleAway,
    steep_seconds: view.steepSeconds,
    plateau_c: view.plateauC,
    cycle: cycleJson(view.cycle),
    last_cycle: view.lastCycle ? cycleJson(view.lastCycle) : null,
    // The kettle by itself: it can be heating again while a brew is being timed, and then
    // `state` above is the brew's. The estimates above (boil_eta_ms and so on) are the kettle's.
    kettle: {
      state: view.kettle.state,
      since_ms: view.kettle.since,
      heating_at_ms: view.kettle.heatingAt,
      heating_estimated: view.kettle.heatingEstimated,
      boil_at_ms: view.kettle.boilAt,
      burner_off_at_ms: view.kettle.burnerOffAt,
      // True when it was lit while a brew was being timed: lifting it starts no brew timer.
      for_water: view.kettle.forWater,
    },
    // Every brew being timed, in the order poured. `state`, `since_ms` and `cycle` above are the first one's.
    brews: view.brews.map((brew) => ({ id: brew.id, state: brew.state, since_ms: brew.since, cycle: cycleJson(brew.cycle) })),
    // The last pour taken as hot water, while the command "brew_pour" can still make it a brew.
    water_pour: view.waterPour ? { id: view.waterPour.id, at_ms: view.waterPour.at } : null,
  };
}

export interface SensorExtras {
  settings: SensorSettings;
  mode: CoffeeView | null;
  /** How the hub can change this sensor's own settings right now, if it can. */
  link?: DeviceLink | null;
}

/**
 * Checks a request to change a sensor's own settings. The sensor checks again;
 * this is so a mistake gets a clear answer without a round trip. Throws an
 * Error whose message can be shown to a person.
 */
export function devicePatch(body: Record<string, unknown>): DeviceSettingsPatch {
  const patch: DeviceSettingsPatch = {};
  if ('period_ms' in body) {
    const ms = body.period_ms;
    if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 1000 || ms > 300_000) {
      throw new Error('the reading interval must be from 1 second to 5 minutes');
    }
    patch.periodMs = ms;
  }
  if ('power_save' in body) {
    if (typeof body.power_save !== 'boolean') throw new Error('power_save must be true or false');
    patch.powerSave = body.power_save;
  }
  if ('device_name' in body) {
    const name = body.device_name;
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]([A-Za-z0-9 ._-]{0,11}[A-Za-z0-9._-])?$/.test(name)) {
      throw new Error('the broadcast name must be 1 to 13 letters, digits, spaces, or - _ . and not start or end with a space');
    }
    patch.name = name;
  }
  if (Object.keys(patch).length === 0) throw new Error('nothing to change: give period_ms, power_save or device_name');
  return patch;
}

export function sensorJson(sensor: SensorState, online: boolean, now: number, extras?: SensorExtras): Record<string, unknown> {
  const heard: Record<string, string> = {};
  for (const [source, at] of Object.entries(sensor.heard)) heard[source] = new Date(at).toISOString();
  return {
    id: sensor.id,
    // The name chosen on the page, else the one the sensor broadcasts.
    name: extras?.settings.name ?? sensor.name ?? sensor.id,
    device_name: sensor.name,
    location: extras?.settings.location ?? null,
    watching: extras?.settings.watching ?? null,
    mode: modeJson(extras?.mode ?? null),
    online,
    age_s: sensor.latest ? round((now - sensor.latest.time) / 1000, 1) : null,
    latest: sensor.latest ? readingJson(sensor.latest) : null,
    rssi: sensor.rssi,
    heard,
    fault: sensor.fault ? { error: sensor.fault.error, time: new Date(sensor.fault.time).toISOString() } : null,
    firmware: sensor.firmware,
    period_ms: sensor.periodMs,
    // The time between readings as the hub has seen it, for sensors that have not said.
    observed_ms: sensor.observedMs,
    power_save: sensor.powerSave,
    // Why and when the sensor last restarted, when it has said (over USB).
    reset_reason: sensor.resetReason,
    booted_at: sensor.bootedAt === null ? null : new Date(sensor.bootedAt).toISOString(),
    // How complete the last ten minutes are: readings held against readings the sensor took.
    delivery: sensor.delivery
      ? {
          window_s: sensor.delivery.windowS,
          expected: sensor.delivery.expected,
          received: sensor.delivery.received,
          filled: sensor.delivery.filled,
          percent: round((100 * sensor.delivery.received) / sensor.delivery.expected, 1),
        }
      : null,
    // "usb" or "bluetooth" when the hub can change the sensor's own settings right now, else null.
    settable: extras?.link ?? null,
    emissivity: sensor.emissivity,
    first_seen: new Date(sensor.firstSeen).toISOString(),
    // The hub's clock when this was written, so a page can count down
    // correctly even if its own clock is off.
    now_ms: now,
  };
}

type Query = Record<string, string | undefined>;

export function buildServer(deps: ServerDeps): FastifyInstance {
  const { ingest, store, modes } = deps;
  const now = deps.now ?? Date.now;
  // On close, drop connections that are still open. The live event stream to
  // each open page never finishes by itself, and without this a shutdown
  // waits for every page to be closed (measured: systemd gave up after 90 s).
  const app = Fastify({ logger: false, forceCloseConnections: true });
  const streams = new Set<ServerResponse>();

  // Any page on the network may read the API from a browser.
  app.addHook('onSend', async (request, reply) => {
    if (request.url.startsWith('/api/') || request.url === '/metrics') {
      reply.header('access-control-allow-origin', '*');
    }
  });

  const full = (sensor: SensorState, at: number): Record<string, unknown> =>
    sensorJson(sensor, ingest.isOnline(sensor, at), at, {
      settings: modes.settings(sensor.id),
      mode: modes.view(sensor.id, at),
      link: deps.device?.link(sensor.id) ?? null,
    });

  /** The sensor a request means: the one named, or the only one there is. */
  function pickSensor(query: Query, reply: FastifyReply): SensorState | null {
    const sensors = ingest.sensors();
    if (query.sensor) {
      const sensor = ingest.sensor(query.sensor.toUpperCase());
      if (!sensor) void reply.code(404).send({ error: `no sensor with id ${query.sensor}` });
      return sensor;
    }
    if (sensors.length === 1) return sensors[0]!;
    if (sensors.length === 0) {
      void reply.code(404).send({ error: 'no sensor has reported yet' });
    } else {
      void reply.code(400).send({
        error: 'more than one sensor is known; add ?sensor=<id>',
        sensors: sensors.map((sensor) => sensor.id),
      });
    }
    return null;
  }

  /** Reads ?range=24h, or ?from= and ?to=. Returns null after sending a 400. */
  function pickSpan(query: Query, reply: FastifyReply, fallback: string): { from: number; to: number } | null {
    const to = query.to ? parseTime(query.to) : now();
    if (to === null) {
      void reply.code(400).send({ error: 'to must be milliseconds since 1970 or an ISO 8601 time' });
      return null;
    }
    let from: number | null;
    if (query.from) {
      from = parseTime(query.from);
    } else {
      const span = parseDuration(query.range ?? fallback);
      from = span === null ? null : to - span;
    }
    if (from === null || from >= to) {
      void reply.code(400).send({ error: 'give range (such as 90m, 24h, 7d) or from and to, with from before to' });
      return null;
    }
    return { from, to };
  }

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/api/sensors', async () => {
    const at = now();
    return ingest.sensors().map((sensor) => full(sensor, at));
  });

  // The newest reading as one flat object: the easy thing to poll.
  app.get('/api/current', async (request, reply) => {
    const sensor = pickSensor(request.query as Query, reply);
    if (!sensor) return reply;
    const at = now();
    const latest = sensor.latest;
    const settings = modes.settings(sensor.id);
    const mode = modes.view(sensor.id, at);
    const pressAt = mode?.cycle.pressAt ?? null;
    return {
      sensor_id: sensor.id,
      name: settings.name ?? sensor.name ?? sensor.id,
      location: settings.location,
      watching: settings.watching,
      mode: mode?.mode ?? null,
      mode_state: mode?.state ?? null,
      // Seconds until the steep timer runs out; negative once it has.
      seconds_to_press: mode && pressAt !== null && (mode.state === 'pouring' || mode.state === 'steeping' || mode.state === 'press')
        ? Math.round((pressAt - at) / 1000)
        : null,
      online: ingest.isOnline(sensor, at),
      age_s: latest ? round((at - latest.time) / 1000, 1) : null,
      time: latest ? new Date(latest.time).toISOString() : null,
      object_c: latest?.objectC ?? null,
      ambient_c: latest?.ambientC ?? null,
      source: latest?.source ?? null,
      rssi: sensor.rssi,
      fault: sensor.fault?.error ?? null,
    };
  });

  app.get('/api/modes', async () => MODES);

  // The two routes that change something. They only accept JSON, which a web
  // page on another site cannot send here without the browser asking first,
  // and that request is not answered.
  const jsonOnly = (request: { headers: Record<string, unknown> }, reply: FastifyReply): boolean => {
    if (String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return true;
    void reply.code(415).send({ error: 'send JSON with Content-Type: application/json' });
    return false;
  };

  app.put('/api/sensors/:id/settings', async (request, reply) => {
    if (!jsonOnly(request, reply)) return reply;
    const id = (request.params as { id: string }).id.toUpperCase();
    const sensor = ingest.sensor(id);
    if (!sensor) return reply.code(404).send({ error: `no sensor with id ${id}` });
    const body = (request.body ?? {}) as Record<string, unknown>;
    const patch: SettingsPatch = {};
    for (const key of ['name', 'location', 'watching', 'mode'] as const) {
      if (key in body) patch[key] = body[key] as string | null;
    }
    if ('steep_seconds' in body) patch.steepSeconds = Number(body.steep_seconds);
    try {
      modes.update(id, patch);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
    return full(ingest.sensor(id)!, now());
  });

  // Settings kept on the sensor itself: how often it reads, power saving, the
  // name it broadcasts. Only possible while the hub has a way to reach it.
  app.put('/api/sensors/:id/device', async (request, reply) => {
    if (!jsonOnly(request, reply)) return reply;
    const id = (request.params as { id: string }).id.toUpperCase();
    if (!ingest.sensor(id)) return reply.code(404).send({ error: `no sensor with id ${id}` });
    let patch: DeviceSettingsPatch;
    try {
      patch = devicePatch((request.body ?? {}) as Record<string, unknown>);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
    if (!deps.device?.link(id)) {
      return reply.code(409).send({ error: "plug the sensor into the hub's USB port to change its own settings" });
    }
    try {
      await deps.device.apply(id, patch);
    } catch (error) {
      return reply.code(502).send({ error: (error as Error).message });
    }
    return full(ingest.sensor(id)!, now());
  });

  app.post('/api/sensors/:id/command', async (request, reply) => {
    if (!jsonOnly(request, reply)) return reply;
    const id = (request.params as { id: string }).id.toUpperCase();
    const sensor = ingest.sensor(id);
    if (!sensor) return reply.code(404).send({ error: `no sensor with id ${id}` });
    const body = (request.body ?? {}) as { action?: unknown; brew?: unknown; target?: unknown };
    const action = body.action;
    if (action !== 'pour' && action !== 'pressed' && action !== 'done' && action !== 'reset' && action !== 'brew_pour') {
      return reply.code(400).send({ error: 'action must be "pour", "pressed", "done", "reset" or "brew_pour"' });
    }
    // What it is done to, where there is more than one thing on the page: a
    // brew by its id (mode.brews[].id, or mode.water_pour.id for "brew_pour"),
    // or the kettle. Left out, it is the first brew, or for "reset" everything.
    let target: CommandTarget | undefined;
    if (body.brew !== undefined) {
      if (typeof body.brew !== 'number' || !Number.isSafeInteger(body.brew)) {
        return reply.code(400).send({ error: 'brew must be the id of a brew, a whole number' });
      }
      target = body.brew;
    } else if (body.target !== undefined) {
      if (body.target !== 'kettle') return reply.code(400).send({ error: 'target, if given, must be "kettle"' });
      target = 'kettle';
    }
    if (!modes.command(id, action, target)) return reply.code(409).send({ error: 'this sensor has no mode switched on' });
    return full(sensor, now());
  });

  app.get('/api/sensors/:id/events', async (request, reply) => {
    const id = (request.params as { id: string }).id.toUpperCase();
    if (!ingest.sensor(id)) return reply.code(404).send({ error: `no sensor with id ${id}` });
    const span = pickSpan(request.query as Query, reply, '24h');
    if (!span) return reply;
    return store.events(id, span.from, span.to).map((event) => ({
      time: new Date(event.time).toISOString(),
      time_ms: event.time,
      type: event.type,
      manual: event.manual,
      detail: event.detail,
    }));
  });

  app.get('/api/history', async (request, reply) => {
    const query = request.query as Query;
    const sensor = pickSensor(query, reply);
    if (!sensor) return reply;
    const span = pickSpan(query, reply, '24h');
    if (!span) return reply;
    const points = Math.min(5000, Math.max(10, Math.floor(Number(query.points ?? 600)) || 600));
    const history = store.history(sensor.id, span.from, span.to, points, now());
    return {
      sensor_id: sensor.id,
      from: new Date(span.from).toISOString(),
      to: new Date(span.to).toISOString(),
      from_ms: span.from,
      to_ms: span.to,
      bucket_ms: history.bucketMs,
      resolution: history.resolution,
      time_ms: history.time,
      count: history.count,
      object_c: {
        mean: history.object.mean.map((value) => round(value, 3)),
        min: history.object.min,
        max: history.object.max,
      },
      ambient_c: {
        mean: history.ambient.mean.map((value) => round(value, 3)),
        min: history.ambient.min,
        max: history.ambient.max,
      },
    };
  });

  app.get('/api/export.csv', async (request, reply) => {
    const query = request.query as Query;
    const sensor = pickSensor(query, reply);
    if (!sensor) return reply;
    const span = pickSpan(query, reply, '24h');
    if (!span) return reply;
    const lines = ['time,sensor_id,object_c,ambient_c,seq,source,rssi'];
    for (const r of store.readings(sensor.id, span.from, span.to)) {
      lines.push(
        [new Date(r.time).toISOString(), r.sensorId, r.objectC, r.ambientC, r.seq, r.source, r.rssi ?? ''].join(','),
      );
    }
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="temp-sense-${sensor.id.replaceAll(':', '')}.csv"`)
      .send(lines.join('\n') + '\n');
  });

  // Server-sent events: a `sensor` event per known sensor on connect, then a
  // `reading` for each new reading and a `sensor` whenever a sensor's state changes.
  app.get('/api/stream', (request, reply) => {
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    });
    const at = now();
    for (const sensor of ingest.sensors()) {
      response.write(`event: sensor\ndata: ${JSON.stringify(full(sensor, at))}\n\n`);
    }
    streams.add(response);
    request.raw.on('close', () => streams.delete(response));
  });

  function broadcast(event: string, data: unknown): void {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const response of streams) response.write(frame);
  }
  const onReading = (reading: Reading): void => broadcast('reading', readingJson(reading));
  const onSensor = (sensor: SensorState): void => broadcast('sensor', full(sensor, now()));
  // A mode changed with no reading behind it: a timer ran out, a button, a setting.
  const onModeChange = (sensorId: string): void => {
    const sensor = ingest.sensor(sensorId);
    if (sensor) broadcast('sensor', full(sensor, now()));
  };
  modes.on('change', onModeChange);
  ingest.on('reading', onReading);
  ingest.on('sensor', onSensor);
  // Nothing happens when a sensor goes quiet, so look for that on a timer and
  // tell listeners when a sensor's online state flips.
  const wasOnline = new Map<string, boolean>();
  const onlineCheck = setInterval(() => {
    const at = now();
    for (const sensor of ingest.sensors()) {
      const online = ingest.isOnline(sensor, at);
      if (wasOnline.has(sensor.id) && wasOnline.get(sensor.id) !== online) {
        broadcast('sensor', full(sensor, at));
      }
      wasOnline.set(sensor.id, online);
    }
  }, 2_000);
  onlineCheck.unref();
  // A comment line now and then keeps idle connections from being dropped.
  const keepAlive = setInterval(() => {
    for (const response of streams) response.write(': keep-alive\n\n');
  }, 25_000);
  keepAlive.unref();

  app.addHook('onClose', async () => {
    clearInterval(keepAlive);
    clearInterval(onlineCheck);
    ingest.off('reading', onReading);
    ingest.off('sensor', onSensor);
    modes.off('change', onModeChange);
    for (const response of streams) response.end();
    streams.clear();
  });

  app.get('/metrics', async (_request, reply) => {
    const at = now();
    const label = (sensor: SensorState): string =>
      `{sensor="${sensor.id}",name="${(sensor.name ?? sensor.id).replace(/["\\\n]/g, '_')}"}`;
    const sensors = ingest.sensors();
    const out: string[] = [];
    const gauge = (name: string, help: string, rows: [SensorState, number][]): void => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
      for (const [sensor, value] of rows) out.push(`${name}${label(sensor)} ${value}`);
    };
    // Temperatures are only exported while the sensor is reporting, so that a
    // dead sensor shows up as missing data instead of a flat line.
    const live = sensors.filter((sensor) => ingest.isOnline(sensor, at) && sensor.latest);
    gauge('temp_sense_online', '1 if the sensor has reported recently, else 0.',
      sensors.map((sensor) => [sensor, ingest.isOnline(sensor, at) ? 1 : 0]));
    gauge('temp_sense_object_celsius', 'Temperature of the object in view.',
      live.map((sensor) => [sensor, sensor.latest!.objectC]));
    gauge('temp_sense_ambient_celsius', 'Temperature of the sensor itself.',
      live.map((sensor) => [sensor, sensor.latest!.ambientC]));
    gauge('temp_sense_last_reading_timestamp_seconds', 'When the newest reading arrived.',
      sensors.filter((sensor) => sensor.latest).map((sensor) => [sensor, Math.floor(sensor.latest!.time / 1000)]));
    const measured = sensors.filter((sensor) => sensor.delivery);
    gauge('temp_sense_delivery_ratio', 'Share of the readings taken in the last ten minutes that the hub has, 0 to 1.',
      measured.map((sensor) => [sensor, round(sensor.delivery!.received / sensor.delivery!.expected, 4)]));
    gauge('temp_sense_delivery_filled_ratio', 'Share of those readings that were recovered from a later broadcast, 0 to 1.',
      measured.map((sensor) => [sensor, round(sensor.delivery!.filled / sensor.delivery!.received, 4)]));
    return reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8').send(out.join('\n') + '\n');
  });

  if (deps.webDir && fs.existsSync(deps.webDir)) {
    void app.register(fastifyStatic, { root: deps.webDir });
  } else {
    app.get('/', async (_request, reply) =>
      reply
        .type('text/plain; charset=utf-8')
        .send('temp-sense hub is running, but the web page has not been built. Run: npm run build\n'),
    );
  }

  return app;
}
