// Turns the broadcasts the hub happens to hear into the full series of
// readings, each with the time it was taken.
//
// A hub hears only some broadcasts: measured on the tablet this was written
// on, between one in ten and two in three, depending on what else its radio
// is doing. Two things follow.
//
//  - A reading can be missed entirely. Every broadcast therefore repeats the
//    readings before it (history.ts), and GapFiller hands on the ones that
//    never arrived.
//  - The first broadcast heard for a reading may be its last repeat, a whole
//    interval after it was taken. SampleClock works out when each reading was
//    really taken from the fact that the sensor takes them at a steady
//    interval: over many broadcasts, the ones that arrived soonest after
//    their reading show where the readings fall.

import type { TempSenseAdvert } from '../bthome.js';
import type { AdvertHistory } from '../history.js';

/**
 * How far the sensor's counter may be from where the time since the last
 * broadcast puts it and still be the same run of readings. Anything further
 * off means the counter started again: the sensor restarted.
 */
const COUNTER_SLACK = 2;
/** With no broadcast for this many intervals the reading numbers can no longer be matched up. */
const MAX_SILENT_INTERVALS = 100;

export class SampleClock {
  private periodMs: number | null = null;
  private last: { n: number; at: number } | null = null;
  /** heard time minus (reading number x interval), for recent broadcasts. */
  private offsets: { at: number; offset: number }[] = [];

  /** The interval the clock is running on, or null before the first broadcast. */
  get period(): number | null {
    return this.periodMs;
  }

  forget(): void {
    this.periodMs = null;
    this.last = null;
    this.offsets = [];
  }

  /**
   * Notes a broadcast for the reading whose number ends in `seq8`, heard at
   * `at`. Returns the reading's full number, the time it was taken, and
   * whether the count started afresh (first broadcast, a restarted sensor, a
   * changed interval, or too long a silence).
   */
  heard(seq8: number, periodMs: number, at: number): { n: number; time: number; restarted: boolean } {
    let n: number | null = null;
    if (this.periodMs === periodMs && this.last && at >= this.last.at && at - this.last.at <= MAX_SILENT_INTERVALS * periodMs) {
      // The number nearest to the one expected by now that ends in seq8.
      const intervals = Math.round((at - this.last.at) / periodMs);
      const expected = this.last.n + intervals;
      let diff = (((seq8 - expected) % 256) + 256) % 256;
      if (diff >= 128) diff -= 256;
      const candidate = expected + diff;
      // A sensor's own interval can differ a little from the one it states, which adds up over a long silence.
      const slack = COUNTER_SLACK + Math.round(intervals * 0.02);
      if (candidate >= this.last.n && Math.abs(diff) <= slack) n = candidate;
    }
    const restarted = n === null;
    if (n === null) {
      this.periodMs = periodMs;
      this.offsets = [];
      n = seq8;
    }
    this.last = { n, at };
    const keep = Math.max(60_000, 16 * periodMs);
    this.offsets = this.offsets.filter((entry) => at - entry.at <= keep);
    this.offsets.push({ at, offset: at - n * periodMs });
    // A broadcast for reading n goes out between its being taken and the next
    // reading, so the reading was taken at most one interval before `at`.
    const time = Math.min(at, Math.max(at - periodMs, this.base() + n * periodMs));
    return { n, time, restarted };
  }

  private base(): number {
    let least = Infinity;
    for (const entry of this.offsets) least = Math.min(least, entry.offset);
    return least;
  }
}

export interface FilledReading {
  /** Low 8 bits of the reading's number, as a broadcast for it would carry. */
  seq: number;
  objectC: number;
  ambientC: number;
  /** When the reading was taken, as near as the hub can tell. */
  time: number;
  /** True for a reading recovered from a later broadcast; false for the one the broadcast was for. */
  filled: boolean;
}

/** How long a sensor may send broadcasts without history before its clock is forgotten. */
const HISTORY_GONE_MS = 120_000;

/** One per sensor. */
export class GapFiller {
  private readonly clock = new SampleClock();
  /** Numbers of the readings already handed on. */
  private readonly delivered = new Set<number>();
  private lastHistoryAt = 0;

  /** The sensor's reading interval as last broadcast, or null if it has not said. */
  get periodMs(): number | null {
    return this.clock.period;
  }

  /**
   * Takes one broadcast and returns the readings to pass on, oldest first:
   * any earlier ones not yet delivered, then the one the broadcast is for.
   * `history` is the history element heard with it, if there was one.
   */
  advert(advert: TempSenseAdvert, history: AdvertHistory | null, now: number): FilledReading[] {
    if (history && history.seq !== advert.packetId) history = null;
    if (history) this.lastHistoryAt = now;
    else if (now - this.lastHistoryAt > Math.max(HISTORY_GONE_MS, 16 * (this.clock.period ?? 0))) this.clock.forget();

    const periodMs = history?.periodMs ?? this.clock.period;
    if (periodMs === null) {
      // Firmware before 0.4: nothing to go on but the moment it was heard.
      return [{ seq: advert.packetId, objectC: advert.objectC, ambientC: advert.ambientC, time: now, filled: false }];
    }
    const { n, time, restarted } = this.clock.heard(advert.packetId, periodMs, now);
    if (restarted) this.delivered.clear();

    const out: FilledReading[] = [];
    if (history) {
      for (let back = history.previous.length; back >= 1; back--) {
        const value = history.previous[back - 1];
        const number = n - back;
        if (value === null || value === undefined || this.delivered.has(number)) continue;
        this.delivered.add(number);
        // The ambient temperature is not in the history; it moves slowly, so the newest stands in.
        out.push({ seq: ((number % 256) + 256) % 256, objectC: value, ambientC: advert.ambientC, time: time - back * periodMs, filled: true });
      }
    }
    this.delivered.add(n);
    for (const number of this.delivered) if (number < n - 32) this.delivered.delete(number);
    out.push({ seq: advert.packetId, objectC: advert.objectC, ambientC: advert.ambientC, time, filled: false });
    return out;
  }
}
