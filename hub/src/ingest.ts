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
  /** Whether the sensor sleeps its infrared sensor between readings, when it has said. */
  powerSave: boolean | null;
  /** The usual time between this sensor's readings, as the hub has observed it. */
  observedMs: number | null;
  /** Why the sensor last restarted and when, as far as it has said (firmware 0.4.1 and later, over USB). */
  resetReason: string | null;
  bootedAt: number | null;
  firstSeen: number;
  /** The newest accepted reading. */
  latest: Reading | null;
  /** When each source last delivered anything for this sensor, repeats included. */
  heard: Partial<Record<Source, number>>;
  /** Signal strength of the newest Bluetooth advertisement. */
  rssi: number | null;
  /** The newest failed read the sensor reported, cleared by the next good reading. */
  fault: SensorFault | null;
  /** How complete the last ten minutes of readings are, for a sensor that has stated its interval. */
  delivery: Delivery | null;
}

/** Readings that arrived against readings the sensor took, over a recent stretch. */
export interface Delivery {
  /** Length of the stretch looked at, in seconds. */
  windowS: number;
  /** Readings the sensor took in it, going by its interval. */
  expected: number;
  /** Readings the hub has, however they arrived. */
  received: number;
  /** Of those, the ones recovered from a later broadcast. */
  filled: number;
}

const DELIVERY_WINDOW_MS = 600_000;

interface Tracked extends SensorState {
  /** Low 8 bits of recently accepted sequence numbers, with when each was accepted and its value. */
  recent: Map<number, { at: number; objectC: number }>;
  /** The newest accepted sequence number (low 8 bits), when it was accepted and its value. */
  last: { key: number; time: number; objectC: number } | null;
  /** The last few gaps between accepted readings, for observedMs. */
  gaps: number[];
  /** Accepted readings of the last ten minutes: when each was taken and whether it was recovered. */
  arrivals: { time: number; filled: boolean }[];
}

/**
 * A sensor repeats its newest reading until it has another, which with the
 * longest interval a sensor can be set to (5 minutes) is still happening long
 * after the usual window for repeats has passed. So the newest reading's
 * number stays a repeat for this long.
 */
