// Runs the MQTT bridge against a real broker started inside the test.

import { createServer, type Server } from 'node:net';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { afterEach, describe, expect, it } from 'vitest';
import { Ingest } from '../hub/src/ingest.js';
import { MqttBridge } from '../hub/src/mqtt.js';
import { Store } from '../hub/src/store.js';
import type { Reading } from '../hub/src/types.js';

const SENSOR = 'DF:97:10:AE:5E:42';
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function startBroker(): Promise<string> {
  const broker = await Aedes.createBroker();
  const server: Server = createServer(broker.handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    await new Promise<void>((resolve) => broker.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `mqtt://127.0.0.1:${address.port}`;
}

/** Subscribes to everything and lets a test wait for a topic to carry a given payload. */
async function listen(url: string) {
  const client = await mqtt.connectAsync(url);
  cleanup.push(() => client.endAsync());
  const seen = new Map<string, string>();
  const waiting: (() => void)[] = [];
  client.on('message', (topic, payload) => {
    seen.set(topic, payload.toString());
    waiting.splice(0).forEach((wake) => wake());
  });
  await client.subscribeAsync('#');
  const until = async (topic: string, test: (payload: string) => boolean = () => true): Promise<string> => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const payload = seen.get(topic);
      if (payload !== undefined && test(payload)) return payload;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${topic}; saw ${[...seen.keys()].join(', ')}`);
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  };
  return { until, seen };
}

describe('MQTT bridge', () => {
  it('announces the sensor to Home Assistant, publishes readings and tracks availability', async () => {
    const url = await startBroker();
    const listener = await listen(url);

    const store = new Store(':memory:', 30);
    const ingest = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 400 });
    const bridge = new MqttBridge(ingest, {
      url, prefix: 'temp-sense', discoveryPrefix: 'homeassistant', log: () => {}, availabilityCheckMs: 100,
    });
    bridge.start();
    let stopped = false;
    cleanup.push(async () => {
      if (!stopped) await bridge.stop();
    });

    expect(await listener.until('temp-sense/hub/status')).toBe('online');

    const reading: Reading = {
      sensorId: SENSOR, seq: 1, objectC: 24.5, ambientC: 22.25, source: 'ble', rssi: -60, time: Date.now(),
    };
    ingest.info({ sensorId: SENSOR, name: 'kettle', firmware: '0.1.0' });
    ingest.reading(reading);

    const state = JSON.parse(await listener.until('temp-sense/df9710ae5e42/state'));
    expect(state).toMatchObject({ object_c: 24.5, ambient_c: 22.25, rssi: -60, seq: 1, source: 'ble' });
    expect(await listener.until('temp-sense/df9710ae5e42/availability')).toBe('online');

    const config = JSON.parse(await listener.until('homeassistant/sensor/temp_sense_df9710ae5e42/object/config'));
    expect(config).toMatchObject({
      name: 'Object temperature',
      unique_id: 'temp_sense_df9710ae5e42_object',
      state_topic: 'temp-sense/df9710ae5e42/state',
      value_template: '{{ value_json.object_c }}',
      device_class: 'temperature',
      unit_of_measurement: '°C',
      device: { identifiers: ['temp_sense_df9710ae5e42'], name: 'kettle', sw_version: '0.1.0' },
    });
    expect(listener.seen.has('homeassistant/sensor/temp_sense_df9710ae5e42/ambient/config')).toBe(true);
    expect(listener.seen.has('homeassistant/sensor/temp_sense_df9710ae5e42/rssi/config')).toBe(true);

    // No more readings: after staleAfterMs the sensor is marked offline.
    expect(await listener.until('temp-sense/df9710ae5e42/availability', (p) => p === 'offline')).toBe('offline');

    // A new reading brings it back.
    ingest.reading({ ...reading, seq: 2, time: Date.now() });
    expect(await listener.until('temp-sense/df9710ae5e42/availability', (p) => p === 'online')).toBe('online');

    await bridge.stop();
    stopped = true;
    expect(await listener.until('temp-sense/hub/status', (p) => p === 'offline')).toBe('offline');
  });
});
