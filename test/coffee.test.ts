// Coffee mode, tested against a real recorded boil and against made-up
// curves for the cases that run did not contain.
//
// The recording (test/fixtures/kettle-gas-1.csv) is the gas kettle on
// 2026-12-02. While it ran, the person at the stove sent a message at each
// moment; those times are the ground truth below. Messages take a few seconds
// to type, so they trail the event slightly.

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Ingest } from '../hub/src/ingest.js';
import { CoffeeMode, type ModeEvent, type Sample } from '../hub/src/modes/coffee.js';
import { ModeManager } from '../hub/src/modes/manager.js';
import { buildServer } from '../hub/src/server.js';
import { Store } from '../hub/src/store.js';

const utc = (hms: string): number => Date.parse(`2026-12-03T${hms}Z`);
const SECOND = 1000;
const MINUTE = 60 * SECOND;

const SAID = {
  burnerLit: utc('07:28:37'),
  boiling: utc('07:36:59'),
  whistling: utc('07:37:34'),
  burnerOff: utc('07:37:59'), // typed some 20 s after the reading dropped at 07:37:40
  pouring: utc('07:39:02'),
};

function load(file: string): Sample[] {
  return fs
    .readFileSync(path.join(import.meta.dirname, file), 'utf8')
    .trim()
    .split('\n')
    .slice(1)
    .map((line) => {
      // Newer recordings have a third column: the sensor's own temperature.
      const [time, value, ambient] = line.split(',').map(Number);
      return ambient === undefined ? { time: time!, value: value! } : { time: time!, value: value!, ambient };
    });
}

const recording: Sample[] = load('fixtures/kettle-gas-1.csv');

// A second run of the same kettle 45 minutes later, with less ground truth:
// "lit" was sent at 08:23:00 (the reading had jumped at 08:22:44), and one
// message after the pour said the page still showed a minute to go when the
// water boiled. The kettle was lifted between the readings at 08:29:39 and
// 08:29:44. This run found three faults in the first version of the mode.
const second: Sample[] = load('fixtures/kettle-gas-2.csv');

// 33 minutes before that run, recorded while the sensor sat on a desk being
// tested: a hand held in front of it several times (up to 36 degC), a wire
// pulled out and put back, then carried to the kitchen and taped up.
const handling: Sample[] = load('fixtures/handling-1.csv');

function replay(mode: CoffeeMode, samples: Sample[]): ModeEvent[] {
  return samples.flatMap((sample) => mode.push(sample));
}

const timeOf = (events: ModeEvent[], type: string): number => {
  const event = events.find((e) => e.type === type);
  if (!event) throw new Error(`no ${type} event; got ${events.map((e) => e.type).join(', ')}`);
  return event.time;
};

/** Readings every 5 s following `curve` (seconds -> degC), with a little repeatable noise. */
function synth(start: number, seconds: number, curve: (t: number) => number): Sample[] {
  const samples: Sample[] = [];
  for (let t = 0; t <= seconds; t += 5) {
    const noise = Math.sin(t * 12.9898) * 0.15;
    samples.push({ time: start + t * SECOND, value: Math.round((curve(t) + noise) * 100) / 100 });
  }
  return samples;
}

