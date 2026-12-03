import { describe, expect, it } from 'vitest';
import { parseHistory } from '../hub/src/history.js';
import { Ingest } from '../hub/src/ingest.js';
import { historyFrom } from '../hub/src/sources/ble.js';
import { GapFiller, SampleClock, type FilledReading } from '../hub/src/sources/fill.js';
import { Store } from '../hub/src/store.js';
import type { Reading } from '../hub/src/types.js';

const hex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text.replaceAll(' ', ''), 'hex'));
const SENSOR = 'DF:97:10:AE:5E:42';
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);

/** A small repeatable random number generator, so a failing run can be reproduced. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Broadcast {
  at: number;
  n: number;
  /** When reading n was taken. */
  taken: number;
  packetId: number;
  objectC: number;
  history: { seq: number; periodMs: number; previous: (number | null)[] } | null;
}

/** The temperature a simulated sensor reports for reading n. */
const valueOf = (n: number): number => Math.round((20 + (n % 300) * 0.25) * 100) / 100;

/**
 * What a sensor on firmware 0.4 puts on the air: reading n at start + n x
 * interval (by a clock running slightly fast), each broadcast eight times,
 * about 255 ms apart, with the four readings before it.
 */
function broadcasts(options: { start: number; readings: number; periodMs?: number; firstN?: number; rand: () => number; history?: boolean }): Broadcast[] {
  const periodMs = options.periodMs ?? 2000;
  const drift = 1.00008; // 80 parts per million
  const out: Broadcast[] = [];
  for (let i = 0; i < options.readings; i++) {
    const n = (options.firstN ?? 0) + i;
    const taken = options.start + i * periodMs * drift;
    let at = taken + 5 + options.rand() * 8;
    for (let repeat = 0; repeat < 8; repeat++) {
      const previous = [1, 2, 3, 4].map((back) => (i - back >= 0 ? valueOf(n - back) : null));
      out.push({
        at, n, taken, packetId: n & 0xff, objectC: valueOf(n),
        history: options.history === false ? null : { seq: n & 0xff, periodMs, previous },
      });
      at += (periodMs / 8) + options.rand() * 10;
    }
  }
  return out;
}

describe('history element', () => {
  it('decodes what the firmware builds', () => {
    // firmware/test/test_native.cpp: before reading 10, reading 9 failed, 8 was -7.05, 7 was 25.00.
    expect(parseHistory(hex('0A C800 0080 3FFD C409 0080'))).toEqual({ seq: 10, periodMs: 2000, previous: [null, -7.05, 25, null] });
    expect(parseHistory(hex('10 3075 F401 9001 2C01 C800'))).toEqual({ seq: 16, periodMs: 300_000, previous: [5, 4, 3, 2] });
  });

  it('refuses other manufacturer data', () => {
    expect(parseHistory(hex(''))).toBeNull();
    expect(parseHistory(hex('0A C800'))).toBeNull(); // no readings
    expect(parseHistory(hex('0A C800 0080 3F'))).toBeNull(); // half a reading
    expect(parseHistory(hex('0A 0000 0080 0080'))).toBeNull(); // interval of zero
  });

  it('is found in the property BlueZ reports, under company id 0xFFFF', () => {
    const element = { signature: 'ay', value: hex('0A C800 0080 3FFD C409 0080') };
    expect(historyFrom({ '65535': element })?.seq).toBe(10);
    expect(historyFrom({ '76': element })).toBeNull(); // another company's data
    expect(historyFrom({ '65535': { signature: 's', value: 'text' } })).toBeNull();
    expect(historyFrom(undefined)).toBeNull();
  });
});

