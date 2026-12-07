// The MCP server, asked what an assistant would ask, against a hub that has
// been fed a real recording: the morning of 2026-12-06 (kettle-gas-8.csv),
// with coffee made and the kettle then put back on for more hot water.
//
//   18:26:20  burner lit              18:36:58  burner lit again, for hot water
//   18:32:26  boil                    18:38:06  first brew to be pressed
//   18:32:44  burner off              18:40:51  kettle lifted again: hot water
//   18:34:29  kettle lifted, coffee   18:49:58  the recording ends

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, describe, expect, it } from 'vitest';
import { Ingest } from '../hub/src/ingest.js';
import { ModeManager } from '../hub/src/modes/manager.js';
import { buildServer } from '../hub/src/server.js';
import { Store } from '../hub/src/store.js';
import { HubError, httpHub, type HubGet, type SensorJson } from '../mcp/src/hub.js';
import { buildMcpServer, localIso, span } from '../mcp/src/server.js';

const SENSOR = 'DF:97:10:AE:5E:42';
const SECOND = 1000;
const at = (hms: string): number => Date.parse(`2026-12-06T${hms}Z`);

const recording = fs
  .readFileSync(path.join(import.meta.dirname, 'fixtures/kettle-gas-8.csv'), 'utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((line) => {
    const [time, value, ambient] = line.split(',').map(Number);
    return { time: time!, value: value!, ambient: ambient! };
  });

const closers: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** A hub holding the recording up to `now`, with Coffee mode on unless told otherwise. */
function hubAt(now: number, coffee = true) {
  const store = new Store(':memory:', 30);
  store.insertAll(
    recording
      .filter((sample) => sample.time <= now)
      .map((sample, i) => ({
        sensorId: SENSOR, seq: i, objectC: sample.value, ambientC: sample.ambient, source: 'ble' as const, rssi: -55, time: sample.time,
      })),
  );
  const ingest = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
  const modes = new ModeManager(store, ingest, () => now);
  modes.start();
  if (coffee) modes.update(SENSOR, { name: 'Stove', mode: 'coffee' });
  const app = buildServer({ ingest, store, modes, webDir: null, now: () => now });
  closers.push(() => modes.stop(), () => app.close());
  return { app, store };
}

interface Asked {
  ok: boolean;
  text: string;
  /** The answer as JSON; only there when `ok`. */
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** An MCP client joined to the server, which reads the hub through `get`. */
async function assistant(get: HubGet) {
  const server = buildMcpServer(get, '1.2.3');
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(near);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(far);
  closers.push(() => client.close());
  return {
    client,
    async ask(name: string, args: Record<string, unknown> = {}): Promise<Asked> {
      const result = await client.callTool({ name, arguments: args });
      const block = result.content[0];
      const text = block?.type === 'text' ? block.text : '';
      const ok = result.isError !== true;
      return { ok, text, json: ok ? JSON.parse(text) : null };
    },
  };
}

/** The assistant with a hub at `now` behind it, and a list of everything it fetched from that hub. */
async function asking(now: number, coffee = true) {
  const { app, store } = hubAt(now, coffee);
  const fetched: string[] = [];
  const get: HubGet = async (url) => {
    fetched.push(url);
    const response = await app.inject({ method: 'GET', url });
    return { status: response.statusCode, body: response.json() };
  };
  return { ...(await assistant(get)), fetched, store };
}

/** How far a time the server wrote is from the moment it should be, in seconds. */
const off = (written: string, hms: string): number => Math.abs(Date.parse(written) - at(hms)) / SECOND;

describe('the MCP server', () => {
  it('offers four tools, all marked as only reading', async () => {
    const { client } = await asking(at('18:24:00'));
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(['coffee_status', 'history', 'recent_events', 'stove_status']);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool.description!.length).toBeGreaterThan(80);
    }
    expect(client.getServerVersion()).toMatchObject({ name: 'temp-sense', version: '1.2.3' });
  });