describe('coffee mode on the recorded gas-kettle run', () => {
  it('finds each moment close to when the person at the stove called it', () => {
    const mode = new CoffeeMode();
    const events = replay(mode, recording);

    expect(Math.abs(timeOf(events, 'heating') - SAID.burnerLit)).toBeLessThanOrEqual(15 * SECOND);
    expect(Math.abs(timeOf(events, 'boil') - SAID.boiling)).toBeLessThanOrEqual(15 * SECOND);
    // The reading dropped at 07:37:40; the message came later.
    expect(Math.abs(timeOf(events, 'burner_off') - utc('07:37:40'))).toBeLessThanOrEqual(5 * SECOND);
    expect(Math.abs(timeOf(events, 'pour') - SAID.pouring)).toBeLessThanOrEqual(5 * SECOND);
    // The boil was seen before the whistle.
    expect(timeOf(events, 'boil')).toBeLessThan(SAID.whistling);

    // In order, and each only once: the refill lift afterwards is not a second pour.
    expect(events.map((e) => e.type)).toEqual([
      'heating', 'boil', 'burner_off', 'pour', 'kettle_back', 'kettle_lifted', 'kettle_back', 'press_due',
    ]);
    expect(events.every((e) => !e.manual)).toBe(true);
  });

  it('shows heating within 30 s of the burner being lit, as a guess, and confirms it by two minutes', () => {
    const mode = new CoffeeMode();
    let shownAt = 0;
    let confirmedAt = 0;
    for (const sample of recording) {
      mode.push(sample);
      const view = mode.view(sample.time);
      if (view.state !== 'heating') continue;
      if (shownAt === 0) {
        shownAt = sample.time;
        expect(view.confirmed).toBe(false);
        expect(view.boilEta).toBeNull();
      }
      if (confirmedAt === 0 && view.confirmed) confirmedAt = sample.time;
    }
    expect(shownAt).toBeGreaterThan(0);
    expect(shownAt - SAID.burnerLit).toBeLessThanOrEqual(30 * SECOND);
    expect(confirmedAt - SAID.burnerLit).toBeLessThanOrEqual(135 * SECOND);
  });

  it('says press 3 min 30 s after the pour', () => {
    const mode = new CoffeeMode({ steepSeconds: 210 });
    const events = replay(mode, recording);
    expect(timeOf(events, 'press_due')).toBe(timeOf(events, 'pour') + 210 * SECOND);
    expect(mode.view(utc('07:44:00')).state).toBe('press');
    expect(mode.view(utc('07:41:00')).cycle.pressAt).toBe(timeOf(events, 'pour') + 210 * SECOND);
  });

  it('learns what this kettle reads at the boil', () => {
    const mode = new CoffeeMode();
    replay(mode, recording);
    const learned = mode.getCalibration();
    expect(learned.runs).toBe(1);
    expect(learned.plateauC).toBeGreaterThan(45.3);
    expect(learned.plateauC).toBeLessThan(45.9);
    expect(mode.takeCalibrationChange()).toBe(true);
    expect(mode.takeCalibrationChange()).toBe(false);
  });

  it('gives no boil estimate on a first run, and a close one once it has seen a boil', () => {
    const first = new CoffeeMode();
    const boilAt = timeOf(replay(first, recording), 'boil');
    const fresh = new CoffeeMode();
    for (const sample of recording) {
      fresh.push(sample);
      if (sample.time < boilAt - MINUTE) expect(fresh.view(sample.time).boilEta).toBeNull();
    }

    // Second time round, knowing the plateau. Note this is the same run the
    // plateau came from, so it shows the arithmetic works, not how well it
    // carries over to another day.
    const second = new CoffeeMode(undefined, first.getCalibration());
    const errors = new Map<number, number>();
    for (const sample of recording) {
      second.push(sample);
      const view = second.view(sample.time);
      const elapsed = Math.floor((sample.time - SAID.burnerLit) / MINUTE);
      if (view.state === 'heating' && view.boilEta !== null && !errors.has(elapsed)) {
        errors.set(elapsed, (view.boilEta - boilAt) / SECOND);
      }
    }
    expect(errors.has(0)).toBe(false); // too early to say
    expect(Math.abs(errors.get(2)!)).toBeLessThan(75);
    expect(Math.abs(errors.get(4)!)).toBeLessThan(45);
    expect(Math.abs(errors.get(6)!)).toBeLessThan(25);
    expect(Math.abs(errors.get(8)!)).toBeLessThan(15);
  });

  it('reports progress towards the boil while heating', () => {
    const first = new CoffeeMode();
    replay(first, recording);
    const second = new CoffeeMode(undefined, first.getCalibration());
    let halfway = 0;
    for (const sample of recording) {
      second.push(sample);
      if (sample.time === recording.find((s) => s.time >= utc('07:33:00'))!.time) halfway = second.view(sample.time).progress!;
    }
    expect(halfway).toBeGreaterThan(0.45);
    expect(halfway).toBeLessThan(0.65);
  });
});

describe('coffee mode on the second recorded run', () => {
  const events = (): ModeEvent[] => replay(new CoffeeMode(undefined, { plateauC: 45.61, runs: 1 }), second);

  it('finds one cycle, in order', () => {
    expect(events().map((e) => e.type)).toEqual(['heating', 'boil', 'burner_off', 'pour', 'kettle_back', 'press_due']);
  });

  it('does not find the climb a second time once the burner is off', () => {
    // The first version looked back three minutes for a low point; just
    // after burner-off that window still held the climb, so it "lit" again.
    const found = events();
    expect(found.filter((e) => e.type === 'heating')).toHaveLength(1);
    expect(timeOf(found, 'heating')).toBe(utc('08:22:44') + (second.find((s) => s.time >= utc('08:22:44'))!.time - utc('08:22:44')));
  });

  it('times the pour from the lift, even though it came two readings after burner-off', () => {
    const pour = timeOf(events(), 'pour');
    expect(pour).toBeGreaterThan(utc('08:29:39'));
    expect(pour).toBeLessThan(utc('08:29:45'));
  });

  it('keeps the kettle away while the uncovered grate cools, and back when it returns', () => {
    const found = events();
    const back = timeOf(found, 'kettle_back');
    expect(back).toBeGreaterThan(utc('08:30:04'));
    expect(back).toBeLessThan(utc('08:30:08'));
    expect(found.some((e) => e.type === 'kettle_lifted')).toBe(false);
  });

  it('shows heating within 30 s of the reading jumping', () => {
    const mode = new CoffeeMode();
    const shown = second.find((sample) => (mode.push(sample), mode.view(sample.time).state === 'heating'))!;
    expect(shown.time - utc('08:22:44')).toBeLessThanOrEqual(30 * SECOND);
  });

  it('estimates the boil within a minute, from the boil point learned on the first run', () => {
    // The first run boiled at 45.6 on the sensor and this one at 44.2, so
    // the estimate runs late by the time it takes to climb that difference.
    const mode = new CoffeeMode(undefined, { plateauC: 45.61, runs: 1 });
    const boilAt = utc('08:29:03');
    const errors: number[] = [];
    for (const sample of second) {
      mode.push(sample);
      const view = mode.view(sample.time);
      if (view.state === 'heating' && view.boilEta !== null && sample.time >= utc('08:22:44') + 240 * SECOND) {
        errors.push((view.boilEta - boilAt) / SECOND);
      }
    }
    // From four minutes in (the boil came at 6 min 19 s). Before that the
    // climb was still speeding up and the estimate was up to two minutes late.
    expect(errors.length).toBeGreaterThan(15);
    expect(Math.max(...errors.map(Math.abs))).toBeLessThan(60);
    expect(mode.getCalibration().plateauC).toBeCloseTo(45.05, 1); // moved towards this run's 44.2
  });
});