describe('sample clock', () => {
  it('finds when each reading was taken from the few broadcasts heard', () => {
    const rand = random(1);
    const clock = new SampleClock();
    const errors: number[] = [];
    let previous = -1;
    // 700 readings: the 8-bit counter goes round more than twice.
    for (const b of broadcasts({ start: T0, readings: 700, rand })) {
      if (rand() > 0.15) continue;
      const { n, time } = clock.heard(b.packetId, 2000, b.at);
      expect(n % 256).toBe(b.packetId);
      expect(n).toBeGreaterThanOrEqual(previous);
      previous = n;
      expect(time).toBeLessThanOrEqual(b.at);
      if (b.n >= 30) errors.push(time - b.taken);
    }
    expect(previous).toBeGreaterThan(690); // counted straight through both wrap-arounds
    errors.sort((a, b) => a - b);
    // Never earlier than the truth by more than the allowance for clock drift, and
    // late only by how soon after a reading its earliest heard broadcast came.
    expect(errors[0]!).toBeGreaterThan(-20);
    expect(errors[Math.floor(errors.length * 0.95)]!).toBeLessThan(40);
    expect(errors[errors.length - 1]!).toBeLessThan(300);
  });

  it('starts afresh when the sensor restarts or its interval changes', () => {
    const clock = new SampleClock();
    expect(clock.heard(200, 2000, T0).restarted).toBe(true);
    expect(clock.heard(201, 2000, T0 + 2010)).toMatchObject({ n: 201, restarted: false });
    // The counter starting again from 0 shortly afterwards is a restart, not 55 readings skipped.
    expect(clock.heard(0, 2000, T0 + 9000)).toMatchObject({ n: 0, restarted: true });
    expect(clock.heard(1, 2000, T0 + 11_000)).toMatchObject({ n: 1, restarted: false });
    // An early broadcast after a late first one is the clock settling, not a restart.
    expect(clock.heard(2, 2000, T0 + 11_300)).toMatchObject({ n: 2, time: T0 + 11_300, restarted: false });
    expect(clock.heard(2, 5000, T0 + 16_000)).toMatchObject({ n: 2, restarted: true });
    // Silence for longer than the counter can be followed through.
    expect(clock.heard(40, 5000, T0 + 16_000 + 600_000).restarted).toBe(true);
  });
});