  it('says nothing is lit before the burner is', async () => {
    const { ask } = await asking(at('18:24:00'));
    const stove = await ask('stove_status');
    expect(stove.json.kettle).toMatchObject({ state: 'idle', burner_lit: false, off_the_stove: false });
    expect(stove.json.summary).toMatch(/^No burner is lit under the kettle, as far as the sensor can tell\. The kettle reads 24\.\d °C/);
    expect(stove.json).toMatchObject({ online: true, mode: 'coffee', brews_being_timed: 0, sensor: { id: SENSOR, name: 'Stove' } });
    expect(off(stove.json.as_of, '18:24:00')).toBe(0);
    expect((await ask('coffee_status')).json).toMatchObject({ summary: 'No brew is being timed.', brews: [], hot_water_pour: null, steep_seconds: 210 });
  });

  it('does not call a warming a burner until the hub has settled it', async () => {
    const { ask } = await asking(at('18:27:00'));
    const stove = await ask('stove_status');
    expect(stove.json.kettle).toMatchObject({ state: 'heating', burner_lit: null });
    expect(stove.json.summary).toMatch(/^Something began warming in front of the sensor \d+ s ago\. It may be the burner being lit/);
  });

  it('says the burner is lit, and since when', async () => {
    const { ask } = await asking(at('18:31:00'));
    const stove = await ask('stove_status');
    expect(stove.json.kettle).toMatchObject({ state: 'heating', burner_lit: true, boil_at: null, burner_off_at: null, probably_empty: false });
    expect(off(stove.json.kettle.lit_at, '18:26:20')).toBeLessThanOrEqual(15);
    expect(stove.json.summary).toMatch(/^The burner is lit under the kettle: since \d\d:\d\d:\d\d, 4 min \d+ s ago\./);
  });

  it('says the burner is off once it is, and that the kettle has not been poured', async () => {
    const { ask } = await asking(at('18:33:30'));
    const stove = await ask('stove_status');
    expect(stove.json.kettle).toMatchObject({ state: 'resting', burner_lit: false });
    expect(off(stove.json.kettle.boil_at, '18:32:26')).toBeLessThanOrEqual(15);
    expect(off(stove.json.kettle.burner_off_at, '18:32:44')).toBeLessThanOrEqual(5);
    expect(stove.json.summary).toMatch(/^The burner was turned off at \d\d:\d\d:\d\d, 4\d s ago\. The kettle has not been poured\./);
  });

  it('does not claim to know about the burner while the kettle is lifted off it', async () => {
    const { ask } = await asking(at('18:34:40'));
    const stove = await ask('stove_status');
    expect(stove.json.kettle).toMatchObject({ state: 'idle', burner_lit: null, off_the_stove: true });
    expect(stove.json.summary).toMatch(/^The kettle is off the stove, so the sensor cannot tell whether the burner is lit\./);
    expect(stove.json.summary).toMatch(/With the kettle away the sensor reads \d\d\.\d °C, which is not the kettle/);
  });

  it('gives the time left on a brew', async () => {
    const { ask } = await asking(at('18:36:00'));
    const coffee = await ask('coffee_status');
    expect(coffee.json.brews).toHaveLength(1);
    const brew = coffee.json.brews[0];
    expect(brew.state).toBe('steeping');
    expect(off(brew.poured_at, '18:34:29')).toBeLessThanOrEqual(2);
    // The timer is the pour plus 3 min 30 s; the recorded press time was 18:38:06.
    expect(off(brew.press_due_at, '18:38:06')).toBeLessThanOrEqual(1);
    expect(Math.abs(brew.seconds_to_press - 126)).toBeLessThanOrEqual(1);
    expect(coffee.json.summary).toMatch(/^One brew: steeping, to be pressed in 2 min \d+ s, at \d\d:\d\d:\d\d\.$/);
    expect((await ask('stove_status')).json).toMatchObject({ brews_being_timed: 1, kettle: { state: 'idle', burner_lit: false } });
  });