describe('coffee mode on a recording of the sensor being handled', () => {
  it('sees no kettle in it', () => {
    const peak = Math.max(...handling.map((s) => s.value));
    expect(peak).toBeGreaterThan(33); // the recording really does contain warm hands
    const mode = new CoffeeMode();
    expect(replay(mode, handling)).toEqual([]);
    expect(mode.getCalibration().runs).toBe(0);
  });

  it('guesses "heating" only briefly, and never confirms it', () => {
    // The price of showing heating early: a warm hand moving in can look like
    // a burner for a few readings. In this half hour it happens twice.
    const mode = new CoffeeMode();
    let guessing = 0;
    let spells = 0;
    let before = 'idle';
    for (const sample of handling) {
      mode.push(sample);
      const view = mode.view(sample.time);
      expect(view.state === 'heating' && view.confirmed).toBe(false);
      if (view.state === 'heating') guessing++;
      if (view.state === 'heating' && before !== 'heating') spells++;
      before = view.state;
    }
    expect(spells).toBeLessThanOrEqual(2);
    expect(guessing).toBeLessThanOrEqual(8); // readings, about 5 s each
    expect(mode.view(handling[handling.length - 1]!.time).state).toBe('idle');
  });

  it('still finds the real run when it follows straight after', () => {
    const mode = new CoffeeMode();
    const events = replay(mode, [...handling, ...recording.filter((s) => s.time > handling[handling.length - 1]!.time)]);
    expect(events.filter((e) => e.type === 'heating')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'pour')).toHaveLength(1);
    expect(Math.abs(timeOf(events, 'pour') - SAID.pouring)).toBeLessThanOrEqual(5 * SECOND);
  });
});