describe('gap filling', () => {
  const run = (heardShare: number, seed: number) => {
    const rand = random(seed);
    const filler = new GapFiller();
    const all = broadcasts({ start: T0, readings: 600, rand });
    const got = new Map<number, FilledReading>();
    let handed = 0;
    let lastTime = -Infinity;
    for (const b of all) {
      if (rand() > heardShare) continue;
      const out = filler.advert({ packetId: b.packetId, objectC: b.objectC, ambientC: 22 }, b.history, b.at);
      // Oldest first, and the last one is always the reading the broadcast was for.
      expect(out[out.length - 1]).toMatchObject({ seq: b.packetId, filled: false });
      for (let i = 1; i < out.length; i++) expect(out[i]!.time).toBeGreaterThan(out[i - 1]!.time);
      for (const reading of out.slice(0, -1)) {
        expect(reading.filled).toBe(true);
        expect(reading.time).toBeGreaterThan(lastTime);
        handed++;
        // Work the reading's number out from its time, to check value and time agree.
        const n = Math.round((reading.time - T0) / 2000.16);
        expect(got.has(n)).toBe(false);
        expect(reading.objectC).toBe(valueOf(n));
        expect(reading.seq).toBe(n & 0xff);
        got.set(n, reading);
      }
      const current = out[out.length - 1]!;
      if (!got.has(b.n)) {
        got.set(b.n, current);
        lastTime = current.time;
      }
      expect(Math.abs(current.time - b.taken)).toBeLessThan(2000);
    }
    return { delivered: got.size, filled: handed };
  };

  it('delivers every reading when one broadcast in eight gets through', () => {
    // The tablet's worst measured case: music playing, Wi-Fi on 2.4 GHz.
    const { delivered, filled } = run(0.125, 7);
    expect(delivered).toBeGreaterThanOrEqual(597); // of 600; the last few have no later broadcast yet
    expect(filled).toBeGreaterThan(150);
  });

  it('delivers every reading when two in three get through, mostly without filling', () => {
    const { delivered, filled } = run(0.67, 8);
    expect(delivered).toBe(600);
    expect(filled).toBeLessThan(5);
  });

  it('passes broadcasts without history straight through', () => {
    const filler = new GapFiller();
    const advert = { packetId: 9, objectC: 30, ambientC: 22 };
    expect(filler.advert(advert, null, T0)).toEqual([{ seq: 9, objectC: 30, ambientC: 22, time: T0, filled: false }]);
    // A history element from another reading does not belong to this broadcast.
    expect(filler.advert(advert, { seq: 8, periodMs: 2000, previous: [1, 2, 3, 4] }, T0 + 100)).toHaveLength(1);
  });

  it('keeps the clock through a broadcast that carries the name in place of the history', () => {
    const filler = new GapFiller();
    const history = (seq: number) => ({ seq, periodMs: 2000, previous: [null, null, null, null] });
    filler.advert({ packetId: 0, objectC: 20, ambientC: 22 }, history(0), T0 + 5);
    filler.advert({ packetId: 1, objectC: 21, ambientC: 22 }, history(1), T0 + 2005);
    // Heard late in its interval, and with no history: still timed by the clock.
    const out = filler.advert({ packetId: 2, objectC: 22, ambientC: 22 }, null, T0 + 5800);
    expect(out).toEqual([{ seq: 2, objectC: 22, ambientC: 22, time: T0 + 4005, filled: false }]);
  });

  it('does not hand on old readings again after the sensor restarts', () => {
    const rand = random(3);
    const filler = new GapFiller();
    const seen: number[] = [];
    const feed = (list: Broadcast[]) => {
      for (const b of list) {
        for (const reading of filler.advert({ packetId: b.packetId, objectC: b.objectC, ambientC: 22 }, b.history, b.at)) {
          if (reading.filled || !seen.includes(reading.objectC)) seen.push(reading.objectC);
        }
      }
    };
    feed(broadcasts({ start: T0, readings: 20, firstN: 240, rand }));
    // Restart 700 ms off the old rhythm, counter back to 0, nothing in the history yet.
    feed(broadcasts({ start: T0 + 40_700, readings: 20, firstN: 0, rand }));
    const expected = [...Array(20).keys()].map((i) => valueOf(240 + i)).concat([...Array(20).keys()].map((i) => valueOf(i)));
    expect(seen).toEqual(expected);
  });
});