  it('tells a brew that is waiting to be pressed from the kettle heating again beside it', async () => {
    const { ask } = await asking(at('18:39:30'));
    const coffee = await ask('coffee_status');
    expect(coffee.json.brews[0]).toMatchObject({ state: 'press' });
    expect(Math.abs(coffee.json.brews[0].seconds_to_press + 84)).toBeLessThanOrEqual(1);
    expect(coffee.json.summary).toMatch(/^One brew: to be pressed now: its timer ran out 1 min 2\d s ago\. The burner is lit under the kettle/);
    const stove = await ask('stove_status');
    expect(stove.json.kettle).toMatchObject({ state: 'heating', burner_lit: true, for_hot_water: true });
    expect(off(stove.json.kettle.lit_at, '18:36:58')).toBeLessThanOrEqual(15);
    expect(stove.json.summary).toContain('taken to be for more hot water');
    expect(stove.json.summary).toContain('A brew is being timed (see coffee_status).');
  });

  it('reports a pour of hot water as that, not as a second brew', async () => {
    const { ask } = await asking(at('18:41:20'));
    const coffee = await ask('coffee_status');
    expect(coffee.json.brews).toHaveLength(1);
    expect(off(coffee.json.hot_water_pour.at, '18:40:51')).toBeLessThanOrEqual(2);
    expect(coffee.json.summary).toMatch(/Hot water was poured at \d\d:\d\d:\d\d, 2\d s ago, and started no timer\./);
  });

  it('says first, and plainly, when the sensor has gone quiet', async () => {
    // 25 minutes after the last reading in the recording.
    const { ask } = await asking(at('19:15:00'));
    const stove = await ask('stove_status');
    expect(stove.json.online).toBe(false);
    expect(stove.json.summary).toMatch(/^The sensor has not been heard for 25 min \d+ s \(last at \d\d:\d\d:\d\d\), so this is how things stood then, not how they are now\./);
    expect(stove.json.reading.age_s).toBeGreaterThan(1500);
    const coffee = await ask('coffee_status');
    expect(coffee.json.summary).toMatch(/^No brew is being timed\. The last brew was poured at .* The sensor has not been heard for 25 min/);
    expect(off(coffee.json.last_cycle.poured_at, '18:34:29')).toBeLessThanOrEqual(2);
  });

  it('gives only the temperatures for a sensor with no mode', async () => {
    const { ask } = await asking(at('18:31:00'), false);
    const stove = await ask('stove_status');
    expect(stove.json).toMatchObject({ mode: null, kettle: null, brews_being_timed: 0 });
    expect(stove.json.summary).toMatch(/^Coffee mode is off for this sensor, so the hub is not working out whether a burner is lit/);
    expect(stove.json.reading.object_c).toBeGreaterThan(40);
    expect((await ask('coffee_status')).json).toMatchObject({ mode: null, brews: [], summary: 'Coffee mode is off for this sensor, so no brew is being timed.' });
  });

  it('lists what happened, with every time written as a time', async () => {
    const { ask } = await asking(at('18:49:58'));
    const all = await ask('recent_events', { range: '1h' });
    const types = all.json.events.map((event: { type: string }) => event.type);
    expect(types).toEqual([
      'heating', 'boil', 'burner_off', 'pour', 'brew', 'kettle_back', 'heating', 'press_due', 'boil', 'pour', 'kettle_back', 'cycle',
    ]);
    const first = all.json.events[0];
    expect(off(first.at, '18:26:20')).toBeLessThanOrEqual(15);
    expect(first).toMatchObject({ manual: false, detail: { from_c: expect.any(Number) } });
    expect(all.json.events[9].detail).toMatchObject({ water: true });
    // The line for a finished round carries its moments as times, not as numbers.
    const cycle = all.json.events.at(-1).detail;
    expect(cycle.how).toBe('timeout');
    expect(off(cycle.pour_at, '18:34:29')).toBeLessThanOrEqual(2);
    expect(off(cycle.press_at, '18:38:06')).toBeLessThanOrEqual(1);
    expect(all.json.summary).toMatch(/^12 events, from \d\d:\d\d:\d\d to \d\d:\d\d:\d\d\.$/);

    // A stretch given by its ends, with an offset from UTC in them.
    const some = await ask('recent_events', { from: '2026-12-06T19:32:00+01:00', to: '2026-12-06T18:35:00Z' });
    expect(some.json.events.map((event: { type: string }) => event.type)).toEqual(['boil', 'burner_off', 'pour', 'brew']);
    expect((await ask('recent_events', { range: '30s' })).json).toMatchObject({ events: [], summary: 'Nothing was seen in that time.' });
  });