describe('coffee mode on made-up curves', () => {
  const T0 = utc('12:00:00');
  const room = (seconds: number, start = T0): Sample[] => synth(start, seconds, () => 24.4);

  it('stays quiet when nothing is happening', () => {
    const mode = new CoffeeMode();
    expect(replay(mode, room(30 * 60))).toEqual([]);
    expect(mode.view(T0 + 30 * MINUTE).state).toBe('idle');
  });

  it('does not take someone standing at the stove for a lit burner', () => {
    const mode = new CoffeeMode();
    const samples = [
      ...room(5 * 60),
      // A warm body in view: up 2 degC for 90 s, then gone.
      ...synth(T0 + 305 * SECOND, 90, () => 26.4),
      ...room(5 * 60, T0 + 400 * SECOND),
    ];
    for (const sample of samples) {
      expect(mode.push(sample)).toEqual([]);
      expect(mode.view(sample.time).state).toBe('idle'); // standing still: not even a guess
    }
  });

  it('drops a guess when the warm thing stays but stops climbing', () => {
    const mode = new CoffeeMode();
    const arrive = T0 + 5 * MINUTE;
    const samples = [
      ...room(295),
      // Someone leans in over half a minute (climbing 3 degC), then stays put for five.
      ...synth(arrive, 30, (t) => 25.4 + 0.1 * t),
      ...synth(arrive + 35 * SECOND, 300, () => 28.4),
    ];
    const states = new Set<string>();
    let lastGuess = 0;
    for (const sample of samples) {
      expect(mode.push(sample)).toEqual([]);
      const view = mode.view(sample.time);
      states.add(view.state);
      if (view.state === 'heating') lastGuess = sample.time;
    }
    expect([...states].sort()).toEqual(['heating', 'idle']); // it did guess
    expect(lastGuess - arrive).toBeLessThanOrEqual(100 * SECOND); // and gave up once it went flat
    expect(mode.view(samples[samples.length - 1]!.time).state).toBe('idle');
  });

  // Lit at t=0: a 2 degC jump from the flame, then 2.3 degC a minute.
  const climb = (t: number): number => 26.4 + (2.3 / 60) * t;

  it('counts a burner turned off right at the boil, with no plateau to see', () => {
    const mode = new CoffeeMode();
    const lit = T0 + 5 * MINUTE;
    const boilSeconds = 500; // reaches 45.6
    const samples = [
      ...room(295),
      ...synth(lit, boilSeconds, climb),
      // Off at once: down 2 degC, then cooling slowly.
      ...synth(lit + (boilSeconds + 5) * SECOND, 120, (t) => 43.5 - 0.01 * t),
    ];
    const events = replay(mode, samples);
    expect(events.map((e) => e.type)).toEqual(['heating', 'boil', 'burner_off']);
    expect(Math.abs(timeOf(events, 'heating') - lit)).toBeLessThanOrEqual(10 * SECOND);
    expect(Math.abs(timeOf(events, 'burner_off') - (lit + 505 * SECOND))).toBeLessThanOrEqual(10 * SECOND);
    expect(events.find((e) => e.type === 'burner_off')!.detail.boiled).toBe(true);
    expect(mode.view(samples[samples.length - 1]!.time).state).toBe('resting');
    expect(mode.getCalibration().plateauC).toBeGreaterThan(44.5);
  });

  it('does not call it a boil when the burner goes off well short of where this kettle boils', () => {
    const mode = new CoffeeMode(undefined, { plateauC: 45.6, runs: 3 });
    const lit = T0 + 5 * MINUTE;
    const samples = [
      ...room(295),
      ...synth(lit, 240, climb), // reaches 35.6
      ...synth(lit + 245 * SECOND, 120, (t) => 33.6 - 0.01 * t),
    ];
    const events = replay(mode, samples);
    expect(events.map((e) => e.type)).toEqual(['heating', 'burner_off']);
    expect(events[1]!.detail.boiled).toBe(false);
    expect(mode.getCalibration()).toEqual({ plateauC: 45.6, runs: 3 });
  });

  it('times a steep started by hand, and closes the cycle on "done"', () => {
    const mode = new CoffeeMode({ steepSeconds: 210 });
    replay(mode, room(120));
    const poured = T0 + 3 * MINUTE;
    expect(mode.command(poured, 'pour')).toEqual([{ time: poured, type: 'pour', manual: true, detail: {} }]);
    expect(mode.view(poured + MINUTE)).toMatchObject({
      state: 'steeping',
      cycle: { pourAt: poured, pourManual: true, pressAt: poured + 210 * SECOND },
    });

    expect(mode.advance(poured + 209 * SECOND)).toEqual([]);
    expect(mode.advance(poured + 211 * SECOND).map((e) => [e.type, e.time])).toEqual([['press_due', poured + 210 * SECOND]]);
    expect(mode.view(poured + 215 * SECOND).state).toBe('press');

    const done = mode.command(poured + 220 * SECOND, 'done');
    expect(done.map((e) => e.type)).toEqual(['dismissed', 'cycle']);
    expect(done[1]!.detail).toMatchObject({
      how: 'done', pour_at: poured, pour_manual: true, press_at: poured + 210 * SECOND, pressed_at: null,
    });
    const after = mode.view(poured + 221 * SECOND);
    expect(after.state).toBe('idle');
    expect(after.lastCycle).toMatchObject({ pourAt: poured, endedAt: poured + 220 * SECOND });
  });

  it('moves the press time when the steep time is changed mid-steep', () => {
    const mode = new CoffeeMode({ steepSeconds: 210 });
    mode.command(T0, 'pour');
    mode.setConfig({ steepSeconds: 240 });
    expect(mode.view(T0 + SECOND).cycle.pressAt).toBe(T0 + 240 * SECOND);
    expect(mode.advance(T0 + 215 * SECOND)).toEqual([]);
    expect(mode.advance(T0 + 241 * SECOND).map((e) => e.type)).toEqual(['press_due']);
  });

  it('closes by itself if nobody says "done"', () => {
    const mode = new CoffeeMode({ steepSeconds: 60 });
    mode.command(T0, 'pour');
    const events = mode.advance(T0 + 11 * MINUTE + SECOND);
    expect(events.map((e) => e.type)).toEqual(['press_due', 'cycle']);
    expect(events[1]!.detail.how).toBe('timeout');
    expect(mode.view(T0 + 12 * MINUTE).state).toBe('idle');
  });

  it('starts the next round when the burner is lit again before "done" was tapped', () => {
    const mode = new CoffeeMode({ steepSeconds: 60 }, { plateauC: 45.6, runs: 2 });
    const samples = room(300);
    replay(mode, samples);
    const poured = T0 + 5 * MINUTE;
    mode.command(poured, 'pour');
    // Nobody taps Done. Three minutes later the kettle goes back on.
    const lit = poured + 3 * MINUTE;
    const events = replay(mode, [
      ...synth(poured + 5 * SECOND, 170, () => 24.4),
      ...synth(lit, 200, climb),
    ]);
    expect(events.map((e) => e.type)).toEqual(['press_due', 'cycle', 'heating']);
    expect(events[1]!.detail).toMatchObject({ how: 'next_started', pour_at: poured });
    expect(Math.abs(timeOf(events, 'heating') - lit)).toBeLessThanOrEqual(10 * SECOND);
    const view = mode.view(lit + 200 * SECOND);
    expect(view).toMatchObject({ state: 'heating', confirmed: true, cycle: { pourAt: null } });
    expect(view.lastCycle).toMatchObject({ pourAt: poured });
  });

  it('stays on "press now" when something warm passes while it waits', () => {
    const mode = new CoffeeMode({ steepSeconds: 60 });
    replay(mode, room(300));
    const poured = T0 + 5 * MINUTE;
    mode.command(poured, 'pour');
    const events = replay(mode, [
      ...synth(poured + 5 * SECOND, 170, () => 24.4),
      ...synth(poured + 180 * SECOND, 30, (t) => 25.4 + 0.1 * t),
      ...synth(poured + 215 * SECOND, 200, () => 28.4),
    ]);
    expect(events.map((e) => e.type)).toEqual(['press_due']);
    expect(mode.view(poured + 415 * SECOND).state).toBe('press');
  });

  it('can be reset from any point', () => {
    const mode = new CoffeeMode();
    mode.command(T0, 'pour');
    expect(mode.command(T0 + 10 * SECOND, 'reset').map((e) => e.type)).toEqual(['reset']);
    expect(mode.view(T0 + 11 * SECOND)).toMatchObject({ state: 'idle', cycle: { pourAt: null } });
    expect(mode.command(T0 + 12 * SECOND, 'reset')).toEqual([]);
    expect(mode.command(T0 + 13 * SECOND, 'nonsense')).toEqual([]);
  });
});