describe('ingest with recovered readings', () => {
  const setup = () => {
    const store = new Store(':memory:', 30);
    const ingest = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    return { store, ingest };
  };
  const reading = (overrides: Partial<Reading>): Reading => ({
    sensorId: SENSOR, seq: 1, objectC: 24.5, ambientC: 22.25, source: 'ble', rssi: -57, time: T0, ...overrides,
  });

  it('stores a reading that fills an older gap without treating it as the newest', () => {
    const { store, ingest } = setup();
    const news: number[] = [];
    ingest.on('reading', (r) => news.push(r.seq));
    ingest.reading(reading({ seq: 5, time: T0 }));
    ingest.reading(reading({ seq: 7, time: T0 + 4000, objectC: 26 }));
    // Reading 6 turns up afterwards, from a later broadcast's history.
    expect(ingest.reading(reading({ seq: 6, time: T0 + 2000, objectC: 25, rssi: null, filled: true }))).toBe(true);
    expect(ingest.reading(reading({ seq: 6, time: T0 + 2000, objectC: 25, rssi: null, filled: true }))).toBe(false);
    expect(news).toEqual([5, 7]);
    const sensor = ingest.sensor(SENSOR)!;
    expect(sensor.latest?.seq).toBe(7);
    expect(sensor.rssi).toBe(-57);
    expect(sensor.heard.ble).toBe(T0 + 4000);
    expect([...store.readings(SENSOR, 0, T0 + 10_000)].map((r) => r.objectC)).toEqual([24.5, 25, 26]);
  });

  it('reports how complete the recent readings are', () => {
    const { ingest } = setup();
    ingest.info({ sensorId: SENSOR, periodMs: 2000 }, T0);
    // Ten readings taken; 0-3 heard, 4 lost for good, 5 and 6 recovered, 7-9 heard.
    for (const n of [0, 1, 2, 3]) ingest.reading(reading({ seq: n, time: T0 + n * 2000 }));
    for (const n of [5, 6]) ingest.reading(reading({ seq: n, time: T0 + n * 2000, filled: true, rssi: null }));
    for (const n of [7, 8, 9]) ingest.reading(reading({ seq: n, time: T0 + n * 2000 }));
    expect(ingest.sensor(SENSOR)!.delivery).toEqual({ windowS: 18, expected: 10, received: 9, filled: 2 });
  });

  it('does not store readings again when the hub restarts and broadcasts repeat them', () => {
    const store = new Store(':memory:', 30);
    const first = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    for (const n of [10, 11, 12, 13]) first.reading(reading({ seq: n, time: T0 + n * 2000 }));
    // The hub restarts; the next broadcast heard is for reading 15 and repeats 11 to 14.
    const second = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    const accepted = [11, 12, 13, 14, 15].filter((n) =>
      second.reading(reading({ seq: n, time: T0 + n * 2000 + 3, filled: n !== 15, rssi: null })));
    expect(accepted).toEqual([14, 15]);
    expect([...store.readings(SENSOR, 0, T0 + 60_000)]).toHaveLength(6);
  });

  it('keeps a restarted sensor\'s readings although their numbers were used a moment ago', () => {
    const { store, ingest } = setup();
    for (const n of [120, 121, 122]) ingest.reading(reading({ seq: n, time: T0 + n * 2000, objectC: 24 + n / 100 }));
    // A restart: the counter begins again at 1, 2, 3 within the minute.
    const restart = T0 + 122 * 2000 + 7000;
    for (const n of [1, 2, 3]) expect(ingest.reading(reading({ seq: n, time: restart + n * 2000, objectC: 23.5 + n / 100 }))).toBe(true);
    // Then it restarts again 10 s later: 1, 2, 3 once more, with new values.
    for (const n of [1, 2, 3]) expect(ingest.reading(reading({ seq: n, time: restart + 10_000 + n * 2000, objectC: 23.9 + n / 100 }))).toBe(true);
    // Real repeats of the newest reading are still dropped.
    expect(ingest.reading(reading({ seq: 3, time: restart + 16_250, objectC: 23.93 }))).toBe(false);
    expect([...store.readings(SENSOR, 0, restart + 60_000)]).toHaveLength(9);
  });

  it('notes why and when the sensor last restarted', () => {
    const { ingest } = setup();
    ingest.info({ sensorId: SENSOR, resetReason: 'watchdog', uptimeS: 30 }, T0);
    expect(ingest.sensor(SENSOR)).toMatchObject({ resetReason: 'watchdog', bootedAt: T0 - 30_000 });
    // The same start-up, reported again a minute later.
    ingest.info({ sensorId: SENSOR, resetReason: 'watchdog', uptimeS: 91 }, T0 + 60_500);
    expect(ingest.sensor(SENSOR)!.bootedAt).toBe(T0 - 30_000);
    // A new start-up.
    ingest.info({ sensorId: SENSOR, resetReason: 'power_on', uptimeS: 2 }, T0 + 120_000);
    expect(ingest.sensor(SENSOR)).toMatchObject({ resetReason: 'power_on', bootedAt: T0 + 118_000 });
  });

  it('remembers a slow sensor\'s readings for long enough to recognise repeats', () => {
    const { store, ingest } = setup();
    ingest.info({ sensorId: SENSOR, periodMs: 60_000 }, T0);
    for (const n of [0, 1, 2, 3, 4]) ingest.reading(reading({ seq: n, time: T0 + n * 60_000 }));
    // Reading 5's broadcast repeats readings 1 to 4, up to four minutes old.
    for (const n of [1, 2, 3, 4]) {
      expect(ingest.reading(reading({ seq: n, time: T0 + n * 60_000 + 2, filled: true, rssi: null }))).toBe(false);
    }
    expect([...store.readings(SENSOR, 0, T0 + 600_000)]).toHaveLength(5);
  });
});
