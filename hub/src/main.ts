// temp-sense hub: collects readings from the sensor over Bluetooth and USB,
// keeps their history, and serves the web page and the API.
//
// Settings are environment variables; see config.ts and the README.

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { Ingest } from './ingest.js';
import { ModeManager } from './modes/manager.js';
import { MqttBridge } from './mqtt.js';
import { buildServer } from './server.js';
import { BleSource } from './sources/ble.js';
import { SerialSource } from './sources/serial.js';
import {
  KETTLE_SENSOR_ID, KettleReplaySource, loadRecording, recordingAsHistory, SimSource, simulatedHistory, SIM_SENSOR_ID,
} from './sources/sim.js';
import { Store } from './store.js';
import type { ReadingSource, SourceHandlers } from './types.js';

const HOUR = 3_600_000;

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

async function main(): Promise<void> {
  // Settings can also live in a file, one NAME=value per line, so that a
  // broker password need not be typed into a command line or a service unit.
  // Variables already set in the environment win over the file.
  const envFile = process.env.TEMP_SENSE_ENV_FILE ?? 'temp-sense.env';
  if (fs.existsSync(envFile)) {
    process.loadEnvFile(envFile);
    log(`settings: read ${path.resolve(envFile)}`);
  }
  const config = loadConfig();
  const store = new Store(path.join(config.dataDir, 'temp-sense.sqlite'), config.rawRetentionDays);
  log(`history: ${path.join(config.dataDir, 'temp-sense.sqlite')}`);

  if (config.sim === 'mug' && store.latest(SIM_SENSOR_ID) === null) {
    // Give a fresh simulator a week of past so the charts are not empty.
    const now = Date.now();
    store.insertAll(simulatedHistory(now - 7 * 24 * HOUR, now, 5000));
    log('simulator: wrote a week of made-up history');
  }

  // Kettle replay: one whole run two hours ago (so the mode has seen this
  // kettle boil), and a second one in progress now.
  let kettleReplay: { samples: ReturnType<typeof loadRecording>; startAt: number } | null = null;
  if (config.sim === 'kettle') {
    const samples = loadRecording(path.resolve('test/fixtures/kettle-gas-1.csv'));
    const now = Date.now();
    const startAt = now - config.simSkipSeconds * 1000;
    if (store.latest(KETTLE_SENSOR_ID) === null) {
      store.insertAll(recordingAsHistory(samples, startAt - 2 * HOUR, now));
      const settings = store.settings(KETTLE_SENSOR_ID);
      store.saveSettings(KETTLE_SENSOR_ID, {
        ...settings, location: 'Kitchen, above the stove', watching: 'Gas kettle', mode: 'coffee',
      });
    }
    store.insertAll(recordingAsHistory(samples, startAt, now));
    kettleReplay = { samples, startAt };
  }

  const pruned = store.prune();
  if (pruned > 0) log(`history: dropped ${pruned} readings past the ${config.rawRetentionDays}-day limit`);
  const pruneTimer = setInterval(() => store.prune(), HOUR);

  // 60 s is under the 256 samples it takes the 8-bit Bluetooth counter to
  // repeat for any sample period of 250 ms or more.
  const ingest = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: config.staleAfterMs });
  const modes = new ModeManager(store, ingest);
  modes.start();
  const firstReadingLogged = new Set<string>();
  const handlers: SourceHandlers = {
    reading: (reading) => {
      const accepted = ingest.reading(reading);
      const key = `${reading.sensorId} ${reading.source}`;
      if (accepted && !firstReadingLogged.has(key)) {
        firstReadingLogged.add(key);
        log(`${reading.source}: first reading from ${reading.sensorId}: object ${reading.objectC} °C, ambient ${reading.ambientC} °C`);
      }
    },
    info: (info) => ingest.info(info),
    fault: (fault) => {
      const before = ingest.sensor(fault.sensorId)?.fault?.error;
      ingest.fault(fault);
      if (before !== fault.error) log(`usb: sensor ${fault.sensorId} reports a failed read: ${fault.error}`);
    },
    log,
  };

  const sources: ReadingSource[] = [];
  // The kettle replay brings the made-up mug along, so there are two sensors
  // to look at: one in a mode and one plain.
  if (config.sim !== 'off') sources.push(new SimSource(handlers));
  if (kettleReplay) sources.push(new KettleReplaySource(handlers, kettleReplay.samples, kettleReplay.startAt));
  if (config.ble.enabled) sources.push(new BleSource(handlers, config.ble));
  const serial = config.serial !== 'off' ? new SerialSource(handlers, config.serial) : null;
  if (serial) sources.push(serial);
  if (sources.length === 0) log('warning: every source is switched off; the hub will only serve stored history');
  for (const source of sources) await source.start();

  const mqtt = config.mqtt ? new MqttBridge(ingest, { ...config.mqtt, log }) : null;
  mqtt?.start();

  const app = buildServer({ ingest, store, modes, device: serial, webDir: config.webDir });
  await app.listen({ host: config.host, port: config.port });
  log(`http: listening on http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}/`);

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    log(`${signal}: shutting down`);
    // Whatever happens below, be gone in a few seconds: a hub that will not
    // stop loses readings for as long as it hangs.
    setTimeout(() => {
      log('shutdown is taking too long; exiting anyway');
      store.close();
      process.exit(0);
    }, 5000).unref();
    clearInterval(pruneTimer);
    modes.stop();
    await Promise.allSettled(sources.map((source) => source.stop()));
    await mqtt?.stop().catch(() => {});
    await app.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

// dbus-next rejects a promise nobody can reach when the system bus is missing
// (lib/bus.js, the Hello call). Without this the whole hub would exit over a
// Bluetooth problem that BleSource already retries.
process.on('unhandledRejection', (reason) => {
  log(`warning: unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