  it('gives the temperatures over a stretch as rows', async () => {
    const { ask } = await asking(at('18:41:20'));
    const history = await ask('history', { range: '10m', points: 10 });
    expect(history.json.columns).toEqual(['time', 'object_c', 'object_min_c', 'object_max_c', 'ambient_c', 'readings']);
    expect(history.json.row_covers_s).toBe(60);
    expect(history.json.rows.length).toBeGreaterThanOrEqual(10);
    for (const [time, mean, min, max, ambient, count] of history.json.rows) {
      expect(Date.parse(time)).toBeGreaterThanOrEqual(at('18:31:00'));
      expect(min).toBeLessThanOrEqual(mean);
      expect(mean).toBeLessThanOrEqual(max);
      expect(ambient).toBeGreaterThan(30);
      expect(count).toBeGreaterThan(0);
    }
    // The minute the kettle was lifted for the coffee: the reading jumped.
    const lifted = history.json.rows.find((row: [string]) => off(row[0], '18:34:00') === 0);
    expect(lifted[3]).toBeGreaterThan(60);
    expect((await ask('history')).json.summary).toMatch(/^\d+ rows, each the average over 1 min\.$/);
  });

  it('takes a sensor by its id or its name, and says which there are when it is neither', async () => {
    const { ask } = await asking(at('18:31:00'));
    expect((await ask('stove_status', { sensor: 'stove' })).json.sensor.id).toBe(SENSOR);
    expect((await ask('stove_status', { sensor: SENSOR.toLowerCase() })).json.sensor.id).toBe(SENSOR);
    const wrong = await ask('stove_status', { sensor: 'Oven' });
    expect(wrong).toMatchObject({ ok: false, text: `No sensor is called "Oven". The hub knows: Stove (${SENSOR}).` });
  });

  it('answers a request it cannot meet in words, not with a failure', async () => {
    const { ask } = await asking(at('18:31:00'));
    expect(await ask('history', { range: 'a while' })).toMatchObject({ ok: false, text: expect.stringContaining('90m, 24h, 7d') });
    expect(await ask('history', { points: 5000 })).toMatchObject({ ok: false });
    expect(await ask('recent_events', { from: 'this morning' })).toMatchObject({ ok: false, text: expect.stringContaining('`from` is not a time I can read') });
    // What the hub refuses is passed on in its words.
    expect(await ask('recent_events', { from: '2026-12-06T19:00:00Z', to: '2026-12-06T18:00:00Z' })).toMatchObject({
      ok: false, text: expect.stringContaining('The hub says: give range'),
    });
  });

  it('says so when the hub cannot be reached, or knows no sensor', async () => {
    const down = await assistant(async () => {
      throw new HubError('The temp-sense hub at http://127.0.0.1:1 could not be reached, so nothing is known about the stove right now.');
    });
    for (const tool of ['stove_status', 'coffee_status', 'recent_events', 'history']) {
      expect(await down.ask(tool)).toMatchObject({ ok: false, text: expect.stringContaining('could not be reached') });
    }
    const empty = await assistant(async () => ({ status: 200, body: [] }));
    expect(await empty.ask('stove_status')).toMatchObject({ ok: false, text: 'The hub has not heard from any sensor yet.' });
  });

  it('only reads: every tool used, and nothing in the hub has changed', async () => {
    const { ask, fetched, store } = await asking(at('18:39:30'));
    const before = JSON.stringify([store.settings(SENSOR), store.events(SENSOR, 0, at('23:00:00'))]);
    for (const tool of ['stove_status', 'coffee_status', 'recent_events', 'history']) expect((await ask(tool)).ok).toBe(true);
    expect(JSON.stringify([store.settings(SENSOR), store.events(SENSOR, 0, at('23:00:00'))])).toBe(before);
    // The whole of what it asks the hub for.
    expect([...new Set(fetched.map((url) => url.split('?')[0]))].sort()).toEqual([
      '/api/history', '/api/sensors', `/api/sensors/${encodeURIComponent(SENSOR)}/events`,
    ]);
  });
});

