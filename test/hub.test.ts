import { afterEach, describe, expect, it } from 'vitest';
import { parseBthome, parseTempSenseAdvert } from '../hub/src/bthome.js';
import { loadConfig } from '../hub/src/config.js';
import { Ingest } from '../hub/src/ingest.js';
import { ModeManager } from '../hub/src/modes/manager.js';
import { buildServer, devicePatch, parseDuration, parseTime } from '../hub/src/server.js';
import { addressFromPath, monitorProperties, usableRssi } from '../hub/src/sources/ble.js';
import { commandsFor, parseLine } from '../hub/src/sources/serial.js';
import { simulate, simulatedHistory, SIM_SENSOR_ID } from '../hub/src/sources/sim.js';
import { chooseBucket, Store } from '../hub/src/store.js';
import type { Reading } from '../hub/src/types.js';

const hex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text.replaceAll(' ', ''), 'hex'));

const SENSOR = 'DF:97:10:AE:5E:42';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

function reading(overrides: Partial<Reading> = {}): Reading {
  return { sensorId: SENSOR, seq: 1, objectC: 24.5, ambientC: 22.25, source: 'ble', rssi: -60, time: T0, ...overrides };
}

describe('BTHome decoding', () => {
  it('decodes the example from the format page', () => {
    // bthome.io/format: temperature 25.00 degC and humidity 50.55 %.
    const payload = parseBthome(hex('40 02C409 03BF13'));
    expect(payload).toEqual({
      packetId: null,
      temperatures: [25],
      other: [{ object: 'humidity', value: 50.55 }],
      complete: true,
    });
  });

  it('decodes what the firmware sends', () => {
    // Same bytes as firmware/test/test_native.cpp checks, minus the leading
    // service UUID (D2 FC), which BlueZ strips.
    expect(parseTempSenseAdvert(hex('40 0009 02C409 02BA08'))).toEqual({ packetId: 9, objectC: 25, ambientC: 22.34 });
    expect(parseTempSenseAdvert(hex('40 00FF 023FFD 02FFFF'))).toEqual({ packetId: 255, objectC: -7.05, ambientC: -0.01 });
  });

  it('decodes bytes captured from the real sensor', () => {
    // bluetoothctl info DF:97:10:AE:5E:42, 2026-12-02.
    expect(parseTempSenseAdvert(hex('40 00 05 02 69 09 02 0f 0a'))).toEqual({ packetId: 5, objectC: 24.09, ambientC: 25.75 });
  });

  it('ignores BTHome devices that are not temp-sense', () => {
    expect(parseTempSenseAdvert(hex('40 02C409 03BF13'))).toBeNull(); // thermometer with humidity
    expect(parseTempSenseAdvert(hex('40 0009 02C409'))).toBeNull(); // one temperature
    expect(parseTempSenseAdvert(hex('40 0009 02C409 02BA08 0161'))).toBeNull(); // plus a battery
    expect(parseTempSenseAdvert(hex('41 0009 02C409 02BA08'))).toBeNull(); // encrypted
    expect(parseTempSenseAdvert(hex('20 0009 02C409 02BA08'))).toBeNull(); // version 1
    expect(parseTempSenseAdvert(hex(''))).toBeNull();
  });

  it('stops at an unknown object or a truncated one', () => {
    expect(parseBthome(hex('40 0009 F0 0102'))?.complete).toBe(false);
    expect(parseBthome(hex('40 0009 02C4'))?.complete).toBe(false);
    expect(parseTempSenseAdvert(hex('40 0009 02C409 02BA'))).toBeNull();
  });
});

