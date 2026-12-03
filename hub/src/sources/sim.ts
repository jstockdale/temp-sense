// A made-up sensor, for working on the hub and the page without hardware.
// It models a mug on a desk: the room drifts through the day, and now and
// then a hot drink is put down in front of the sensor and cools off.

import type { Reading, ReadingSource, SourceHandlers } from '../types.js';

export const SIM_SENSOR_ID = '00:51:4D:00:00:01';

const DAY = 24 * 60 * 60 * 1000;

/** Small repeatable noise in [-1, 1] from an integer. */
function noise(n: number): number {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

/** What the made-up sensor reads at a given moment. The same moment always gives the same answer. */
export function simulate(time: number): { objectC: number; ambientC: number } {
  const dayPhase = ((time % DAY) / DAY) * 2 * Math.PI;
  const ambient = 21.5 + 1.8 * Math.sin(dayPhase - 2.2) + 0.03 * noise(Math.floor(time / 5000));
  // A drink every three hours: 62 degC at first, cooling towards the room
  // with a 25-minute time constant, removed after 100 minutes.
  const sinceDrink = time % (3 * 60 * 60 * 1000);
  const minutes = sinceDrink / 60_000;
  const drink = minutes < 100 ? (62 - ambient) * Math.exp(-minutes / 25) : 0;
  const object = ambient - 0.4 + drink + 0.09 * noise(Math.floor(time / 5000) + 7);
  return { objectC: Math.round(object * 50) / 50, ambientC: Math.round(ambient * 50) / 50 };
}

/** Readings for a stretch of the past, to give the charts something to show. */
export function simulatedHistory(from: number, to: number, periodMs: number): Reading[] {
  const readings: Reading[] = [];
  let seq = 0;
  for (let time = Math.ceil(from / periodMs) * periodMs; time < to; time += periodMs) {
    readings.push({ sensorId: SIM_SENSOR_ID, seq: seq++, ...simulate(time), source: 'sim', rssi: null, time });
  }
  return readings;
}

export class SimSource implements ReadingSource {
  private timer: NodeJS.Timeout | null = null;
  private seq = 0;

  constructor(
    private readonly handlers: SourceHandlers,
    private readonly periodMs = 5000,
    private readonly now: () => number = Date.now,
  ) {}

  async start(): Promise<void> {
    this.handlers.info({ sensorId: SIM_SENSOR_ID, name: 'simulated mug', firmware: 'sim', periodMs: this.periodMs, emissivity: 1 });
    const tick = (): void => {
      const time = this.now();
      this.handlers.reading({
        sensorId: SIM_SENSOR_ID, seq: this.seq++, ...simulate(time), source: 'sim', rssi: null, time,
      });
    };
    tick();
    this.timer = setInterval(tick, this.periodMs);
    this.handlers.log('simulator: running');
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
