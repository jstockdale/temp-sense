// The hub's HTTP side: the web page, a JSON API, a live event stream, a CSV
// export and a Prometheus endpoint. Everything is read-only.

import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import type { Ingest, SensorState } from './ingest.js';
import type { CoffeeCycle, CoffeeView } from './modes/coffee.js';
import { MODES, type ModeManager, type SettingsPatch } from './modes/manager.js';
import type { SensorSettings, Store } from './store.js';
import type { Reading } from './types.js';

export interface ServerDeps {
  ingest: Ingest;
  store: Store;
  modes: ModeManager;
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
    boil_at_ms: cycle.boilAt,
    burner_off_at_ms: cycle.burnerOffAt,
    pour_at_ms: cycle.pourAt,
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
    confirmed: view.confirmed,
    kettle_away: view.kettleAway,
    steep_seconds: view.steepSeconds,
    plateau_c: view.plateauC,
    cycle: cycleJson(view.cycle),
    last_cycle: view.lastCycle ? cycleJson(view.lastCycle) : null,
  };
}

export interface SensorExtras {
  settings: SensorSettings;
  mode: CoffeeView | null;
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
    sensorJson(sensor, ingest.isOnline(sensor, at), at, { settings: modes.settings(sensor.id), mode: modes.view(sensor.id, at) });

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
      seconds_to_press: mode && pressAt !== null && (mode.state === 'steeping' || mode.state === 'press')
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

  app.post('/api/sensors/:id/command', async (request, reply) => {
    if (!jsonOnly(request, reply)) return reply;
    const id = (request.params as { id: string }).id.toUpperCase();
    const sensor = ingest.sensor(id);
    if (!sensor) return reply.code(404).send({ error: `no sensor with id ${id}` });
    const action = (request.body as { action?: unknown } | undefined)?.action;
    if (action !== 'pour' && action !== 'done' && action !== 'reset') {
      return reply.code(400).send({ error: 'action must be "pour", "done" or "reset"' });
    }
    if (!modes.command(id, action)) return reply.code(409).send({ error: 'this sensor has no mode switched on' });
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