// States the recording does not pass through (or passes through too briefly to
// stop at), made by taking what the hub really says while the kettle heats and
// changing it.
describe('the MCP server on states made up from a real answer', () => {
  const NOW = at('18:31:00');

  /** The hub's answer for the sensor at 18:31, heating and confirmed, with `change` applied to it. */
  async function made(change: (sensor: SensorJson) => void, others: (sensor: SensorJson) => SensorJson[] = () => []) {
    const { app } = hubAt(NOW);
    const sensor = (await app.inject('/api/sensors')).json()[0] as SensorJson;
    expect(sensor.mode).toMatchObject({ confirmed: true, kettle: { state: 'heating' } });
    change(sensor);
    return assistant(async () => ({ status: 200, body: [sensor, ...others(sensor)] }));
  }

  it('says the kettle is boiling and the burner still lit', async () => {
    const { ask } = await made((sensor) => {
      sensor.mode!.kettle.state = 'boiling';
      sensor.mode!.kettle.since_ms = NOW - 43 * SECOND;
      sensor.mode!.kettle.boil_at_ms = NOW - 43 * SECOND;
    });
    const stove = await ask('stove_status');
    expect(stove.json.kettle).toMatchObject({ state: 'boiling', burner_lit: true, for_s: 43, boil_in_s: null });
    expect(stove.json.summary).toMatch(/^The kettle is boiling and the burner is still lit: boiling since \d\d:\d\d:\d\d, 43 s ago\./);
  });

  it('says when the boil is expected, and "any moment" once that time has come', async () => {
    const soon = await made((sensor) => { sensor.mode!.boil_eta_ms = NOW + 95 * SECOND; });
    const stove = await soon.ask('stove_status');
    expect(stove.json.kettle.boil_in_s).toBe(95);
    expect(off(stove.json.kettle.boil_expected_at, '18:32:35')).toBe(0);
    expect(stove.json.summary).toMatch(/The boil is expected in about 1 min 35 s, at \d\d:\d\d:\d\d\./);

    const due = await made((sensor) => { sensor.mode!.boil_eta_ms = NOW - 10 * SECOND; });
    expect((await due.ask('stove_status')).json.summary).toContain('The boil is expected any moment.');

    const coming = await made((sensor) => { sensor.mode!.boil_eta_ms = NOW + 20 * SECOND; sensor.mode!.coming_to_boil = true; });
    const told = await coming.ask('stove_status');
    expect(told.json.kettle.coming_to_boil).toBe(true);
    expect(told.json.summary).toContain('It is coming to the boil.');
    expect(told.json.summary).not.toContain('expected');

    const none = await made((sensor) => { sensor.mode!.boil_eta_ms = null; });
    expect((await none.ask('stove_status')).json.summary).toContain('There is no estimate of the boil yet.');
  });

  it('says so when the kettle is probably empty, before anything about the boil', async () => {
    const { ask } = await made((sensor) => { sensor.mode!.too_fast = true; sensor.mode!.boil_eta_ms = NOW + 60 * SECOND; });
    const stove = await ask('stove_status');
    expect(stove.json.kettle).toMatchObject({ burner_lit: true, probably_empty: true });
    expect(stove.json.summary).toContain('climbing far faster than it does with water in the kettle: it is probably empty.');
    expect(stove.json.summary).not.toContain('The boil is expected');
  });

  it('says "about" for a lit time that was worked out and not seen', async () => {
    const { ask } = await made((sensor) => { sensor.mode!.kettle.heating_estimated = true; });
    const stove = await ask('stove_status');
    expect(stove.json.kettle.lit_at_estimated).toBe(true);
    expect(stove.json.summary).toMatch(/^The burner is lit under the kettle: since about \d\d:\d\d:\d\d,/);
  });

  it('says when the burner was turned off before the kettle boiled', async () => {
    const { ask } = await made((sensor) => {
      sensor.mode!.kettle.state = 'resting';
      sensor.mode!.kettle.since_ms = NOW - 20 * SECOND;
      sensor.mode!.kettle.burner_off_at_ms = NOW - 20 * SECOND;
    });
    const stove = await ask('stove_status');
    expect(stove.json.kettle).toMatchObject({ state: 'resting', burner_lit: false, boil_at: null });
    expect(stove.json.summary).toMatch(/^The burner was turned off at \d\d:\d\d:\d\d, 20 s ago, before the kettle was seen to boil\. The kettle has not been poured\./);
  });

  it('passes on a fault the sensor reports, and a sensor that has never sent a reading', async () => {
    const faulty = await made((sensor) => { sensor.fault = { error: 'no_ack', time: '2026-12-06T18:30:58.000Z' }; });
    const stove = await faulty.ask('stove_status');
    expect(stove.json.fault).toBe('no_ack');
    expect(stove.json.summary).toMatch(/^The sensor reports a fault \(no_ack\)\. The burner is lit/);

    const silent = await made((sensor) => { sensor.online = false; sensor.latest = null; sensor.age_s = null; sensor.mode = null; });
    const never = await silent.ask('stove_status');
    expect(never.json).toMatchObject({ online: false, reading: null, kettle: null });
    expect(never.json.summary).toMatch(/^The hub has never had a reading from this sensor\. Coffee mode is off/);
  });

  it('lists two brews, the one to be pressed soonest first, with the water still going into the other', async () => {
    const cycle = (pourAt: number, pressAt: number) => ({
      heating_at_ms: null, heating_estimated: false, boil_at_ms: null, burner_off_at_ms: null, pour_at_ms: pourAt,
      brew_at_ms: pourAt + 10 * SECOND, pour_manual: false, press_at_ms: pressAt, pressed_at_ms: null, ended_at_ms: null,
    });
    const { ask } = await made((sensor) => {
      sensor.mode!.brews = [
        { id: 1, state: 'steeping', since_ms: NOW - 150 * SECOND, cycle: cycle(NOW - 160 * SECOND, NOW + 60 * SECOND) },
        { id: 2, state: 'pouring', since_ms: NOW - 4 * SECOND, cycle: cycle(NOW - 4 * SECOND, NOW + 216 * SECOND) },
      ];
    });
    const coffee = await ask('coffee_status');
    expect(coffee.json.brews.map((brew: { id: number; state: string; seconds_to_press: number }) => [brew.id, brew.state, brew.seconds_to_press])).toEqual([
      [1, 'steeping', 60], [2, 'pouring', 216],
    ]);
    expect(coffee.json.summary).toMatch(
      /^2 brews: \(1\) steeping, to be pressed in 1 min, at \d\d:\d\d:\d\d; \(2\) water going in since \d\d:\d\d:\d\d, to be pressed at \d\d:\d\d:\d\d\. The burner is lit/,
    );
    expect((await ask('stove_status')).json.summary).toContain('2 brews are being timed (see coffee_status).');
  });

  it('asks which sensor is meant when the hub knows more than one', async () => {
    const { ask } = await made(() => {}, (first) => [
      { ...first, id: 'AA:BB:CC:DD:EE:01', name: 'Oven' },
      { ...first, id: 'AA:BB:CC:DD:EE:02', name: 'AA:BB:CC:DD:EE:02' },
      { ...first, id: 'AA:BB:CC:DD:EE:03', name: 'Oven' },
    ]);
    expect(await ask('stove_status')).toMatchObject({
      ok: false,
      text: `The hub knows more than one sensor; say which with \`sensor\`: Stove (${SENSOR}), Oven (AA:BB:CC:DD:EE:01), AA:BB:CC:DD:EE:02, Oven (AA:BB:CC:DD:EE:03).`,
    });
    expect((await ask('coffee_status', { sensor: 'Stove' })).json.sensor.id).toBe(SENSOR);
    expect((await ask('stove_status', { sensor: 'aa:bb:cc:dd:ee:02' })).json.sensor.id).toBe('AA:BB:CC:DD:EE:02');
    expect(await ask('stove_status', { sensor: 'Oven' })).toMatchObject({ ok: false, text: expect.stringContaining('More than one sensor is called "Oven"') });
  });

  it('says what the hub answered when that was not an answer', async () => {
    const { ask } = await assistant(async () => ({ status: 500, body: 'Internal Server Error' }));
    expect(await ask('stove_status')).toMatchObject({ ok: false, text: 'The hub answered 500 to /api/sensors.' });
  });
});