describe('modes in the hub', () => {
  const SENSOR = 'DF:97:10:AE:5E:42';
  const closers: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  function hub(startAt: number) {
    const clock = { now: startAt };
    const store = new Store(':memory:', 30);
    store.insertAll(
      recording.map((sample, i) => ({
        sensorId: SENSOR, seq: i, objectC: sample.value, ambientC: 25, source: 'ble' as const, rssi: -55, time: sample.time,
      })),
    );
    const ingest = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    const modes = new ModeManager(store, ingest, () => clock.now);
    modes.start();
    const app = buildServer({ ingest, store, modes, webDir: null, now: () => clock.now });
    closers.push(() => modes.stop(), () => app.close());
    return { clock, store, ingest, modes, app };
  }

  const json = { 'content-type': 'application/json' };

  it('switching a mode on reads back through the stored history', async () => {
    // Half a minute into the steep.
    const { app, store } = hub(utc('07:39:35'));
    const before = (await app.inject('/api/sensors')).json()[0];
    expect(before).toMatchObject({ mode: null, location: null, watching: null, name: SENSOR });

    const saved = await app.inject({
      method: 'PUT',
      url: `/api/sensors/${encodeURIComponent(SENSOR)}/settings`,
      headers: json,
      payload: { name: 'Stove', location: 'Kitchen, above the stove', watching: 'Gas kettle', mode: 'coffee', steep_seconds: 210 },
    });
    expect(saved.statusCode).toBe(200);
    const sensor = saved.json();
    expect(sensor).toMatchObject({
      name: 'Stove',
      location: 'Kitchen, above the stove',
      watching: 'Gas kettle',
      now_ms: utc('07:39:35'),
      mode: { id: 'coffee', state: 'steeping', steep_seconds: 210, kettle_away: false },
    });
    expect(Math.abs(sensor.mode.cycle.pour_at_ms - SAID.pouring)).toBeLessThanOrEqual(5 * SECOND);
    expect(sensor.mode.cycle.press_at_ms).toBe(sensor.mode.cycle.pour_at_ms + 210 * SECOND);
    expect(sensor.mode.plateau_c).toBeGreaterThan(45.3);

    const events = (await app.inject(`/api/sensors/${encodeURIComponent(SENSOR)}/events?from=2026-12-03T07:00:00Z&to=2026-12-03T08:00:00Z`)).json();
    expect(events.map((e: { type: string }) => e.type)).toEqual(['heating', 'boil', 'burner_off', 'pour', 'kettle_back']);
    expect(events[0]).toMatchObject({ manual: false, time: new Date(events[0].time_ms).toISOString() });

    const current = (await app.inject('/api/current')).json();
    expect(current).toMatchObject({ name: 'Stove', mode: 'coffee', mode_state: 'steeping' });
    expect(current.seconds_to_press).toBeGreaterThan(170);
    expect(current.seconds_to_press).toBeLessThan(185);

    expect(store.settings(SENSOR).calibration.coffee).toMatchObject({ runs: 1 });
  });

  it('survives a restart without counting the same boil twice or losing a button press', async () => {
    const first = hub(utc('07:40:00'));
    first.modes.update(SENSOR, { mode: 'coffee' });
    // The automatic pour was right, but say the person restarts the timer by hand.
    first.clock.now = utc('07:40:10');
    first.modes.command(SENSOR, 'pour');
    expect(first.modes.view(SENSOR)!.cycle).toMatchObject({ pourAt: utc('07:40:10'), pourManual: true });

    // A second hub on the same data, started later.
    const ingest = new Ingest(first.store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    const again = new ModeManager(first.store, ingest, () => utc('07:41:00'));
    again.start();
    closers.push(() => again.stop());
    expect(again.view(SENSOR)).toMatchObject({ state: 'steeping', cycle: { pourAt: utc('07:40:10'), pourManual: true } });
    expect(first.store.settings(SENSOR).calibration.coffee).toMatchObject({ runs: 1 });

    const types = first.store.events(SENSOR, utc('07:00:00'), utc('08:00:00')).map((e) => `${e.type}${e.manual ? '*' : ''}`);
    expect(types).toEqual(['heating', 'boil', 'burner_off', 'pour', 'kettle_back', 'kettle_lifted', 'kettle_back', 'pour*']);
  });

  it('runs the timer out with no readings arriving, and takes "done" from the page', async () => {
    const { app, clock, modes } = hub(utc('07:40:00'));
    modes.update(SENSOR, { mode: 'coffee' });
    const changes: string[] = [];
    modes.on('change', (id) => changes.push(id));

    clock.now = utc('07:42:40');
    (modes as unknown as { tick(): void }).tick();
    expect(changes).toEqual([SENSOR]);
    expect(modes.view(SENSOR)!.state).toBe('press');
    expect((await app.inject('/api/current')).json().seconds_to_press).toBeLessThan(0);

    const done = await app.inject({
      method: 'POST', url: `/api/sensors/${encodeURIComponent(SENSOR)}/command`, headers: json, payload: { action: 'done' },
    });
    expect(done.statusCode).toBe(200);
    expect(done.json().mode).toMatchObject({ state: 'idle' });
    expect(done.json().mode.last_cycle.ended_at_ms).toBe(utc('07:42:40'));
  });

  it('refuses bad settings and commands', async () => {
    const { app } = hub(utc('07:40:00'));
    const url = `/api/sensors/${encodeURIComponent(SENSOR)}`;
    const put = (payload: unknown) => app.inject({ method: 'PUT', url: `${url}/settings`, headers: json, payload: payload as object });
    expect((await put({ mode: 'ramen' })).statusCode).toBe(400);
    expect((await put({ steep_seconds: 2 })).statusCode).toBe(400);
    expect((await put({ location: 'x'.repeat(81) })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/sensors/00:00:00:00:00:00/settings', headers: json, payload: {} })).statusCode).toBe(404);

    const post = (payload: unknown) => app.inject({ method: 'POST', url: `${url}/command`, headers: json, payload: payload as object });
    expect((await post({ action: 'pour' })).statusCode).toBe(409); // no mode on
    expect((await post({ action: 'explode' })).statusCode).toBe(400);
    // A form post, which a page on another site could send without asking, is not accepted.
    const form = await app.inject({ method: 'POST', url: `${url}/command`, headers: { 'content-type': 'text/plain' }, payload: '{"action":"pour"}' });
    expect(form.statusCode).toBe(415);

    expect((await app.inject('/api/modes')).json()).toEqual([expect.objectContaining({ id: 'coffee', label: 'Coffee' })]);
  });

  it('applies a shorter steep time at once, even if that means the timer is already over', async () => {
    const { modes, store } = hub(utc('07:41:00')); // two minutes into a 3:30 steep
    modes.update(SENSOR, { mode: 'coffee' });
    expect(modes.view(SENSOR)!.state).toBe('steeping');
    modes.update(SENSOR, { steepSeconds: 90 });
    expect(modes.view(SENSOR)!.state).toBe('press');
    expect(store.events(SENSOR, utc('07:00:00'), utc('08:00:00')).map((e) => e.type)).toContain('press_due');
  });

  it('clears a mode and its panel when set back to none', async () => {
    const { modes } = hub(utc('07:40:00'));
    modes.update(SENSOR, { mode: 'coffee', location: '  Kitchen  ' });
    expect(modes.settings(SENSOR).location).toBe('Kitchen');
    modes.update(SENSOR, { mode: null, location: '' });
    expect(modes.view(SENSOR)).toBeNull();
    expect(modes.settings(SENSOR)).toMatchObject({ mode: null, location: null });
  });
});

// The next morning (2026-12-03, 17:54 UTC). The sensor had been taken down
// the evening before for a firmware update and put back, and it was switched
// on with the burner already lit, so the start of the climb is missing. The
// same kettle now read 58 degC at the boil instead of 45. Said in the chat:
// "boiling right now" at about 18:01:00, and that the page had been saying
// "any moment" for minutes; the pour finished about 5 s after the timer began.
const third: Sample[] = load('fixtures/kettle-gas-3.csv');

// A seasoned cast-iron frying pan on the same burner, the afternoon before:
// 23 to 77 degC in two minutes, burner turned down, pan lifted off.
const pan: Sample[] = load('fixtures/pan-cast-iron-1.csv');

describe('a run after the sensor was moved', () => {
  it('gives up the estimate once the reading is past the old boil level, and says so', () => {
    const mode = new CoffeeMode(undefined, { plateauC: 45.05, runs: 2 });
    const events: ModeEvent[] = [];
    let estimates = 0;
    for (const sample of third) {
      events.push(...mode.push(sample));
      const view = mode.view(sample.time);
      if (view.state !== 'heating') continue;
      if (view.boilEta !== null) estimates++;
      // The reading crossed 45 at 17:57:42 and 48 at about 17:58:25.
      if (sample.time < utc('17:57:30')) expect(view.levelPassed).toBe(false);
      if (sample.time >= utc('17:58:40')) {
        expect(view.levelPassed).toBe(true);
        expect(view.boilEta).toBeNull();
        expect(view.progress).toBeNull();
      }
    }
    expect(estimates).toBeGreaterThan(20); // it did estimate while the old level was still ahead
    expect(events.map((e) => e.type).slice(0, 4)).toEqual(['heating', 'boil', 'burner_off', 'pour']);
    // The reading levelled off at 18:00:34; the boil was called out loud at about 18:01:00.
    expect(timeOf(events, 'boil')).toBeGreaterThan(utc('18:00:20'));
    expect(timeOf(events, 'boil')).toBeLessThan(utc('18:01:00'));
    // A full-length climb to a new level replaces the old one outright.
    const learned = mode.getCalibration();
    expect(learned.plateauC).toBeGreaterThan(57.5);
    expect(learned.plateauC).toBeLessThan(58.7);
    expect(learned.runs).toBe(1);
  });

  it('estimates the same run well once it knows the new level', () => {
    const mode = new CoffeeMode(undefined, { plateauC: 58.13, runs: 1 });
    const boilAt = utc('18:00:38');
    const errors: number[] = [];
    for (const sample of third) {
      mode.push(sample);
      const view = mode.view(sample.time);
      if (view.state === 'heating' && sample.time >= utc('17:57:00') && sample.time <= utc('18:00:20')) {
        expect(view.levelPassed).toBe(false);
        expect(view.boilEta).not.toBeNull();
        errors.push((view.boilEta! - boilAt) / SECOND);
      }
    }
    expect(errors.length).toBeGreaterThan(80);
    expect(Math.max(...errors.map(Math.abs))).toBeLessThan(45);
  });

  it('learns nothing from a frying pan', () => {
    const mode = new CoffeeMode(undefined, { plateauC: 45.05, runs: 2 });
    replay(mode, pan);
    expect(mode.getCalibration()).toEqual({ plateauC: 45.05, runs: 2 });
  });
});

describe('pressing', () => {
  it('records when the coffee was really pressed', () => {
    const mode = new CoffeeMode({ steepSeconds: 210 });
    const poured = utc('12:00:00');
    mode.command(poured, 'pour');
    mode.advance(poured + 211 * SECOND);
    // Pressed 25 s after the timer said to.
    const pressed = mode.command(poured + 235 * SECOND, 'pressed');
    expect(pressed.map((e) => e.type)).toEqual(['pressed', 'cycle']);
    expect(pressed[1]!.detail).toMatchObject({ how: 'pressed', press_at: poured + 210 * SECOND, pressed_at: poured + 235 * SECOND });
    expect(mode.view(poured + 236 * SECOND).state).toBe('idle');
    expect(mode.view(poured + 236 * SECOND).lastCycle).toMatchObject({ pressedAt: poured + 235 * SECOND });
  });
});

describe('a sensor switched on after the burner was lit', () => {
  // Cut the start off a run that was seen from the start, and see whether
  // the lit time comes back. `ambient` is what the sensor's own temperature
  // was just before each run (24.57 and 24.71 degC, from the stored readings).
  const cut = (run: Sample[], from: number, ambient: number): Sample[] =>
    run.filter((sample) => sample.time >= from).map((sample) => ({ ...sample, ambient }));

  it('works the lit time out from the climb it did see', () => {
    for (const [run, lit, ambient] of [[recording, utc('07:28:27'), 24.57], [second, utc('08:22:44'), 24.71]] as const) {
      const events = replay(new CoffeeMode(), cut(run, lit + 90 * SECOND, ambient));
      const heating = events.find((e) => e.type === 'heating')!;
      expect(heating.detail).toMatchObject({ estimated: true, seen_from: cut(run, lit + 90 * SECOND, ambient)[0]!.time });
      // Without this it would be put at the first reading or later: 90 s or more late.
      expect(Math.abs(heating.time - lit)).toBeLessThan(45 * SECOND);
      expect(events.find((e) => e.type === 'cycle')?.detail.heating_estimated ?? true).toBe(true);
    }
  });

  it('does so for the morning run that showed the problem', () => {
    const mode = new CoffeeMode(undefined, { plateauC: 58.13, runs: 1 });
    const events = replay(mode, third);
    const heating = events.find((e) => e.type === 'heating')!;
    expect(heating.detail.estimated).toBe(true);
    // The first reading was at 17:53:57, already 6 degC above the sensor's own temperature.
    expect(heating.time).toBeGreaterThan(utc('17:53:00'));
    expect(heating.time).toBeLessThanOrEqual(utc('17:53:57'));
    expect(timeOf(events, 'boil')).toBeGreaterThan(utc('18:00:20'));
  });

  it('leaves a run seen from the start alone', () => {
    // The whole of the first run, now with the sensor's temperature alongside.
    const events = replay(new CoffeeMode(), recording.map((sample) => ({ ...sample, ambient: 24.57 })));
    const heating = events.find((e) => e.type === 'heating')!;
    expect(heating.detail.estimated).toBeUndefined();
    expect(Math.abs(heating.time - utc('07:28:27'))).toBeLessThan(15 * SECOND);
  });

  it('does not mistake a stove still warm from earlier for a lit burner', () => {
    // Switched on reading 1.3 degC above its own temperature (a warm grate),
    // and the burner is lit two minutes later.
    const mode = new CoffeeMode();
    const start = utc('12:00:00');
    const samples: Sample[] = [];
    for (let t = 0; t < 120; t += 2) samples.push({ time: start + t * SECOND, value: 24.3, ambient: 23 });
    for (let t = 0; t < 400; t += 2) samples.push({ time: start + (120 + t) * SECOND, value: 26.3 + 0.04 * t, ambient: 23 + t / 400 });
    const heating = replay(mode, samples).find((e) => e.type === 'heating')!;
    expect(heating.detail.estimated).toBeUndefined();
    expect(Math.abs(heating.time - (start + 120 * SECOND))).toBeLessThan(15 * SECOND);
  });
});

describe('something warm that is not a burner', () => {
  // 2026-12-03, 19:30 UTC: masking tape being stuck on an electric kettle at
  // the edge of the sensor's view. Hands in view for half a minute, then the
  // kettle on its own, now reading 1.8 degC higher than before. One reading
  // every 2 s, as recorded. The page showed "Heating" for 55 s.
  const readings = [
    26.31, 26.61, 26.77, 26.41, 26.71, 27.15, 27.23, 26.93, 26.67, 26.55, 26.49, 26.49, 29.85, 30.25, 29.99, 30.03, 28.79,
    29.77, 30.05, 29.97, 30.31, 30.05, 30.51, 30.43, 29.85, 28.63, 28.17, 28.23, 28.19, 28.25, 28.05, 28.13, 28.17, 27.91,
    28.23, 28.17, 28.17, 28.13, 28.11, 28.17, 28.17, 28.19, 28.13, 28.31, 28.31, 28.19, 28.11, 28.37, 28.19, 28.11, 28.25,
    28.05, 28.17, 28.25, 28.17, 28.19, 28.19, 28.39, 28.33, 28.19, 28.07, 28.51, 28.33, 28.19, 28.05, 28.25, 28.33, 28.31,
  ];
  const start = utc('19:30:20');
  const quiet: Sample[] = [];
  for (let t = 180; t > 0; t -= 2) quiet.push({ time: start - t * SECOND, value: 26.4 + 0.1 * Math.sin(t) });
  const samples = [...quiet, ...readings.map((value, i) => ({ time: start + i * 2 * SECOND, value }))];

  it('is let go within seconds of dropping back, not after a minute', () => {
    const mode = new CoffeeMode(undefined, { plateauC: 58.13, runs: 1 });
    let shownHeating = 0;
    const events: ModeEvent[] = [];
    for (const sample of samples) {
      events.push(...mode.push(sample));
      if (mode.view(sample.time).state === 'heating') shownHeating += 2;
    }
    expect(events).toEqual([]); // nothing was ever confirmed or recorded
    expect(mode.view(samples[samples.length - 1]!.time).state).toBe('idle');
    expect(shownHeating).toBeLessThanOrEqual(12); // seconds; it was 55
  });

  it('is let go when it simply stays put', () => {
    // The same jump, but whatever it is then stays exactly where it is.
    const still = [...quiet, ...Array.from({ length: 60 }, (_, i) => ({ time: start + i * 2 * SECOND, value: i < 12 ? 26.5 : 29.9 + 0.012 * i + 0.1 * Math.sin(i) }))];
    const mode = new CoffeeMode();
    let shownHeating = 0;
    for (const sample of still) {
      mode.push(sample);
      if (mode.view(sample.time).state === 'heating') shownHeating += 2;
    }
    expect(mode.view(still[still.length - 1]!.time).state).toBe('idle');
    expect(shownHeating).toBeLessThanOrEqual(30);
  });
});