const SAME_AS_LAST_MS = 330_000;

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
      // Remember the newest stored samples, or the hub would store them a
      // second time when it restarts: the sensor is still broadcasting the
      // newest, and each broadcast repeats the few before it.
      const latest = store.latest(sensor.id);
      const recent = new Map<number, { at: number; objectC: number }>();
      if (latest) {
        for (const stored of store.since(sensor.id, latest.time - options.dedupWindowMs)) {
          recent.set(stored.seq & 0xff, { at: stored.time, objectC: stored.objectC });
        }
      }
      this.tracked.set(sensor.id, {
        id: sensor.id,
        name: sensor.name,
        firmware: null,
        periodMs: null,
        emissivity: null,
        powerSave: null,
        observedMs: null,
        resetReason: null,
        bootedAt: null,
        firstSeen: sensor.firstSeen,
        latest,
        heard: {},
        rssi: null,
        fault: null,
        delivery: null,
        recent,
        last: latest ? { key: latest.seq & 0xff, time: latest.time, objectC: latest.objectC } : null,
        gaps: [],
        arrivals: [],
      });
    }
  }

  private track(id: string, now: number): Tracked {
    let sensor = this.tracked.get(id);
    if (!sensor) {
      sensor = {
        id, name: null, firmware: null, periodMs: null, emissivity: null, powerSave: null, observedMs: null,
        resetReason: null, bootedAt: null,
        firstSeen: now, latest: null, heard: {}, rssi: null, fault: null, delivery: null, recent: new Map(), last: null, gaps: [],
        arrivals: [],
      };
      this.tracked.set(id, sensor);
    }
    return sensor;
  }

  /** Returns true if the reading was new and has been stored. */
  reading(reading: Reading): boolean {
    if (!Number.isFinite(reading.objectC) || !Number.isFinite(reading.ambientC)) return false;
    const sensor = this.track(reading.sensorId, reading.time);
    if (!reading.filled) {
      sensor.heard[reading.source] = Math.max(sensor.heard[reading.source] ?? 0, reading.time);
      if (reading.rssi !== null) sensor.rssi = reading.rssi;
    }

    // A slow sensor's broadcasts repeat readings from several intervals back,
    // so its numbers have to be remembered for longer than the usual window.
    const window = Math.max(this.options.dedupWindowMs, 8 * (sensor.periodMs ?? sensor.observedMs ?? 0));
    const key = reading.seq & 0xff;
    for (const [seen, entry] of sensor.recent) {
      if (reading.time - entry.at > window) sensor.recent.delete(seen);
    }
    // A repeat has the number of a reading held already and the same value.
    // The same number with another value is a new reading from a sensor that
    // restarted and began counting again; without this check its first
    // minute of readings was thrown away as repeats.
    const same = (objectC: number): boolean => Math.abs(objectC - reading.objectC) < 0.005;
    const held = sensor.recent.get(key);
    if (held && same(held.objectC)) return false;
    if (sensor.last && sensor.last.key === key && same(sensor.last.objectC) && reading.time - sensor.last.time < SAME_AS_LAST_MS) {
      return false;
    }
    sensor.recent.set(key, { at: reading.time, objectC: reading.objectC });
    this.store.insert(reading);
    this.noteArrival(sensor, reading);

    // A reading older than the newest one held fills a hole in the history.
    // It is stored, but it is not news: the current value, the page's live
    // feed and the mode watching the sensor have already moved past it.
    if (sensor.latest && reading.time < sensor.latest.time) {
      this.emit('sensor', this.publicState(sensor));
      return true;
    }
    if (sensor.last) {
      sensor.gaps.push(reading.time - sensor.last.time);
      if (sensor.gaps.length > 5) sensor.gaps.shift();
      const sorted = [...sensor.gaps].sort((a, b) => a - b);
      sensor.observedMs = sorted[sorted.length >> 1]!;
    }
    sensor.last = { key, time: reading.time, objectC: reading.objectC };
    sensor.latest = reading;
    sensor.fault = null;
    this.emit('reading', reading);
    this.emit('sensor', this.publicState(sensor));
    return true;
  }

  private noteArrival(sensor: Tracked, reading: Reading): void {
    sensor.arrivals.push({ time: reading.time, filled: reading.filled === true });
    let newest = -Infinity;
    for (const arrival of sensor.arrivals) newest = Math.max(newest, arrival.time);
    sensor.arrivals = sensor.arrivals.filter((arrival) => newest - arrival.time <= DELIVERY_WINDOW_MS);
    // Only for a sensor that has stated its interval: the interval the hub
    // observes is stretched by the very losses this is meant to show.
    const interval = sensor.periodMs;
    if (!interval || sensor.arrivals.length < 2) {
      sensor.delivery = null;
      return;
    }
    let oldest = Infinity;
    for (const arrival of sensor.arrivals) oldest = Math.min(oldest, arrival.time);
    const received = sensor.arrivals.length;
    sensor.delivery = {
      windowS: Math.round((newest - oldest) / 1000),
      // Never fewer than arrived: the interval is only known to the nearest few milliseconds.
      expected: Math.max(received, Math.round((newest - oldest) / interval) + 1),
      received,
      filled: sensor.arrivals.filter((arrival) => arrival.filled).length,
    };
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
    if (info.powerSave !== undefined && info.powerSave !== sensor.powerSave) {
      sensor.powerSave = info.powerSave;
      changed = true;
    }
    if (info.uptimeS !== undefined) {
      // The same start-up reported again lands within a second or two of the last figure.
      const bootedAt = now - info.uptimeS * 1000;
      if (sensor.bootedAt === null || Math.abs(bootedAt - sensor.bootedAt) > 5000) {
        sensor.bootedAt = bootedAt;
        sensor.resetReason = info.resetReason ?? null;
        changed = true;
      }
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

  /**
   * Whether the sensor is reporting. A sensor set to read rarely is given
   * three of its own intervals before it counts as gone, using the interval
   * it has declared or, failing that, the one the hub has seen it keep.
   */
  isOnline(sensor: SensorState, now = Date.now()): boolean {
    if (sensor.latest === null) return false;
    const interval = sensor.periodMs ?? sensor.observedMs ?? 0;
    return now - sensor.latest.time <= Math.max(this.options.staleAfterMs, 3 * interval);
  }

  sensors(): SensorState[] {
    return [...this.tracked.values()].map((sensor) => this.publicState(sensor));
  }

  sensor(id: string): SensorState | null {
    const sensor = this.tracked.get(id);
    return sensor ? this.publicState(sensor) : null;
  }

  private publicState(sensor: Tracked): SensorState {
    const { recent: _recent, last: _last, gaps: _gaps, arrivals: _arrivals, ...state } = sensor;
    return { ...state, heard: { ...state.heard }, delivery: state.delivery ? { ...state.delivery } : null };
  }
}