describe('how the MCP server reaches the hub', () => {
  /** A server on this machine that answers each request with `answer`, or never, if that returns nothing. */
  async function listening(answer: (response: http.ServerResponse, request: http.IncomingMessage) => void): Promise<string> {
    const server = http.createServer((request, response) => answer(response, request));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => { server.closeAllConnections(); server.close(); });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('asks with GET, and reads JSON, or text where the answer is not JSON', async () => {
    const asked: string[] = [];
    const url = await listening((response, request) => {
      asked.push(`${request.method} ${request.url}`);
      if (request.url === '/api/sensors') response.writeHead(200, { 'content-type': 'application/json' }).end('[{"id":"A"}]');
      else response.writeHead(503, { 'content-type': 'text/plain' }).end('starting');
    });
    const hub = httpHub(url);
    expect(await hub('/api/sensors')).toEqual({ status: 200, body: [{ id: 'A' }] });
    expect(await hub('/api/history?range=1h')).toEqual({ status: 503, body: 'starting' });
    expect(asked).toEqual(['GET /api/sensors', 'GET /api/history?range=1h']);
  });

  it('says in words that the hub could not be reached, or did not answer in time', async () => {
    // Port 9 on this machine: nothing listens there.
    await expect(httpHub('http://127.0.0.1:9')('/api/sensors')).rejects.toThrow(HubError);
    await expect(httpHub('http://127.0.0.1:9')('/api/sensors')).rejects.toThrow(
      /^The temp-sense hub at http:\/\/127\.0\.0\.1:9 could not be reached, so nothing is known about the stove right now\./,
    );
    const stuck = await listening(() => {});
    await expect(httpHub(stuck, 200)('/api/sensors')).rejects.toThrow(/did not answer within 0\.2 s, so nothing is known about the stove/);
  });
});