describe('USB line parsing', () => {
  it('reads the three kinds of line the firmware prints', () => {
    expect(parseLine('{"type":"reading","id":"DF:97:10:AE:5E:42","seq":3,"object_c":24.29,"ambient_c":25.79}\r')).toEqual({
      kind: 'reading',
      reading: { sensorId: SENSOR, seq: 3, objectC: 24.29, ambientC: 25.79 },
    });
    expect(
      parseLine('{"type":"info","id":"DF:97:10:AE:5E:42","name":"temp-sense","fw":"0.1.0","period_ms":5000,"sensor":"ok","emissivity":1.000}'),
    ).toEqual({
      kind: 'info',
      answer: false,
      info: { sensorId: SENSOR, name: 'temp-sense', firmware: '0.1.0', periodMs: 5000, emissivity: 1 },
    });
    expect(parseLine('{"type":"error","id":"DF:97:10:AE:5E:42","seq":9,"error":"no_ack"}')).toEqual({
      kind: 'fault',
      fault: { sensorId: SENSOR, error: 'no_ack' },
    });
  });

  it('reads the lines firmware 0.3 adds: settings answers, replies and the pull-up probe', () => {
    expect(
      parseLine('{"type":"settings","id":"DF:97:10:AE:5E:42","name":"stove","fw":"0.3.0","period_ms":5000,"power":"save","adv_ms":1000,"saved":true,"sensor":"ok","emissivity":1.000}'),
    ).toEqual({
      kind: 'info',
      answer: true,
      info: { sensorId: SENSOR, name: 'stove', firmware: '0.3.0', periodMs: 5000, emissivity: 1, powerSave: true },
    });
    expect(parseLine('{"type":"info","id":"DF:97:10:AE:5E:42","name":"stove","fw":"0.3.0","period_ms":2000,"power":"normal"}')).toMatchObject({
      kind: 'info', answer: false, info: { powerSave: false },
    });
    expect(parseLine('{"type":"reply","id":"DF:97:10:AE:5E:42","ok":false,"message":"power must be normal or save"}')).toEqual({
      kind: 'reply', sensorId: SENSOR, ok: false, message: 'power must be normal or save',
    });
    expect(parseLine('{"type":"probe","id":"DF:97:10:AE:5E:42","sda_mv":12,"scl_mv":1870}')).toEqual({
      kind: 'diagnostic', sensorId: SENSOR, name: 'probe', text: '{"sda_mv":12,"scl_mv":1870}',
    });
    expect(parseLine('{"type":"sleeptest","id":"DF:97:10:AE:5E:42","pass":true}')).toMatchObject({
      kind: 'diagnostic', name: 'sleeptest', text: '{"pass":true}',
    });
    expect(parseLine('{"type":"reply","id":"DF:97:10:AE:5E:42","ok":"yes"}')).toBeNull();
  });

  it('turns a change of settings into commands, name last because it restarts the sensor', () => {
    expect(commandsFor({ name: 'stove', powerSave: true, periodMs: 5000 })).toEqual([
      'set period_ms 5000', 'set power save', 'set name stove',
    ]);
    expect(commandsFor({ powerSave: false })).toEqual(['set power normal']);
    expect(commandsFor({})).toEqual([]);
  });

  it('rejects anything else', () => {
    expect(parseLine('')).toBeNull();
    expect(parseLine('hello')).toBeNull();
    expect(parseLine('{"type":"reading","id":"DF:97:10:AE:5E:42","seq":3,"object_c":24.2')).toBeNull(); // cut off
    expect(parseLine('{"type":"reading","id":"nope","seq":3,"object_c":1,"ambient_c":2}')).toBeNull();
    expect(parseLine('{"type":"reading","id":"DF:97:10:AE:5E:42","seq":3,"object_c":"24","ambient_c":2}')).toBeNull();
    expect(parseLine('{"type":"reading","id":"DF:97:10:AE:5E:42","seq":-1,"object_c":1,"ambient_c":2}')).toBeNull();
    expect(parseLine('[1,2,3]')).toBeNull();
  });
});

describe('Bluetooth device paths', () => {
  it('turns a BlueZ object path into an address', () => {
    expect(addressFromPath('/org/bluez/hci0/dev_DF_97_10_AE_5E_42')).toBe(SENSOR);
    expect(addressFromPath('/org/bluez/hci0')).toBeNull();
    expect(addressFromPath('/org/bluez/hci0/dev_DF_97_10_AE_5E_42/service0001')).toBeNull();
  });

  it('asks BlueZ for every broadcast from devices with the BTHome flags', () => {
    const properties = monitorProperties();
    expect(properties.Type).toMatchObject({ signature: 's', value: 'or_patterns' });
    // 0 = pass on every advertisement; BlueZ's default (255) passes on one per device.
    expect(properties.RSSISamplingPeriod).toMatchObject({ signature: 'q', value: 0 });
    const patterns = properties.Patterns!.value as [number, number, Buffer][];
    expect(properties.Patterns!.signature).toBe('a(yyay)');
    // (offset 0, AD type 0x01 flags, 0x06): the one pattern BlueZ 5.85 was seen to match.
    expect(patterns.map(([offset, type, bytes]) => [offset, type, [...bytes]])).toContainEqual([0, 0x01, [0x06]]);
  });

  it('drops the "not available" signal strength', () => {
    expect(usableRssi(-57)).toBe(-57);
    expect(usableRssi(127)).toBeNull();
    expect(usableRssi(undefined)).toBeNull();
  });
});

