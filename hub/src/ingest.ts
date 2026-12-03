// Takes readings from every source, drops the repeats, stores the rest and
// tells listeners. Also keeps what the hub knows about each sensor right now.

import { EventEmitter } from 'node:events';
import type { Store } from './store.js';
import type { Reading, SensorFault, SensorInfo, Source } from './types.js';

export interface SensorState {
  id: string;
  name: string | null;
  firmware: string | null;
  periodMs: number | null;
  emissivity: number | null;
  firstSeen: number;
  /** The newest accepted reading. */
  latest: Reading | null;
  /** When each source last delivered anything for this sensor, repeats included. */
  heard: Partial<Record<Source, number>>;
  /** Signal strength of the newest Bluetooth advertisement. */
  rssi: number | null;
  /** The newest failed read the sensor reported, cleared by the next good reading. */
  fault: SensorFault | null;
}

interface Tracked extends SensorState {
  /** Low 8 bits of recently accepted sequence numbers, with when they were accepted. */
  recent: Map<number, number>;
}

export interface IngestOptions {
  /**
   * How long a sequence number is remembered. The same sample arrives many
   * times (each Bluetooth advertisement repeats it, and USB carries it too) and
   * Bluetooth only carries the low 8 bits, so "same number, seen recently" is
   * the test for a repeat. It has to be shorter than the 256 samples it takes
   * for the numbers to come round again: 256 s at one sample a second.
   */
  dedupWindowMs: number;
  staleAfterMs: number;
}

export interface IngestEvents {
  reading: [reading: Reading];
  sensor: [state: SensorState];
}

export class Ingest extends EventEmitter<IngestEvents> {
  private readonly tracked = new Map<string, Tracked>();

  constructor(
    private readonly store: Store,
    private readonly options: IngestOptions,
  ) {
    super();
    for (const sensor of store.sensors()) {
      // Remember the newest stored sample, or the hub would store it a second
      // time when it restarts while the sensor is still broadcasting it.
      const latest = store.latest(sensor.id);
      const recent = new Map<number, number>();
      if (latest) recent.set(latest.seq & 0xff, latest.time);
      this.tracked.set(sensor.id, {
        id: sensor.id,
        name: sensor.name,
        firmware: null,
        periodMs: null,
        emissivity: null,
        firstSeen: sensor.firstSeen,
        latest,
        heard: {},
        rssi: null,
        fault: null,
        recent,
      });
    }
  }

  private track(id: string, now: number): Tracked {
    let sensor = this.tracked.get(id);
    if (!sensor) {
      sensor = {
        id, name: null, firmware: null, periodMs: null, emissivity: null, firstSeen: now,
        latest: null, heard: {}, rssi: null, fault: null, recent: new Map(),
      };
      this.tracked.set(id, sensor);
    }
    return sensor;
  }

  /** Returns true if the reading was new and has been stored. */
  reading(reading: Reading): boolean {
    if (!Number.isFinite(reading.objectC) || !Number.isFinite(reading.ambientC)) return false;
    const sensor = this.track(reading.sensorId, reading.time);
    sensor.heard[reading.source] = reading.time;
    if (reading.rssi !== null) sensor.rssi = reading.rssi;

    const key = reading.seq & 0xff;
    for (const [seen, at] of sensor.recent) {
      if (reading.time - at > this.options.dedupWindowMs) sensor.recent.delete(seen);
    }
    if (sensor.recent.has(key)) return false;
    sensor.recent.set(key, reading.time);

    this.store.insert(reading);
    sensor.latest = reading;
    sensor.fault = null;
    this.emit('reading', reading);
    this.emit('sensor', this.publicState(sensor));
    return true;
  }

  info(info: SensorInfo, now = Date.now()): void {
    const sensor = this.track(info.sensorId, now);
    let changed = false;
    if (info.name !== undefined && info.name !== '' && info.name !== sensor.name) {
      sensor.name = info.name;
      this.store.setSensorName(sensor.id, info.name, now);
      changed = true;
    }
    if (info.firmware !== undefined && info.firmware !== sensor.firmware) {
      sensor.firmware = info.firmware;
      changed = true;
    }
    if (info.periodMs !== undefined && info.periodMs !== sensor.periodMs) {
      sensor.periodMs = info.periodMs;
      changed = true;
    }
    if (info.emissivity !== undefined && info.emissivity !== sensor.emissivity) {
      sensor.emissivity = info.emissivity;
      changed = true;
    }
    if (changed) this.emit('sensor', this.publicState(sensor));
  }

  fault(fault: SensorFault): void {
    const sensor = this.track(fault.sensorId, fault.time);
    sensor.heard.serial = fault.time;
    const isNew = sensor.fault?.error !== fault.error;
    sensor.fault = fault;
    if (isNew) this.emit('sensor', this.publicState(sensor));
  }

  isOnline(sensor: SensorState, now = Date.now()): boolean {
    return sensor.latest !== null && now - sensor.latest.time <= this.options.staleAfterMs;
  }

  sensors(): SensorState[] {
    return [...this.tracked.values()].map((sensor) => this.publicState(sensor));
  }

  sensor(id: string): SensorState | null {
    const sensor = this.tracked.get(id);
    return sensor ? this.publicState(sensor) : null;
  }

  private publicState(sensor: Tracked): SensorState {
    const { recent: _recent, ...state } = sensor;
    return { ...state, heard: { ...state.heard } };
  }
}
