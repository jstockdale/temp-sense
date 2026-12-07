// Runs each sensor's mode: feeds it readings, keeps its events and learned
// values in the store, and passes on what people do on the page.
//
// A mode's state is never saved. It is rebuilt at start, and whenever a mode
// is switched on, by replaying the last few hours of stored readings (and the
// buttons people pressed in that time) through a fresh copy. That is possible
// because a mode takes all its timing from the readings it is given.

import { EventEmitter } from 'node:events';
import type { Ingest } from '../ingest.js';
import type { SensorSettings, Store, StoredEvent } from '../store.js';
import type { Reading } from '../types.js';
import {
  CoffeeMode,
  DEFAULT_COFFEE_CONFIG,
  EMPTY_COFFEE_CALIBRATION,
  type CoffeeCalibration,
  type CoffeeConfig,
  type CoffeeView,
  type CommandTarget,
  type ModeEvent,
} from './coffee.js';

export interface ModeInfo {
  id: string;
  label: string;
  description: string;
}

export const MODES: ModeInfo[] = [
  {
    id: 'coffee',
    label: 'Coffee',
    description: 'Watches a kettle on the stove: time to boil, then a steep timer from the pour.',
  },
];

/** What a person may change about a sensor from the page. */
export interface SettingsPatch {
  name?: string | null;
  location?: string | null;
  watching?: string | null;
  mode?: string | null;
  steepSeconds?: number;
}

/** Which manual events replay as which command. */
const COMMAND_OF_EVENT: Record<string, string> = {
  pour: 'pour', pressed: 'pressed', dismissed: 'done', reset: 'reset', brew_claimed: 'brew_pour',
};

/** What a stored tap was done to: the brew or the kettle it named, if it named one. */
function targetOf(event: StoredEvent): CommandTarget | undefined {
  if (typeof event.detail.brew === 'number') return event.detail.brew;
  return event.detail.target === 'kettle' ? 'kettle' : undefined;
}

const REPLAY_MS = 6 * 60 * 60 * 1000;

interface StoredCalibration extends CoffeeCalibration {
  /** Time of the newest boil already counted, so a replay does not count it twice. */
  through?: number;
}

interface Running {
  engine: CoffeeMode;
  /** Boils at or before this time are already in the saved calibration. */
  through: number;
}

export class ModeManager extends EventEmitter<{ change: [sensorId: string] }> {
  private readonly running = new Map<string, Running>();
  private timer: NodeJS.Timeout | null = null;
  private readonly onReading = (reading: Reading): void => this.feed(reading);

  constructor(
    private readonly store: Store,
    private readonly ingest: Ingest,
    private readonly now: () => number = Date.now,
  ) {
    super();
  }

  start(): void {
    for (const sensor of this.store.sensors()) {
      if (this.store.settings(sensor.id).mode === 'coffee') this.build(sensor.id);
    }
    this.ingest.on('reading', this.onReading);
    // Timers run out between readings, and with the sensor offline.
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }

  stop(): void {
    this.ingest.off('reading', this.onReading);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  settings(sensorId: string): SensorSettings {
    return this.store.settings(sensorId);
  }

  coffeeConfig(settings: SensorSettings): CoffeeConfig {
    return { ...DEFAULT_COFFEE_CONFIG, ...(settings.modeConfig.coffee as Partial<CoffeeConfig> | undefined) };
  }

  /** Applies a change from the page. Throws an Error with a readable message if it is not valid. */
  update(sensorId: string, patch: SettingsPatch): SensorSettings {
    const settings = this.store.settings(sensorId);
    const text = (value: string | null | undefined, label: string): string | null => {
      if (value === null || value === undefined) return null;
      if (typeof value !== 'string') throw new Error(`${label} must be text`);
      const trimmed = value.trim();
      if (trimmed.length > 80) throw new Error(`${label} must be 80 characters or fewer`);
      return trimmed === '' ? null : trimmed;
    };
    if ('name' in patch) settings.name = text(patch.name, 'name');
    if ('location' in patch) settings.location = text(patch.location, 'location');
    if ('watching' in patch) settings.watching = text(patch.watching, 'watching');
    if ('mode' in patch) {
      if (patch.mode !== null && !MODES.some((mode) => mode.id === patch.mode)) {
        throw new Error(`unknown mode "${String(patch.mode)}"; known: ${MODES.map((mode) => mode.id).join(', ')}`);
      }
      settings.mode = patch.mode ?? null;
    }
    if (patch.steepSeconds !== undefined) {
      const seconds = patch.steepSeconds;
      if (!Number.isFinite(seconds) || seconds < 10 || seconds > 3600) {
        throw new Error('steep time must be between 10 seconds and 60 minutes');
      }
      settings.modeConfig = { ...settings.modeConfig, coffee: { steepSeconds: Math.round(seconds) } };
    }
    this.store.saveSettings(sensorId, settings);

    const running = this.running.get(sensorId);
    if (settings.mode === 'coffee') {
      if (running) {
        running.engine.setConfig(this.coffeeConfig(settings));
        // A shorter steep time may mean the timer has already run out.
        this.record(sensorId, running, running.engine.advance(this.now()), this.now());
      } else {
        this.build(sensorId);
      }
    } else if (running) {
      this.running.delete(sensorId);
    }
    this.emit('change', sensorId);
    return settings;
  }

  /**
   * A button pressed on the page, and what it was pressed on where the page
   * says (one brew of several, or the kettle). Returns false if the sensor
   * has no mode running.
   */
  command(sensorId: string, action: string, target?: CommandTarget): boolean {
    const running = this.running.get(sensorId);
    if (!running) return false;
    this.record(sensorId, running, running.engine.command(this.now(), action, target), this.now());
    this.emit('change', sensorId);
    return true;
  }

  view(sensorId: string, now = this.now()): CoffeeView | null {
    return this.running.get(sensorId)?.engine.view(now) ?? null;
  }

  // ------------------------------------------------------------ internals

  /** Starts a sensor's mode by replaying recent history through it. */
  private build(sensorId: string): void {
    const settings = this.store.settings(sensorId);
    const saved: StoredCalibration = (settings.calibration.coffee as StoredCalibration | undefined) ?? EMPTY_COFFEE_CALIBRATION;
    const engine = new CoffeeMode(this.coffeeConfig(settings), {
      plateauC: saved.plateauC, runs: saved.runs, boilMs: saved.boilMs ?? null, climbPerMin: saved.climbPerMin ?? null,
      awayMs: saved.awayMs ?? null,
    });
    const running: Running = { engine, through: saved.through ?? 0 };

    const now = this.now();
    const from = now - REPLAY_MS;
    type Step = { time: number; reading?: Reading; command?: string; target?: CommandTarget };
    const steps: Step[] = [];
    for (const reading of this.store.readings(sensorId, from, now + 1)) steps.push({ time: reading.time, reading });
    for (const event of this.store.events(sensorId, from, now + 1, 'manual')) {
      const command = COMMAND_OF_EVENT[event.type];
      if (command) steps.push({ time: event.time, command, target: targetOf(event) });
    }
    steps.sort((a, b) => a.time - b.time);

    const detected: ModeEvent[] = [];
    for (const step of steps) {
      const before = engine.getCalibration();
      const events = step.reading
        ? engine.push({ time: step.reading.time, value: step.reading.objectC, ambient: step.reading.ambientC })
        : engine.command(step.time, step.command!, step.target);
      detected.push(...events.filter((event) => !event.manual));
      this.keepCalibration(sensorId, running, before, step.time);
    }
    detected.push(...engine.advance(now).filter((event) => !event.manual));

    // What the mode sees in this stretch replaces what was stored for it before.
    this.store.deleteDetectedEvents(sensorId, from, now + 1);
    this.store.addEvents(detected.map((event) => toStored(sensorId, event)));
    this.running.set(sensorId, running);
  }

  private feed(reading: Reading): void {
    const running = this.running.get(reading.sensorId);
    if (!running) return;
    const before = running.engine.getCalibration();
    const events = running.engine.push({ time: reading.time, value: reading.objectC, ambient: reading.ambientC });
    this.record(reading.sensorId, running, events, reading.time, before);
  }

  private tick(): void {
    const now = this.now();
    for (const [sensorId, running] of this.running) {
      const events = running.engine.advance(now);
      if (events.length === 0) continue;
      this.record(sensorId, running, events, now);
      this.emit('change', sensorId);
    }
  }

  private record(sensorId: string, running: Running, events: ModeEvent[], time: number, before?: CoffeeCalibration): void {
    if (events.length > 0) this.store.addEvents(events.map((event) => toStored(sensorId, event)));
    this.keepCalibration(sensorId, running, before ?? running.engine.getCalibration(), time);
  }

  /** Saves a newly learned value, or undoes it if that boil was already counted. */
  private keepCalibration(sensorId: string, running: Running, before: CoffeeCalibration, time: number): void {
    if (!running.engine.takeCalibrationChange()) return;
    if (time <= running.through) {
      running.engine.setCalibration(before);
      return;
    }
    running.through = time;
    const settings = this.store.settings(sensorId);
    const stored: StoredCalibration = { ...running.engine.getCalibration(), through: time };
    settings.calibration = { ...settings.calibration, coffee: stored };
    this.store.saveSettings(sensorId, settings);
  }
}

function toStored(sensorId: string, event: ModeEvent): StoredEvent {
  return { sensorId, time: event.time, type: event.type, manual: event.manual, detail: event.detail };
}