describe('ingest', () => {
  const setup = () => {
    const store = new Store(':memory:', 30);
    const ingest = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    return { store, ingest };
  };

  it('stores a sample once however many times it arrives', () => {
    const { store, ingest } = setup();
    const accepted: Reading[] = [];
    ingest.on('reading', (r) => accepted.push(r));
    expect(ingest.reading(reading({ seq: 7, time: T0 }))).toBe(true);
    // Repeats over Bluetooth, and the same sample over USB.
    expect(ingest.reading(reading({ seq: 7, time: T0 + 500, rssi: -52 }))).toBe(false);
    expect(ingest.reading(reading({ seq: 7, time: T0 + 900, source: 'serial', rssi: null }))).toBe(false);
    expect(ingest.reading(reading({ seq: 8, time: T0 + 5000, source: 'serial', rssi: null }))).toBe(true);
    // A late Bluetooth repeat of the older sample must not be stored as new.
    expect(ingest.reading(reading({ seq: 7, time: T0 + 5100 }))).toBe(false);
    expect(accepted.map((r) => r.seq)).toEqual([7, 8]);
    expect([...store.readings(SENSOR, 0, T0 + 10_000)]).toHaveLength(2);

    const sensor = ingest.sensor(SENSOR)!;
    expect(sensor.rssi).toBe(-60); // newest Bluetooth signal strength, repeats included
    expect(sensor.heard).toEqual({ ble: T0 + 5100, serial: T0 + 5000 });
  });

  it('matches the full USB counter against the 8-bit Bluetooth one', () => {
    const { ingest } = setup();
    expect(ingest.reading(reading({ seq: 300, source: 'serial', rssi: null }))).toBe(true);
    expect(ingest.reading(reading({ seq: 300 & 0xff, time: T0 + 200 }))).toBe(false);
  });

  it('accepts a number again once the counter has come round', () => {
    const { ingest } = setup();
    expect(ingest.reading(reading({ seq: 5, time: T0 }))).toBe(true);
    expect(ingest.reading(reading({ seq: 5, time: T0 + 256 * 5000 }))).toBe(true);
  });

  it('keeps sensors apart', () => {
    const { ingest } = setup();
    expect(ingest.reading(reading({ seq: 5 }))).toBe(true);
    expect(ingest.reading(reading({ seq: 5, sensorId: 'AA:BB:CC:DD:EE:FF' }))).toBe(true);
    expect(ingest.sensors().map((s) => s.id)).toEqual([SENSOR, 'AA:BB:CC:DD:EE:FF']);
  });

  it('reports a sensor offline once it has been quiet for too long', () => {
    const { ingest } = setup();
    ingest.reading(reading({ time: T0 }));
    expect(ingest.isOnline(ingest.sensor(SENSOR)!, T0 + 59_000)).toBe(true);
    expect(ingest.isOnline(ingest.sensor(SENSOR)!, T0 + 61_000)).toBe(false);
  });

  it('keeps a fault until the next good reading', () => {
    const { ingest } = setup();
    ingest.reading(reading({ seq: 1, time: T0 }));
    ingest.fault({ sensorId: SENSOR, error: 'no_ack', time: T0 + 5000 });
    expect(ingest.sensor(SENSOR)!.fault?.error).toBe('no_ack');
    ingest.reading(reading({ seq: 3, time: T0 + 10_000 }));
    expect(ingest.sensor(SENSOR)!.fault).toBeNull();
  });

  it('remembers sensors and names across a restart', () => {
    const store = new Store(':memory:', 30);
    const first = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    first.reading(reading({ time: T0 }));
    first.info({ sensorId: SENSOR, name: 'kettle' }, T0);
    const second = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    expect(second.sensor(SENSOR)).toMatchObject({ name: 'kettle', latest: { objectC: 24.5, time: T0 } });
  });

  it('does not store the newest sample again after a restart', () => {
    const store = new Store(':memory:', 30);
    const options = { dedupWindowMs: 60_000, staleAfterMs: 60_000 };
    new Ingest(store, options).reading(reading({ seq: 123, time: T0 }));
    const restarted = new Ingest(store, options);
    expect(restarted.reading(reading({ seq: 123, time: T0 + 2000 }))).toBe(false);
    expect(restarted.reading(reading({ seq: 124, time: T0 + 5000 }))).toBe(true);
    expect([...store.readings(SENSOR, 0, T0 + 10_000)]).toHaveLength(2);
  });

  it('keeps one row for a reading that is repeated for minutes, as a slow sensor does', () => {
    const { store, ingest } = setup();
    // A sensor set to read every 5 minutes broadcasts each reading until the next.
    expect(ingest.reading(reading({ seq: 9, time: T0 }))).toBe(true);
    for (let s = 1; s < 300; s += 7) expect(ingest.reading(reading({ seq: 9, time: T0 + s * 1000 }))).toBe(false);
    expect(ingest.reading(reading({ seq: 10, time: T0 + 300_000 }))).toBe(true);
    expect(ingest.reading(reading({ seq: 10, time: T0 + 599_000 }))).toBe(false);
    expect([...store.readings(SENSOR, 0, T0 + 900_000)]).toHaveLength(2);
  });

  it('gives a slow sensor three of its own intervals before calling it offline', () => {
    const { ingest } = setup();
    for (let i = 0; i < 4; i++) ingest.reading(reading({ seq: i, time: T0 + i * 120_000 }));
    const sensor = ingest.sensor(SENSOR)!;
    expect(sensor.observedMs).toBe(120_000);
    const last = T0 + 3 * 120_000;
    expect(ingest.isOnline(sensor, last + 350_000)).toBe(true); // well past the usual 60 s
    expect(ingest.isOnline(sensor, last + 370_000)).toBe(false);
    // An interval the sensor has declared wins over the observed one.
    ingest.info({ sensorId: SENSOR, periodMs: 5000, powerSave: true });
    expect(ingest.sensor(SENSOR)).toMatchObject({ periodMs: 5000, powerSave: true });
    expect(ingest.isOnline(ingest.sensor(SENSOR)!, last + 61_000)).toBe(false);
  });

  it('refuses values that are not numbers', () => {
    const { ingest } = setup();
    expect(ingest.reading(reading({ objectC: Number.NaN }))).toBe(false);
  });
});