describe('the MCP server as a program', () => {
  it('stops at once, saying why, when given an address that is not one', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', path.join(import.meta.dirname, '../mcp/src/main.ts')], {
      env: { ...process.env, TEMP_SENSE_URL: 'the kitchen' },
      input: '',
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('TEMP_SENSE_URL is not a URL: "the kitchen"');
    expect(run.stdout).toBe('');
  }, 20_000);

  it('speaks over standard input and output, reading a hub over HTTP', async () => {
    const { app } = hubAt(at('18:36:00'));
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.join(import.meta.dirname, '../mcp/src/main.ts')],
      env: { ...(process.env as Record<string, string>), TEMP_SENSE_URL: address },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    closers.push(() => client.close());
    expect((await client.listTools()).tools).toHaveLength(4);
    const result = await client.callTool({ name: 'coffee_status', arguments: {} });
    const block = result.content[0];
    expect(JSON.parse(block?.type === 'text' ? block.text : '').summary).toMatch(/^One brew: steeping, to be pressed in 2 min/);
  }, 20_000);

  it('says the hub is not there when it is not', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.join(import.meta.dirname, '../mcp/src/main.ts')],
      // Port 9 on this machine: nothing listens there.
      env: { ...(process.env as Record<string, string>), TEMP_SENSE_URL: 'http://127.0.0.1:9' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    closers.push(() => client.close());
    const result = await client.callTool({ name: 'stove_status', arguments: {} });
    const block = result.content[0];
    expect(result.isError).toBe(true);
    expect(block?.type === 'text' ? block.text : '').toMatch(/^The temp-sense hub at http:\/\/127\.0\.0\.1:9 could not be reached, so nothing is known about the stove right now\./);
  }, 20_000);
});

describe('how the MCP server writes times', () => {
  it('writes a moment in local time with its offset, so that it reads back as the same moment', () => {
    for (const moment of [at('00:00:00'), at('18:34:29'), Date.parse('2026-06-21T12:00:00Z'), Date.parse('2026-03-08T10:30:15Z')]) {
      const written = localIso(moment);
      expect(written).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
      expect(Date.parse(written)).toBe(moment);
    }
  });

  it('writes a length of time the way it would be said', () => {
    expect([0, 43_000, 60_000, 200_400, 3_600_000, 4_330_000, 200_000_000].map(span)).toEqual([
      '0 s', '43 s', '1 min', '3 min 20 s', '1 h', '1 h 12 min', '2 days',
    ]);
  });
});