describe('history', () => {
  it('picks bucket widths that land on round times', () => {
    expect(chooseBucket(3_600_000, 600)).toBe(10_000);
    expect(chooseBucket(86_400_000, 600)).toBe(5 * 60_000);
    expect(chooseBucket(7 * 86_400_000, 600)).toBe(30 * 60_000);
    expect(chooseBucket(365 * 86_400_000, 10)).toBe(86_400_000);
  });

  it('averages readings into buckets, with each bucket\'s low and high', () => {
    const store = new Store(':memory:', 30);
    // One reading every 5 s for 10 minutes: object ramps 20.0, 20.1, ...
    const rows: Reading[] = [];
    for (let i = 0; i < 120; i++) rows.push(reading({ seq: i, time: T0 + i * 5000, objectC: 20 + i / 10, ambientC: 21 }));
    store.insertAll(rows);

    // 10 minutes in at most 20 points: 30 s buckets of 6 readings, from individual readings.
    const fine = store.history(SENSOR, T0, T0 + 600_000, 20, T0 + 600_000);
    expect(fine.resolution).toBe('readings');
    expect(fine.bucketMs).toBe(30_000);
    expect(fine.time).toHaveLength(20);
    expect(fine.time[1]! - fine.time[0]!).toBe(30_000);
    expect(fine.count.every((n) => n === 6)).toBe(true);
    expect(fine.object.min[0]).toBe(20);
    expect(fine.object.max[0]).toBe(20.5);
    expect(fine.object.mean[0]).toBeCloseTo(20.25, 10);
    expect(fine.ambient.mean[0]).toBe(21);

    // 10 minutes in at most 2 points: 5-minute buckets, from the minute summaries.
    const coarse = store.history(SENSOR, T0, T0 + 600_000, 2, T0 + 600_000);
    expect(coarse.resolution).toBe('minutes');
    expect(coarse.bucketMs).toBe(300_000);
    expect(coarse.time).toEqual([T0, T0 + 300_000]);
    expect(coarse.count).toEqual([60, 60]);
    expect(coarse.object.min).toEqual([20, 26]);
    expect(coarse.object.max).toEqual([25.9, 31.9]);
    expect(coarse.object.mean[0]).toBeCloseTo(22.95, 10);
  });

  it('answers from minute summaries once individual readings have been dropped', () => {
    const store = new Store(':memory:', 1); // keep individual readings for one day
    const old = T0 - 3 * 86_400_000;
    store.insertAll([
      reading({ seq: 1, time: old, objectC: 30 }),
      reading({ seq: 2, time: old + 5000, objectC: 32 }),
      reading({ seq: 3, time: T0, objectC: 24 }),
    ]);
    expect(store.prune(T0 + 1000)).toBe(2);
    expect([...store.readings(SENSOR, 0, T0 + 1000)]).toHaveLength(1);

    const history = store.history(SENSOR, old - 60_000, old + 60_000, 600, T0 + 1000);
    expect(history.resolution).toBe('minutes');
    expect(history.bucketMs).toBe(60_000);
    expect(history.count).toEqual([2]);
    expect(history.object.mean).toEqual([31]);
    expect(history.object.min).toEqual([30]);
    expect(history.object.max).toEqual([32]);
  });

  it('leaves empty buckets out', () => {
    const store = new Store(':memory:', 30);
    store.insertAll([reading({ seq: 1, time: T0 }), reading({ seq: 2, time: T0 + 40 * 60_000 })]);
    const history = store.history(SENSOR, T0, T0 + 3_600_000, 60, T0 + 3_600_000);
    expect(history.time).toEqual([T0, T0 + 40 * 60_000]);
  });
});

describe('simulator', () => {
  it('gives the same reading for the same moment', () => {
    expect(simulate(T0)).toEqual(simulate(T0));
    const rows = simulatedHistory(T0, T0 + 60_000, 5000);
    expect(rows).toHaveLength(12);
    expect(rows[0]).toMatchObject({ sensorId: SIM_SENSOR_ID, source: 'sim', time: T0 });
  });
});

describe('configuration', () => {
  it('has safe defaults and keeps simulated data apart', () => {
    const real = loadConfig({}, '/srv/temp-sense');
    expect(real).toMatchObject({
      port: 8080, dataDir: '/srv/temp-sense/data', serial: 'auto', sim: 'off', mqtt: null,
      ble: { enabled: true, adapter: null, monitor: true, rescanMs: 2500 },
    });
    const sim = loadConfig({ TEMP_SENSE_SIM: '1', TEMP_SENSE_BLE: 'off' }, '/srv/temp-sense');
    expect(sim.dataDir).toBe('/srv/temp-sense/data-sim');
    expect(sim.sim).toBe('mug');
    expect(loadConfig({ TEMP_SENSE_SIM: 'kettle' }, '/srv/temp-sense')).toMatchObject({
      sim: 'kettle', dataDir: '/srv/temp-sense/data-sim-kettle', simSkipSeconds: 870,
    });
    expect(sim.ble.enabled).toBe(false);
    expect(loadConfig({ TEMP_SENSE_BLE: 'hci1' }).ble).toMatchObject({ enabled: true, adapter: 'hci1' });
    expect(loadConfig({ TEMP_SENSE_BLE_MONITOR: 'off' }).ble.monitor).toBe(false);
    expect(() => loadConfig({ TEMP_SENSE_PORT: 'eighty' })).toThrow(/TEMP_SENSE_PORT/);
  });
});

describe('HTTP API', () => {
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await close?.();
    close = null;
  });

  function serve(now: number) {
    const store = new Store(':memory:', 30);
    const ingest = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    const modes = new ModeManager(store, ingest, () => now);
    const app = buildServer({ ingest, store, modes, webDir: null, now: () => now });
    close = () => app.close();
    return { app, ingest, store, modes };
  }

  it('parses ranges and times', () => {
    expect(parseDuration('90m')).toBe(5_400_000);
    expect(parseDuration('7d')).toBe(604_800_000);
    expect(parseDuration('soon')).toBeNull();
    expect(parseDuration('0h')).toBeNull();
    expect(parseTime('1796280162797')).toBe(1796280162797);
    expect(parseTime('2026-12-01T12:00:00Z')).toBe(T0);
    expect(parseTime('yesterday')).toBeNull();
  });

  it('says so when no sensor has reported', async () => {
    const { app } = serve(T0);
    const response = await app.inject('/api/current');
    expect(response.statusCode).toBe(404);
    expect((await app.inject('/api/sensors')).json()).toEqual([]);
  });

  it('serves the newest reading and marks a quiet sensor offline', async () => {
    const { app, ingest } = serve(T0 + 2000);
    ingest.info({ sensorId: SENSOR, name: 'kettle' }, T0);
    ingest.reading(reading({ time: T0 }));
    const current = (await app.inject('/api/current')).json();
    expect(current).toMatchObject({
      sensor_id: SENSOR, name: 'kettle', online: true, age_s: 2,
      time: '2026-12-01T12:00:00.000Z', object_c: 24.5, ambient_c: 22.25, source: 'ble', rssi: -60, fault: null,
    });
    expect((await app.inject('/api/current')).headers['access-control-allow-origin']).toBe('*');

    const later = serve(T0 + 120_000);
    later.ingest.reading(reading({ time: T0 }));
    expect((await later.app.inject('/api/current')).json()).toMatchObject({ online: false, age_s: 120, object_c: 24.5 });
    await later.app.close();
  });

  it('checks requests to change a sensor\'s own settings', () => {
    expect(devicePatch({ period_ms: 5000, power_save: true, device_name: 'kettle 2' })).toEqual({
      periodMs: 5000, powerSave: true, name: 'kettle 2',
    });
    for (const bad of [
      {}, { period_ms: 999 }, { period_ms: 300_001 }, { period_ms: 2000.5 }, { period_ms: '2000' },
      { power_save: 'yes' }, { device_name: '' }, { device_name: ' x' }, { device_name: 'x ' },
      { device_name: 'fourteen chars' }, { device_name: 'quo"te' },
    ]) {
      expect(() => devicePatch(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('changes a sensor\'s own settings only while it can be reached', async () => {
    const store = new Store(':memory:', 30);
    const ingest = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    const modes = new ModeManager(store, ingest, () => T0);
    const sent: unknown[] = [];
    let linked = false;
    let fail: string | null = null;
    const app = buildServer({
      ingest, store, modes, webDir: null, now: () => T0,
      device: {
        link: (id) => (linked && id === SENSOR ? 'usb' : null),
        apply: async (id, patch) => {
          if (fail) throw new Error(fail);
          sent.push([id, patch]);
          ingest.info({ sensorId: id, periodMs: patch.periodMs, powerSave: patch.powerSave }, T0);
        },
      },
    });
    close = () => app.close();
    ingest.reading(reading({ time: T0 }));
    const put = (payload: object) => app.inject({
      method: 'PUT', url: `/api/sensors/${encodeURIComponent(SENSOR)}/device`,
      headers: { 'content-type': 'application/json' }, payload,
    });

    expect((await app.inject('/api/sensors')).json()[0]).toMatchObject({ settable: null, power_save: null });
    const unplugged = await put({ period_ms: 5000 });
    expect(unplugged.statusCode).toBe(409);
    expect(unplugged.json().error).toMatch(/USB/);

    linked = true;
    expect((await app.inject('/api/sensors')).json()[0].settable).toBe('usb');
    expect((await put({ period_ms: 500 })).statusCode).toBe(400);
    const ok = await put({ period_ms: 5000, power_save: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ period_ms: 5000, power_save: true, settable: 'usb' });
    expect(sent).toEqual([[SENSOR, { periodMs: 5000, powerSave: true }]]);

    fail = 'power must be normal or save';
    const refused = await put({ power_save: false });
    expect(refused.statusCode).toBe(502);
    expect(refused.json().error).toBe('power must be normal or save');
    expect((await app.inject({ method: 'PUT', url: '/api/sensors/00:00:00:00:00:00/device', headers: { 'content-type': 'application/json' }, payload: { period_ms: 5000 } })).statusCode).toBe(404);
  });

  it('asks which sensor when there are several', async () => {
    const { app, ingest } = serve(T0);
    ingest.reading(reading());
    ingest.reading(reading({ sensorId: 'AA:BB:CC:DD:EE:FF' }));
    expect((await app.inject('/api/current')).statusCode).toBe(400);
    expect((await app.inject('/api/current?sensor=aa:bb:cc:dd:ee:ff')).json().sensor_id).toBe('AA:BB:CC:DD:EE:FF');
    expect((await app.inject('/api/current?sensor=00:00:00:00:00:00')).statusCode).toBe(404);
  });

  it('serves history, CSV and metrics', async () => {
    const { app, ingest } = serve(T0 + 60_000);
    for (let i = 0; i < 12; i++) ingest.reading(reading({ seq: i, time: T0 + i * 5000, objectC: 20 + i }));

    const history = (await app.inject('/api/history?range=1h')).json();
    expect(history).toMatchObject({ sensor_id: SENSOR, bucket_ms: 10_000, resolution: 'readings', to_ms: T0 + 60_000 });
    expect(history.time_ms).toHaveLength(6);
    expect(history.count).toEqual([2, 2, 2, 2, 2, 2]);
    expect(history.object_c.mean[0]).toBe(20.5);
    expect(history.object_c.max[5]).toBe(31);

    const between = (await app.inject(`/api/history?from=${T0}&to=2026-12-01T12:00:20Z`)).json();
    expect(between.count.reduce((a: number, b: number) => a + b, 0)).toBe(4);
    expect((await app.inject('/api/history?range=forever')).statusCode).toBe(400);
    expect((await app.inject(`/api/history?from=${T0}&to=${T0 - 1}`)).statusCode).toBe(400);

    const csv = await app.inject('/api/export.csv?range=1h');
    expect(csv.headers['content-type']).toContain('text/csv');
    const lines = csv.body.trim().split('\n');
    expect(lines[0]).toBe('time,sensor_id,object_c,ambient_c,seq,source,rssi');
    expect(lines).toHaveLength(13);
    expect(lines[1]).toBe(`2026-12-01T12:00:00.000Z,${SENSOR},20,22.25,0,ble,-60`);

    const metrics = (await app.inject('/metrics')).body;
    expect(metrics).toContain(`temp_sense_object_celsius{sensor="${SENSOR}",name="${SENSOR}"} 31`);
    expect(metrics).toContain(`temp_sense_online{sensor="${SENSOR}",name="${SENSOR}"} 1`);
  });

  it('leaves temperatures out of the metrics for an offline sensor', async () => {
    const { app, ingest } = serve(T0 + 600_000);
    ingest.reading(reading({ time: T0 }));
    const metrics = (await app.inject('/metrics')).body;
    expect(metrics).toContain(`temp_sense_online{sensor="${SENSOR}",name="${SENSOR}"} 0`);
    expect(metrics).not.toMatch(/temp_sense_object_celsius\{/);
  });

  it('shuts down promptly while a page is still listening to the event stream', async () => {
    const { app, ingest } = serve(T0);
    ingest.reading(reading({ seq: 1 }));
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/stream`);
    const reader = response.body!.getReader();
    await reader.read(); // the stream is open and has delivered something
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(2000);
    close = null;
    await reader.cancel().catch(() => {});
  });

  it('pushes readings to event-stream listeners', async () => {
    const { app, ingest } = serve(T0);
    ingest.reading(reading({ seq: 1 }));
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/stream`, { signal: controller.signal });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (marker: string): Promise<void> => {
      while (!text.includes(marker)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before ${marker}`);
        text += decoder.decode(value, { stream: true });
      }
    };
    await readUntil('event: sensor');
    ingest.reading(reading({ seq: 2, objectC: 30.5, time: T0 + 5000 }));
    await readUntil('"object_c":30.5');
    expect(text).toContain('event: reading');
    controller.abort();
  });
});
