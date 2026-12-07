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

// 2026-12-06, 18:20 to 18:50 UTC: coffee, and then the kettle put back on for
// more hot water while the coffee was still brewing. Kettle lifted for the
// coffee at 18:34:29, back (topped up with cold water) at 18:35:04, burner
// relit at about 18:36:55, "press now" due at 18:38:12, kettle lifted again
// at 18:40:51 and back 11 s later without being topped up. The hub as it then
// was dropped "press now" for "heating" at 18:39:06, never recorded the press,
// and started a second brew timer for the hot water.
const eighth: Sample[] = load('fixtures/kettle-gas-8.csv');

function replay(mode: CoffeeMode, samples: Sample[]): ModeEvent[] {
  return samples.flatMap((sample) => mode.push(sample));
}

/** Feeds a recording to a mode a stretch at a time, so that it can be looked at, or told something, part way through. */
function player(mode: CoffeeMode, samples: Sample[]) {
  let next = 0;
  const events: ModeEvent[] = [];
  return {
    events,
    /** Feeds every reading up to `time` and returns what the page would then show. */
    to(time: number) {
      while (next < samples.length && samples[next]!.time <= time) events.push(...mode.push(samples[next++]!));
      return mode.view(time);
    },
    /** Something done on the page at `time`. */
    tap(time: number, action: string, target?: number | 'kettle') {
      this.to(time);
      const made = mode.command(time, action, target);
      events.push(...made);
      return made;
    },
  };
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
      'heating', 'boil', 'burner_off', 'pour', 'brew', 'kettle_back', 'kettle_lifted', 'kettle_back', 'press_due',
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

  it('says press 3 min 30 s after the pour is over', () => {
    const mode = new CoffeeMode({ steepSeconds: 210 });
    const events = replay(mode, recording);
    // The kettle is lifted, and the water takes a few seconds to go in: with
    // nothing known yet about this household's pours, 7 s. The brew is timed
    // from there, not from the lift.
    expect(timeOf(events, 'brew')).toBe(timeOf(events, 'pour') + 7 * SECOND);
    expect(timeOf(events, 'press_due')).toBe(timeOf(events, 'brew') + 210 * SECOND);
    expect(mode.view(utc('07:44:00')).state).toBe('press');
    expect(mode.view(utc('07:41:00')).cycle).toMatchObject({ brewAt: timeOf(events, 'brew'), pressAt: timeOf(events, 'brew') + 210 * SECOND });
    // The kettle came back to the stove 13 s after it was lifted; that is remembered for next time.
    expect(mode.getCalibration().awayMs).toBeGreaterThan(11_000);
    expect(mode.getCalibration().awayMs).toBeLessThan(16_000);
  });

  it('shows the pour while it is going on, then the brew', () => {
    const mode = new CoffeeMode({ steepSeconds: 210 });
    let lifted = 0;
    for (const sample of recording) {
      lifted = mode.push(sample).find((e) => e.type === 'pour')?.time ?? 0;
      if (lifted) break;
    }
    expect(lifted).toBeGreaterThan(0);
    const stateAt = (seconds: number): string => {
      mode.advance(lifted + seconds * SECOND);
      return mode.view(lifted + seconds * SECOND).state;
    };
    expect(stateAt(3)).toBe('pouring');
    // While it pours, the press time already counts from when the pour will be over.
    expect(mode.view(lifted + 3 * SECOND).cycle).toMatchObject({ brewAt: null, pressAt: lifted + 217 * SECOND });
    expect(stateAt(6.9)).toBe('pouring');
    expect(stateAt(7.1)).toBe('steeping');
    expect(mode.view(lifted + 8 * SECOND).cycle).toMatchObject({ brewAt: lifted + 7 * SECOND, pressAt: lifted + 217 * SECOND });
  });

  it('times the pour from how long the kettle is usually away', () => {
    // Usually away 18 s (lifted, poured, topped up, put back): the pour is over halfway, at 9 s.
    const usual = new CoffeeMode({ steepSeconds: 210 }, { plateauC: 45.6, runs: 1, awayMs: 18_000 });
    const events = replay(usual, recording);
    expect(timeOf(events, 'brew')).toBe(timeOf(events, 'pour') + 9 * SECOND);
    // Away 30 s, as on the later recorded runs: 15 s. On this recording the
    // kettle is back on the stove before that; the pour keeps the length it
    // was given when the kettle was lifted, and the quicker return is learned
    // for next time.
    const longer = replay(new CoffeeMode(undefined, { plateauC: 45.6, runs: 1, awayMs: 30_000 }), recording);
    expect(timeOf(longer, 'brew')).toBe(timeOf(longer, 'pour') + 15 * SECOND);
    expect(timeOf(longer, 'kettle_back')).toBeLessThan(timeOf(longer, 'brew'));
    // Never under 5 s or over 20 s, however short or long the kettle is away.
    const quick = replay(new CoffeeMode(undefined, { plateauC: 45.6, runs: 1, awayMs: 6_000 }), recording);
    expect(timeOf(quick, 'brew')).toBe(timeOf(quick, 'pour') + 5 * SECOND);
    const slow = replay(new CoffeeMode(undefined, { plateauC: 45.6, runs: 1, awayMs: 60_000 }), recording);
    expect(timeOf(slow, 'brew')).toBe(timeOf(slow, 'pour') + 20 * SECOND);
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
    expect(events().map((e) => e.type)).toEqual(['heating', 'boil', 'burner_off', 'pour', 'brew', 'kettle_back', 'press_due']);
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

  it('keeps "press now" up when the burner is lit again before anyone has tapped it', () => {
    const mode = new CoffeeMode({ steepSeconds: 60 }, { plateauC: 45.6, runs: 2 });
    const samples = room(300);
    replay(mode, samples);
    const poured = T0 + 5 * MINUTE;
    mode.command(poured, 'pour');
    // Nobody taps Pressed. Three minutes later the kettle goes back on.
    const lit = poured + 3 * MINUTE;
    const events = replay(mode, [
      ...synth(poured + 5 * SECOND, 170, () => 24.4),
      ...synth(lit, 200, climb),
    ]);
    // The brew is not closed for it: it is still waiting to be pressed.
    expect(events.map((e) => e.type)).toEqual(['press_due', 'heating']);
    expect(Math.abs(timeOf(events, 'heating') - lit)).toBeLessThanOrEqual(10 * SECOND);
    const view = mode.view(lit + 200 * SECOND);
    expect(view).toMatchObject({ state: 'press', confirmed: true, cycle: { pourAt: poured, pressAt: poured + MINUTE } });
    expect(view.kettle).toMatchObject({ state: 'heating', forWater: true, heatingAt: timeOf(events, 'heating') });
    expect(view.brews).toHaveLength(1);

    // Pressed, late: recorded with the time it really was.
    const pressed = mode.command(lit + 210 * SECOND, 'pressed');
    expect(pressed.map((e) => e.type)).toEqual(['pressed', 'cycle']);
    expect(pressed[1]!.detail).toMatchObject({ how: 'pressed', pour_at: poured, pressed_at: lit + 210 * SECOND });
    // The kettle is now the only thing going on, and still for hot water.
    expect(mode.view(lit + 211 * SECOND)).toMatchObject({ state: 'heating', brews: [], kettle: { state: 'heating', forWater: true } });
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

  function hub(startAt: number, samples: Sample[] = recording) {
    const clock = { now: startAt };
    const store = new Store(':memory:', 30);
    store.insertAll(
      samples.map((sample, i) => ({
        sensorId: SENSOR, seq: i, objectC: sample.value, ambientC: sample.ambient ?? 25, source: 'ble' as const, rssi: -55, time: sample.time,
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
    expect(sensor.mode.cycle.brew_at_ms).toBe(sensor.mode.cycle.pour_at_ms + 7 * SECOND);
    expect(sensor.mode.cycle.press_at_ms).toBe(sensor.mode.cycle.brew_at_ms + 210 * SECOND);
    expect(sensor.mode.plateau_c).toBeGreaterThan(45.3);

    const events = (await app.inject(`/api/sensors/${encodeURIComponent(SENSOR)}/events?from=2026-12-03T07:00:00Z&to=2026-12-03T08:00:00Z`)).json();
    expect(events.map((e: { type: string }) => e.type)).toEqual(['heating', 'boil', 'burner_off', 'pour', 'brew', 'kettle_back']);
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
    expect(types).toEqual(['heating', 'boil', 'burner_off', 'pour', 'brew', 'kettle_back', 'kettle_lifted', 'kettle_back', 'pour*']);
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

  it('keeps two brews apart through the page, the store and a restart', async () => {
    const at = (hms: string): number => Date.parse(`2026-12-06T${hms}Z`);
    // The eighth recording, half a minute after the kettle was lifted for hot water.
    const { app, clock, modes, store } = hub(at('18:41:20'), eighth);
    modes.update(SENSOR, { mode: 'coffee' });
    const url = `/api/sensors/${encodeURIComponent(SENSOR)}/command`;
    const post = (payload: object) => app.inject({ method: 'POST', url, headers: json, payload });

    const before = (await app.inject('/api/sensors')).json()[0].mode;
    expect(before).toMatchObject({ state: 'press', kettle: { state: 'idle', for_water: false }, brews: [{ state: 'press' }] });
    expect(Math.abs(before.water_pour.at_ms - at('18:40:51'))).toBeLessThanOrEqual(2 * SECOND);
    const first: number = before.brews[0].id;
    const water: number = before.water_pour.id;
    // What is easy to poll says the same as the page's first line.
    expect((await app.inject('/api/current')).json()).toMatchObject({ mode_state: 'press' });

    // "That was a brew: time it".
    const claimed = (await post({ action: 'brew_pour', brew: water })).json().mode;
    expect(claimed.water_pour).toBeNull();
    expect(claimed.brews.map((brew: { id: number; state: string }) => [brew.id, brew.state])).toEqual([[first, 'press'], [water, 'steeping']]);
    expect(claimed.brews[1].cycle.pour_at_ms).toBe(before.water_pour.at_ms);

    // "Pressed" on the first.
    clock.now = at('18:41:40');
    const pressed = (await post({ action: 'pressed', brew: first })).json().mode;
    expect(pressed).toMatchObject({ state: 'steeping', brews: [{ id: water, state: 'steeping' }] });
    expect(pressed.last_cycle).toMatchObject({ pressed_at_ms: at('18:41:40') });
    expect((await app.inject('/api/current')).json().seconds_to_press).toBe(Math.round((claimed.brews[1].cycle.press_at_ms - at('18:41:40')) / 1000));

    // Each tap is stored with what it was tapped on ...
    const taps = store.events(SENSOR, at('18:00:00'), at('19:00:00'), 'manual');
    expect(taps.map((e) => [e.type, e.detail])).toEqual([
      ['brew_claimed', { pour_at: before.water_pour.at_ms }],
      ['pressed', { brew: first }],
    ]);

    // ... so a hub started later on the same data comes to the same place.
    const ingest = new Ingest(store, { dedupWindowMs: 60_000, staleAfterMs: 60_000 });
    const again = new ModeManager(store, ingest, () => at('18:42:30'));
    again.start();
    closers.push(() => again.stop());
    const rebuilt = again.view(SENSOR)!;
    expect(rebuilt.brews.map((brew) => [brew.id, brew.state])).toEqual([[water, 'steeping']]);
    expect(rebuilt).toMatchObject({ state: 'steeping', waterPour: null, cycle: { pourAt: before.water_pour.at_ms } });
    // One line in the history for the coffee, with when it was really pressed; none yet for the second brew.
    const cycles = store.events(SENSOR, at('18:00:00'), at('19:00:00')).filter((e) => e.type === 'cycle');
    expect(cycles.map((e) => [e.detail.how, e.detail.pressed_at])).toEqual([['pressed', at('18:41:40')]]);

    // Bad targets are refused with a reason; one for a brew that has gone changes nothing.
    expect((await post({ action: 'pressed', brew: 'first' })).statusCode).toBe(400);
    expect((await post({ action: 'reset', target: 'stove' })).statusCode).toBe(400);
    const gone = await post({ action: 'pressed', brew: first });
    expect(gone.statusCode).toBe(200);
    expect(gone.json().mode.brews).toHaveLength(1);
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
    // The price of calling the boil the moment the reading reaches the level:
    // on this run it reaches the old level in mid-climb, so the boil is called
    // wrongly at 17:57:38 and taken back 46 s later, 3 degC further up. The
    // real one is then found by the climb stopping.
    expect(events.map((e) => e.type).slice(0, 6)).toEqual(['heating', 'boil', 'boil_withdrawn', 'boil', 'burner_off', 'pour']);
    const [wrong, real] = events.filter((e) => e.type === 'boil');
    expect(wrong!.detail).toMatchObject({ early: true, by: 'level' });
    expect(timeOf(events, 'boil_withdrawn') - wrong!.time).toBeLessThan(60 * SECOND);
    // The reading levelled off at 18:00:34; the boil was called out loud at about 18:01:00.
    expect(real!.time).toBeGreaterThan(utc('18:00:20'));
    expect(real!.time).toBeLessThan(utc('18:01:00'));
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

// The fourth kettle run (2026-12-03, 22:25 UTC), after the sensor had been
// nudged again at midday: the same boil now read 51 degC, not 58. Said in the
// chat at about 22:33:20: "its boiling now but we still have 3 minutes left
// on the estimated boil". The kettle was poured straight from the boil and
// was away from the stove for 41 s.
const fourth: Sample[] = load('fixtures/kettle-gas-4.csv');

// Minutes before that run: the same kettle on the same burner with no water
// in it, lifted off after 100 s.
const empty: Sample[] = load('fixtures/kettle-empty-1.csv');

describe('the estimate, with both a level and a usual time known', () => {
  // What three earlier runs would have taught: boil level 58.1 (from the sensor's
  // old position), 7 min 17 s from lit to boil, climbing 4.5 degC a minute.
  const learned = { plateauC: 58.13, runs: 1, boilMs: 437_000, climbPerMin: 4.5 };

  it('runs long for one run after the sensor is moved to where the kettle reads lower, then knows the new level', () => {
    const mode = new CoffeeMode(undefined, learned);
    const boilAt = utc('22:32:47');
    const late: number[] = [];
    const events: ModeEvent[] = [];
    for (const sample of fourth) {
      events.push(...mode.push(sample));
      const view = mode.view(sample.time);
      if (view.state !== 'heating' || sample.time < utc('22:29:00')) continue;
      // Aimed at 58 degC, a level this run never reaches. The usual time
      // (22:32:34) would have been right here, and wrong the next afternoon
      // when the kettle was fuller; the level is what is right on every run
      // but this one.
      expect(view.etaBasis).toBe('level');
      late.push((view.boilEta! - boilAt) / SECOND);
      expect(view.tooFast).toBe(false);
    }
    expect(late.length).toBeGreaterThan(60);
    expect(Math.min(...late)).toBeGreaterThan(120);
    // The boil itself is still found, by the climb stopping.
    expect(Math.abs(timeOf(events, 'boil') - boilAt)).toBeLessThan(20 * SECOND);

    // A full-length run to a quite different level: the level and the rate of
    // climb are taken outright, even with the old level seen only once; the
    // time is averaged with what was known.
    const after = mode.getCalibration();
    expect(after.plateauC).toBeGreaterThan(50);
    expect(after.plateauC).toBeLessThan(52);
    expect(after.runs).toBe(1);
    expect(after.climbPerMin).toBeGreaterThan(2.1);
    expect(after.climbPerMin).toBeLessThan(2.7);
    expect(after.boilMs).toBeGreaterThan(437_000);
    expect(after.boilMs).toBeLessThan(455_000);
    // Lifted to pour and back 41 s later: remembered, for timing the pour next time.
    expect(after.awayMs).toBeGreaterThan(38_000);
    expect(after.awayMs).toBeLessThan(44_000);
  });

  it('goes by the usual time once the reading has passed the old level', () => {
    // The third run again, now also knowing the first two took 8 min 39 s and 6 min 18 s.
    const mode = new CoffeeMode(undefined, { plateauC: 45.05, runs: 2, boilMs: 448_000, climbPerMin: 2.4 });
    const boilAt = utc('18:00:34');
    let byTime = 0;
    for (const sample of third) {
      mode.push(sample);
      const view = mode.view(sample.time);
      if (view.state !== 'heating') continue;
      // A sensor moved closer makes an ordinary run look fast, but not empty-kettle fast.
      expect(view.tooFast).toBe(false);
      if (sample.time < utc('17:58:40')) continue;
      expect(view.levelPassed).toBe(true);
      expect(view.etaBasis).toBe('time');
      expect(Math.abs(view.boilEta! - boilAt)).toBeLessThan(60 * SECOND);
      byTime++;
    }
    expect(byTime).toBeGreaterThan(40);
  });

  it('keeps to the level when it agrees with the usual time', () => {
    // The second run: same place as the first, a little less water. Knowing the first took 8 min 39 s.
    const mode = new CoffeeMode(undefined, { plateauC: 45.61, runs: 1, boilMs: 519_000, climbPerMin: 2.3 });
    const bases = new Set<string | null>();
    for (const sample of second) {
      mode.push(sample);
      const view = mode.view(sample.time);
      if (view.state === 'heating' && view.boilEta !== null) bases.add(view.etaBasis);
      if (view.state === 'heating') expect(view.tooFast).toBe(false);
    }
    expect([...bases]).toEqual(['level']);
  });
});

describe('an empty kettle', () => {
  it('is flagged within a minute and a half of lighting', () => {
    // With water, from where the sensor now is, this kettle climbs 2.4 degC a minute.
    const mode = new CoffeeMode(undefined, { plateauC: 51, runs: 1, boilMs: 440_000, climbPerMin: 2.4 });
    let flaggedAt = 0;
    for (const sample of empty) {
      mode.push(sample);
      if (!flaggedAt && mode.view(sample.time).tooFast) flaggedAt = sample.time;
    }
    expect(flaggedAt).toBeGreaterThan(utc('22:21:50')); // not in the first minute, where lighting looks fast
    expect(flaggedAt).toBeLessThan(utc('22:22:25')); // lit 22:20:51; lifted off at 22:22:54
  });

  it('is not flagged before the usual climb of the kettle is known', () => {
    const mode = new CoffeeMode(undefined, { plateauC: 51, runs: 1 });
    for (const sample of empty) {
      mode.push(sample);
      expect(mode.view(sample.time).tooFast).toBe(false);
    }
  });

  it('is not what the runs with water look like', () => {
    for (const [run, usual] of [[recording, 2.3], [second, 2.3], [fourth, 2.4]] as const) {
      const mode = new CoffeeMode(undefined, { plateauC: 45.6, runs: 1, climbPerMin: usual });
      for (const sample of run) {
        mode.push(sample);
        expect(mode.view(sample.time).tooFast).toBe(false);
      }
    }
  });
});

// The next afternoon, from the same place: a fuller, colder kettle that took
// 9 min 30 s against 7 min 30 s. The person at the stove put the boil "around
// 9:30" after lighting (lit 23:51:00, so 00:00:30); the page had shown no
// estimate for the last minute and a half and called the boil at 00:01:18.
const fifth: Sample[] = load('fixtures/kettle-gas-5.csv');

describe('calling the boil from the level this kettle boils at', () => {
  const SAID_BOILING = Date.parse('2026-12-04T00:00:30Z');
  // What the fourth run taught.
  const learned = { plateauC: 50.54, runs: 1, boilMs: 450_000, climbPerMin: 2.39, awayMs: 41_000 };

  it('calls a boil that rounds off slowly when it was said to boil, not most of a minute later', () => {
    const mode = new CoffeeMode(undefined, learned);
    let calledAt = 0;
    let early = false;
    const errors: number[] = [];
    for (const sample of fifth) {
      for (const event of mode.push(sample)) {
        if (event.type === 'boil') {
          calledAt = sample.time;
          early = event.detail.early === true;
        }
      }
      const view = mode.view(sample.time);
      if (view.state !== 'heating' || view.boilEta === null) continue;
      // The usual time (7 min 30 s) was two minutes out for this kettle; the level was not.
      expect(view.etaBasis).toBe('level');
      if (sample.time >= SAID_BOILING - 3 * MINUTE) errors.push((view.boilEta - SAID_BOILING) / SECOND);
    }
    expect(early).toBe(true);
    expect(Math.abs(calledAt - SAID_BOILING)).toBeLessThan(15 * SECOND);
    // An estimate all the way to the boil, never more than a minute out in the last three.
    expect(errors.length).toBeGreaterThan(70);
    expect(Math.max(...errors.map(Math.abs))).toBeLessThan(60);

    // What is learned is where the reading stood once the climb had stopped
    // (49.8), not the level it was called at (49.0) and not the middle of the
    // boil, during which the reading crept up to 51.
    const after = mode.getCalibration();
    const taught = (after.plateauC! - 0.6 * learned.plateauC) / 0.4;
    expect(taught).toBeGreaterThan(49.5);
    expect(taught).toBeLessThan(50.2);
    expect(after.runs).toBe(2);
  });

  it('still waits for the climb to stop when no level is known', () => {
    const mode = new CoffeeMode();
    const events = replay(mode, fifth);
    const boil = events.find((e) => e.type === 'boil')!;
    expect(boil.detail.early).toBeUndefined();
    expect(mode.getCalibration().plateauC).toBeGreaterThan(49.5);
    expect(mode.getCalibration().plateauC).toBeLessThan(50.2);
  });

  // Made-up runs: 25 degC, lit at 60 s (2 degC at once), then 2.4 degC a minute.
  const T0 = utc('09:00:00');
  const known = { plateauC: 50, runs: 2, boilMs: 575_000, climbPerMin: 2.4 };
  const climbTo = (level: number, t: number): number => (t < 60 ? 25 : Math.min(level, 27 + ((t - 60) / 60) * 2.4));
  const flatFrom = 60 + ((50 - 27) / 2.4) * 60; // 635 s

  function callTime(samples: Sample[]): number {
    const mode = new CoffeeMode(undefined, known);
    for (const sample of samples) {
      if (mode.push(sample).some((e) => e.type === 'boil')) return (sample.time - T0) / SECOND;
    }
    throw new Error('no boil');
  }

  it('teaches no level when the burner goes off seconds after an early call', () => {
    const called = callTime(synth(T0, 900, (t) => climbTo(50, t)));
    // Sooner than the stall rule could: within half a minute of the climb stopping.
    expect(called).toBeGreaterThan(flatFrom - 15);
    expect(called).toBeLessThan(flatFrom + 30);

    const mode = new CoffeeMode(undefined, known);
    const events = replay(mode, synth(T0, 900, (t) => climbTo(50, t) - (t >= called + 10 ? 2.5 : 0)));
    expect(events.map((e) => e.type)).toEqual(['heating', 'boil', 'burner_off']);
    // Ten seconds of boiling, all of it possibly from just under the boil: the level stays as it was.
    expect(mode.getCalibration()).toMatchObject({ plateauC: 50, runs: 2 });
    // How long the kettle took is still taken in.
    expect(mode.getCalibration().boilMs).not.toBe(known.boilMs);
  });

  it('teaches the level once the climb has been seen to stop', () => {
    const called = callTime(synth(T0, 900, (t) => climbTo(50.6, t)));
    const mode = new CoffeeMode(undefined, known);
    replay(mode, synth(T0, 900, (t) => climbTo(50.6, t) - (t >= called + 90 ? 2.5 : 0)));
    const after = mode.getCalibration();
    expect(after.runs).toBe(3);
    // 0.6 of the old level and 0.4 of the 50.6 it settled at.
    expect(after.plateauC).toBeGreaterThan(50.1);
    expect(after.plateauC).toBeLessThan(50.4);
  });

  it('takes an early call back when the reading climbs on, and finds the real boil later', () => {
    // The climb pauses for 25 s at 49, a degree short of the old level, then
    // goes on to 58: the sensor has been moved and the pause was not the boil.
    const pauseAt = 60 + ((49 - 27) / 2.4) * 60;
    const curve = (t: number): number => {
      if (t < pauseAt) return climbTo(49, t);
      if (t < pauseAt + 25) return 49;
      const up = Math.min(58, 49 + ((t - pauseAt - 25) / 60) * 2.4);
      return t >= pauseAt + 25 + 225 + 120 ? up - 2.5 : up;
    };
    const mode = new CoffeeMode(undefined, known);
    const events = replay(mode, synth(T0, pauseAt + 25 + 225 + 180, curve));
    expect(events.map((e) => e.type)).toEqual(['heating', 'boil', 'boil_withdrawn', 'boil', 'burner_off']);
    const boils = events.filter((e) => e.type === 'boil');
    expect(boils[0]!.detail.early).toBe(true);
    // The real one: where the climb to 58 stopped.
    expect((boils[1]!.time - T0) / SECOND).toBeGreaterThan(pauseAt + 25 + 225 - 15);
    expect((boils[1]!.time - T0) / SECOND).toBeLessThan(pauseAt + 25 + 225 + 30);
    // A full-length climb to a quite different level: learned outright.
    expect(mode.getCalibration().plateauC).toBeGreaterThan(57.5);
    expect(mode.getCalibration().plateauC).toBeLessThan(58.5);
    expect(mode.getCalibration().runs).toBe(1);
  });
});

// An hour later, after the sensor was moved again and its mount changed: the
// same boil now read 46.5 degC where it had read 50. The page showed "1 min"
// to go, then "Boiling" with the clock already at 0:38. The person at the
// stove said afterwards that it had begun to boil about when the hub put it,
// 01:03:14, which was 34 s before the hub said so.
const sixth: Sample[] = load('fixtures/kettle-gas-6.csv');

describe('saying the boil is coming before it can be called', () => {
  const BEGAN = Date.parse('2026-12-04T01:03:14Z');

  /** When "coming to the boil" was first and last shown, and what was shown on the reading before the boil was called. */
  function watch(mode: CoffeeMode, samples: Sample[]): { from: number; to: number; calledAt: number; before: boolean } {
    let from = 0;
    let to = 0;
    let calledAt = 0;
    let before = false;
    for (const sample of samples) {
      const events = mode.push(sample);
      if (!calledAt && events.some((e) => e.type === 'boil')) calledAt = sample.time;
      const coming = mode.view(sample.time).comingToBoil;
      if (coming && !from) from = sample.time;
      if (coming) to = sample.time;
      if (!calledAt) before = coming;
    }
    return { from, to, calledAt, before };
  }

  it('says so from a little before the boil until it is called, when the level is known', () => {
    const seen = watch(new CoffeeMode(undefined, { plateauC: 46.45, runs: 1 }), sixth);
    // Within a degree of the level a quarter of a minute before the boil began...
    expect(seen.from).toBeGreaterThan(BEGAN - 30 * SECOND);
    expect(seen.from).toBeLessThan(BEGAN);
    // ... and it stays up until "Boiling" replaces it, which is as the boil begins:
    // the reading reaches the level, with no wait for the climb to be seen to stop.
    expect(seen.before).toBe(true);
    expect(seen.calledAt - seen.to).toBeLessThanOrEqual(2 * SECOND);
    expect(Math.abs(seen.calledAt - BEGAN)).toBeLessThan(10 * SECOND);
  });

  it('falls back on the climb slowing when the boil reads lower than the level', () => {
    // The fifth run with the level the fourth taught (50.54): this boil read
    // 0.7 degC lower and never got there in time. Said to be boiling at 00:00:30.
    const mode = new CoffeeMode(undefined, { plateauC: 50.54, runs: 1 });
    const boil = replay(mode, fifth).find((e) => e.type === 'boil')!;
    expect(boil.detail).toMatchObject({ early: true, by: 'slowing' });
    expect(Math.abs(boil.time - Date.parse('2026-12-04T00:00:30Z'))).toBeLessThan(15 * SECOND);
  });

  it('calls it up to a quarter of a minute early when the boil reads a little higher than the level', () => {
    // The fourth run with the level the fifth taught (49.81): this boil read 0.7 degC higher.
    const mode = new CoffeeMode(undefined, { plateauC: 49.81, runs: 1 });
    const events = replay(mode, fourth);
    const boil = events.find((e) => e.type === 'boil')!;
    expect(boil.detail).toMatchObject({ early: true, by: 'level' });
    const began = utc('22:32:47');
    expect(began - boil.time).toBeGreaterThan(0);
    expect(began - boil.time).toBeLessThan(25 * SECOND);
    // Not taken back: it was the boil, a little early.
    expect(events.some((e) => e.type === 'boil_withdrawn')).toBe(false);
  });

  it('says so once the climb slows, in place of a countdown, when the level no longer fits', () => {
    // As it ran: aimed at 50.25, a level this run never reached.
    const seen = watch(new CoffeeMode(undefined, { plateauC: 50.25, runs: 2 }), sixth);
    expect(seen.from).toBeGreaterThan(BEGAN);
    expect(seen.calledAt - seen.from).toBeGreaterThanOrEqual(8 * SECOND);
    expect(seen.before).toBe(true);
  });

  it('says so on a first boil too, with no level at all', () => {
    const seen = watch(new CoffeeMode(), recording);
    expect(seen.from).toBeGreaterThan(0);
    expect(seen.calledAt - seen.from).toBeGreaterThanOrEqual(5 * SECOND);
    expect(seen.before).toBe(true);
  });

  it('is not shown anywhere else in the climb', () => {
    for (const [run, level] of [[fourth, 50.54], [fifth, 50.54], [sixth, 46.45]] as const) {
      const mode = new CoffeeMode(undefined, { plateauC: level, runs: 1 });
      let lit = 0;
      let boiled = 0;
      const shown: number[] = [];
      for (const sample of run) {
        for (const event of mode.push(sample)) {
          if (event.type === 'heating' && !lit) lit = event.time;
          if (event.type === 'boil' && !boiled) boiled = sample.time;
        }
        if (mode.view(sample.time).comingToBoil) shown.push(sample.time);
      }
      // Only in the last minute and a quarter before the boil is called.
      for (const time of shown) expect(boiled - time).toBeLessThan(75 * SECOND);
    }
  });

  it('goes again when the climb picks up after slowing', () => {
    // A reading every 2 s: 25 degC, lit at 60 s, 2.4 degC a minute to 49;
    // then 40 s at 1 degC a minute (slow, but not stopped); then on to 58 at
    // the old rate. No level known.
    const T0 = utc('09:00:00');
    const slowAt = 60 + ((49 - 27) / 2.4) * 60;
    const curve = (t: number): number => {
      if (t < 60) return 25;
      if (t < slowAt) return 27 + ((t - 60) / 60) * 2.4;
      if (t < slowAt + 40) return 49 + (t - slowAt) / 60;
      return Math.min(58, 49 + 40 / 60 + ((t - slowAt - 40) / 60) * 2.4);
    };
    const mode = new CoffeeMode();
    const during: boolean[] = [];
    const after: boolean[] = [];
    let boilAt = 0;
    const stopsAt = slowAt + 40 + ((58 - 49 - 40 / 60) / 2.4) * 60;
    for (let t = 0; t <= stopsAt + 120; t += 2) {
      const time = T0 + t * SECOND;
      const boil = mode.push({ time, value: Math.round(curve(t) * 100) / 100 }).find((e) => e.type === 'boil');
      if (boil && !boilAt) boilAt = boil.time;
      const coming = mode.view(time).comingToBoil;
      if (t >= slowAt + 20 && t <= slowAt + 45) during.push(coming);
      if (t >= slowAt + 40 + 60 && t <= stopsAt - 30) after.push(coming);
    }
    expect(during).toContain(true);
    expect(after.length).toBeGreaterThan(20);
    expect(after).not.toContain(true);
    // The slow stretch was not taken for the boil; that is where the climb to 58 stops.
    expect((boilAt - T0) / SECOND).toBeGreaterThan(stopsAt - 15);
    expect((boilAt - T0) / SECOND).toBeLessThan(stopsAt + 30);
  });
});

const seventh: Sample[] = load('fixtures/kettle-gas-7.csv');

describe('saying when a run is quicker or slower than this kettle usually is', () => {
  /** What was said on each reading that had an estimate by the level. */
  function paces(mode: CoffeeMode, samples: Sample[]): { said: Array<'quicker' | 'slower' | null>; totals: number[]; events: ModeEvent[] } {
    const said: Array<'quicker' | 'slower' | null> = [];
    const totals: number[] = [];
    const events: ModeEvent[] = [];
    for (const sample of samples) {
      events.push(...mode.push(sample));
      const view = mode.view(sample.time);
      if (view.state !== 'heating') expect(view.pace).toBe(null);
      if (view.state !== 'heating' || view.etaBasis !== 'level') continue;
      said.push(view.pace);
      totals.push((view.boilEta! - view.cycle.heatingAt!) / SECOND);
    }
    return { said, totals, events };
  }

  it('says quicker, all the way, on the run that climbed a fifth faster than the one before', () => {
    // What the hub knew that evening: the level from the run before, and a
    // usual time of 7 min 23 s. The estimate said about 5 min 40 s, which
    // looked wrong at the stove ("That can't be right"), and was right: the
    // boil was called 5 min 46 s after the burner was lit and seen about ten
    // seconds later.
    const mode = new CoffeeMode(undefined, { plateauC: 46.45, runs: 1, boilMs: 442_874, climbPerMin: 2.8 });
    expect(mode.view(seventh[0]!.time).usualBoilMs).toBe(442_874);
    const { said, totals, events } = paces(mode, seventh);
    expect(said.length).toBeGreaterThan(90);
    expect(said.every((pace) => pace === 'quicker')).toBe(true);
    expect(Math.min(...totals)).toBeGreaterThan(5 * 60 + 15);
    expect(Math.max(...totals)).toBeLessThan(6 * 60);
    expect(Math.abs(timeOf(events, 'boil') - Date.parse('2026-12-04T03:19:59Z'))).toBeLessThan(5 * SECOND);
  });

  it('says nothing when the run is going about as usual', () => {
    // The run before took 6 min 4 s; its estimate moved between 6 min 5 s and 6 min 35 s.
    const { said } = paces(new CoffeeMode(undefined, { plateauC: 46.45, runs: 1, boilMs: 380_000, climbPerMin: 3 }), sixth);
    expect(said.length).toBeGreaterThan(90);
    expect(said.every((pace) => pace === null)).toBe(true);
  });

  it('says slower when the usual time is well under what this run will take', () => {
    const { said } = paces(new CoffeeMode(undefined, { plateauC: 46.45, runs: 1, boilMs: 280_000, climbPerMin: 3 }), sixth);
    expect(said.every((pace) => pace === 'slower')).toBe(true);
  });

  it('does not come and go when the difference sits near a minute', () => {
    // Usual time 7 min 15 s against estimates of 6 min 5 s to 6 min 35 s: 40 to 70 s quicker.
    const { said } = paces(new CoffeeMode(undefined, { plateauC: 46.45, runs: 1, boilMs: 435_000, climbPerMin: 3 }), sixth);
    const changes = said.filter((pace, i) => i > 0 && pace !== said[i - 1]).length;
    expect(said).toContain('quicker');
    expect(changes).toBeLessThanOrEqual(1);
  });

  it('says nothing with no usual time to compare with', () => {
    const { said } = paces(new CoffeeMode(undefined, { plateauC: 46.45, runs: 1 }), seventh);
    expect(said.length).toBeGreaterThan(90);
    expect(said.every((pace) => pace === null)).toBe(true);
  });
});

describe('what a boil called from the level teaches when it is cut short', () => {
  // The seventh run: called at 46.4 by the level, the reading went on to sit
  // at 47.7 to 47.9 (the boil, seen at the stove ten seconds after the call),
  // then the burner was turned down and it read 45.9 until the kettle was
  // lifted, 35 s after the call. Too short for the climb to be seen to stop.
  const OFF = Date.parse('2026-12-04T03:20:21Z');

  it('sees the burner go down, and learns from where the reading stood before that', () => {
    const mode = new CoffeeMode(undefined, { plateauC: 46.45, runs: 1, boilMs: 442_874, climbPerMin: 2.8 });
    const events = replay(mode, seventh);
    expect(events.map((e) => e.type).filter((t) => ['heating', 'boil', 'boil_withdrawn', 'burner_off', 'pour'].includes(t))).toEqual([
      'heating', 'boil', 'burner_off', 'pour',
    ]);
    expect(Math.abs(timeOf(events, 'burner_off') - OFF)).toBeLessThanOrEqual(2 * SECOND);
    // 46.45 moved four tenths of the way to 47.75. Not down to 46.2, which is
    // what the readings after the burner was turned down had taught.
    const after = mode.getCalibration();
    expect(after.plateauC).toBeGreaterThan(46.9);
    expect(after.plateauC).toBeLessThan(47.05);
    expect(after.runs).toBe(2);
  });

  it('learns nothing about the level from a boil cut short at or below the level already known', () => {
    // The level it really boiled at is already known: called as the boil began,
    // ended eight seconds later. Nothing to add.
    const mode = new CoffeeMode(undefined, { plateauC: 47.75, runs: 2, boilMs: 400_000, climbPerMin: 3 });
    const events = replay(mode, seventh);
    expect(Math.abs(timeOf(events, 'boil') - Date.parse('2026-12-04T03:20:10Z'))).toBeLessThan(5 * SECOND);
    const after = mode.getCalibration();
    expect(after.plateauC).toBe(47.75);
    expect(after.runs).toBe(2);
    // How long it took is still learned.
    expect(after.boilMs).toBeLessThan(400_000);
  });
});

// The eighth recording (see where it is loaded). What the hub held that
// morning is not on record; these are close to it: the boil was called at
// 51.5, and the kettle's last return had taken 26 s.
describe('the kettle put back on while a brew is being timed', () => {
  const at = (hms: string): number => Date.parse(`2026-12-06T${hms}Z`);
  const fresh = (): CoffeeMode =>
    new CoffeeMode({ steepSeconds: 210 }, { plateauC: 51.5, runs: 3, boilMs: 400_000, climbPerMin: 3.5, awayMs: 26_000 });
  const times = (events: ModeEvent[], type: string): number[] => events.filter((e) => e.type === type).map((e) => e.time);
  // After the coffee's pour the kettle was away 35 s, so the usual time away
  // became 29.6 s (six tenths of 26, four of 35), and a pour is given half that.
  const POUR = 14_800;

  it('keeps the brew timer, and follows the kettle beside it', () => {
    const run = player(fresh(), eighth);

    // The burner was relit at about 18:36:55, two minutes into the steep. Shown within a minute.
    expect(run.to(at('18:36:30'))).toMatchObject({ state: 'steeping', kettle: { state: 'idle' } });
    const guessed = run.to(at('18:37:50'));
    expect(guessed).toMatchObject({ state: 'steeping', confirmed: false, kettle: { state: 'heating', forWater: true } });
    expect(guessed.brews).toHaveLength(1);

    // "Press now" arrives on time and stays, with the kettle heating beside it.
    const due = run.to(at('18:39:30'));
    expect(due).toMatchObject({ state: 'press', confirmed: true, kettle: { state: 'heating', forWater: true } });
    const [brewAt] = times(run.events, 'brew');
    expect(times(run.events, 'press_due')).toEqual([brewAt! + 210 * SECOND]);
    expect(due.cycle.pressAt).toBe(brewAt! + 210 * SECOND);

    // The second burner is put where the climb began, not two minutes on.
    const lit = times(run.events, 'heating');
    expect(lit).toHaveLength(2);
    expect(lit[1]!).toBeGreaterThan(at('18:36:40'));
    expect(lit[1]!).toBeLessThan(at('18:37:10'));

    // It comes to the boil while the coffee still waits, and both are shown.
    const boiling = run.to(at('18:40:45'));
    expect(boiling).toMatchObject({ state: 'press', kettle: { state: 'boiling', forWater: true } });
    expect(boiling.kettle.boilAt).toBeLessThan(at('18:40:40'));

    // Nothing the kettle did closed the brew.
    run.to(at('18:41:30'));
    expect(run.events.filter((e) => e.type === 'cycle')).toEqual([]);
    expect(run.to(at('18:41:30'))).toMatchObject({ state: 'press', brews: [{ state: 'press' }] });
  });

  it('takes the second pour as hot water: no second timer', () => {
    const run = player(fresh(), eighth);
    const view = run.to(at('18:41:30'));
    const pours = run.events.filter((e) => e.type === 'pour');
    expect(pours).toHaveLength(2);
    expect(pours[0]!.detail.water).toBeUndefined();
    expect(pours[1]!.detail.water).toBe(true);
    expect(Math.abs(pours[1]!.time - at('18:40:51'))).toBeLessThanOrEqual(2 * SECOND);
    expect(times(run.events, 'brew')).toHaveLength(1);
    expect(view.brews).toHaveLength(1);
    expect(view.kettle).toMatchObject({ state: 'idle', forWater: false });
    // It is kept, in case it was a brew after all.
    expect(view.waterPour).toEqual({ id: pours[1]!.time, at: pours[1]!.time });
  });

  it('lists the hot water as a boil with no brew once it can no longer be made one', () => {
    const mode = fresh();
    const run = player(mode, eighth);
    run.to(at('18:49:58'));
    const pour = run.events.filter((e) => e.type === 'pour')[1]!;
    // Nobody tapped Pressed: the brew closed by itself ten minutes after it was due.
    expect(run.events.filter((e) => e.type === 'cycle').map((e) => e.detail.how)).toEqual(['timeout']);
    expect(mode.view(at('18:50:00')).waterPour).not.toBeNull();

    const later = mode.advance(at('18:51:00'));
    expect(later.map((e) => e.type)).toEqual(['cycle']);
    expect(later[0]!.time).toBe(pour.time + 10 * MINUTE);
    expect(later[0]!.detail).toMatchObject({ how: 'water', pour_at: pour.time, brew_at: null, press_at: null, pressed_at: null });
    expect(later[0]!.detail.heating_at).toBe(times(run.events, 'heating')[1]);
    expect(mode.view(at('18:51:00'))).toMatchObject({ state: 'idle', waterPour: null, brews: [] });
    // "Last time" on the idle page is still the coffee, not the top-up.
    expect(mode.view(at('18:51:00')).lastCycle).toMatchObject({ heatingAt: times(run.events, 'heating')[0] });
  });

  it('makes it a second brew when told, timed from the pour and not from the tap', () => {
    const mode = fresh();
    const run = player(mode, eighth);
    const before = run.to(at('18:41:30'));
    const first = before.brews[0]!.id;
    const water = before.waterPour!;

    const made = run.tap(at('18:41:30'), 'brew_pour', water.id);
    // The brew began when the pour was over, not when the button was tapped.
    expect(made.map((e) => `${e.type}${e.manual ? '*' : ''}`)).toEqual(['brew_claimed*', 'brew']);
    expect(made[0]!.detail).toEqual({ pour_at: water.at });
    expect(made[1]!.time).toBe(water.at + POUR);

    const both = mode.view(at('18:41:31'));
    expect(both.waterPour).toBeNull();
    expect(both.brews.map((brew) => [brew.id, brew.state])).toEqual([[first, 'press'], [water.id, 'steeping']]);
    expect(both.brews[1]!.cycle).toMatchObject({
      pourAt: water.at, brewAt: water.at + POUR, pressAt: water.at + POUR + 210 * SECOND, pourManual: false,
      // It carries the boil its water came from, not the first one.
      heatingAt: times(run.events, 'heating')[1],
    });
    // The first one is still what the page shows first.
    expect(both).toMatchObject({ state: 'press', cycle: { pourAt: before.cycle.pourAt } });

    // Each is pressed by itself.
    const pressed = run.tap(at('18:42:00'), 'pressed', first);
    expect(pressed.map((e) => e.type)).toEqual(['pressed', 'cycle']);
    expect(pressed[0]!.detail).toEqual({ brew: first });
    expect(pressed[1]!.detail).toMatchObject({ how: 'pressed', pour_at: before.cycle.pourAt, pressed_at: at('18:42:00') });
    expect(mode.view(at('18:42:01'))).toMatchObject({ state: 'steeping', brews: [{ id: water.id }] });

    const due = run.to(at('18:44:40'));
    expect(due).toMatchObject({ state: 'press', brews: [{ id: water.id, state: 'press' }] });
    expect(times(run.events, 'press_due')[1]).toBe(water.at + POUR + 210 * SECOND);
    // And the second, when its turn comes, is listed as a brew: not also as hot water.
    run.tap(at('18:45:00'), 'pressed', water.id);
    run.to(at('18:49:58'));
    mode.advance(at('18:55:00')).forEach((e) => run.events.push(e));
    expect(run.events.filter((e) => e.type === 'cycle').map((e) => e.detail.how)).toEqual(['pressed', 'pressed']);
  });

  it('goes straight to "press now" if told long after the pour', () => {
    const mode = fresh();
    const run = player(mode, eighth);
    const water = run.to(at('18:46:00')).waterPour!;
    const made = run.tap(at('18:46:00'), 'brew_pour');
    expect(made.map((e) => [e.type, e.time])).toEqual([
      ['brew_claimed', at('18:46:00')],
      ['brew', water.at + POUR],
      ['press_due', water.at + POUR + 210 * SECOND],
    ]);
    expect(mode.view(at('18:46:01')).brews.map((brew) => brew.state)).toEqual(['press', 'press']);
  });

  it('acts on the brew a button names, and on nothing if that brew has gone', () => {
    const mode = fresh();
    const run = player(mode, eighth);
    const before = run.to(at('18:41:30'));
    const first = before.brews[0]!.id;
    const second = before.waterPour!.id;
    run.tap(at('18:41:30'), 'brew_pour');

    // "Cancel" on the second: it was not a brew. No line in the history for it.
    const cancelled = run.tap(at('18:41:40'), 'reset', second);
    expect(cancelled).toEqual([{ time: at('18:41:40'), type: 'reset', manual: true, detail: { from: 'steeping', brew: second } }]);
    expect(mode.view(at('18:41:41')).brews.map((brew) => brew.id)).toEqual([first]);

    // A tap that arrives for a brew no longer there does nothing.
    expect(run.tap(at('18:41:45'), 'pressed', second)).toEqual([]);
    expect(run.tap(at('18:41:46'), 'pour', second)).toEqual([]);
    expect(mode.view(at('18:41:47')).brews.map((brew) => [brew.id, brew.state])).toEqual([[first, 'press']]);

    // "Restart timer" on the first restarts that one.
    const restarted = run.tap(at('18:41:50'), 'pour', first);
    expect(restarted).toEqual([{ time: at('18:41:50'), type: 'pour', manual: true, detail: { brew: first } }]);
    expect(mode.view(at('18:41:51'))).toMatchObject({
      state: 'steeping', brews: [{ id: first, cycle: { pourAt: at('18:41:50'), pressAt: at('18:41:50') + 210 * SECOND } }],
    });
  });

  it('shows first the brew to be pressed soonest', () => {
    const mode = fresh();
    const run = player(mode, eighth);
    const before = run.to(at('18:41:30'));
    const first = before.brews[0]!.id;
    const second = before.waterPour!.id;
    run.tap(at('18:41:30'), 'brew_pour');
    // The first one's timer is restarted by hand: it is now due after the second.
    run.tap(at('18:42:00'), 'pour', first);
    const view = mode.view(at('18:42:01'));
    expect(view.brews.map((brew) => brew.id)).toEqual([second, first]);
    expect(view).toMatchObject({ state: 'steeping', cycle: { pourAt: before.waterPour!.at } });
    // A tap that names no brew is taken to mean that one.
    expect(run.tap(at('18:42:10'), 'done')[1]!.detail).toMatchObject({ how: 'done', pour_at: before.waterPour!.at });
  });

  it('does not take one stray reading for the kettle coming back or being lifted', () => {
    // Two in this recording. At 18:34:40, with the kettle away for the pour,
    // one reading of 50.6 between 64.8 and 61.5: it was taken for the kettle
    // coming back after 11 s, and that was learned as how long a pour takes.
    // At 18:42:05, one reading of 44.2 between 52.5 and 52.4.
    const mode = fresh();
    const run = player(mode, eighth);
    run.to(at('18:36:30'));
    const back = times(run.events, 'kettle_back');
    expect(back).toHaveLength(1);
    expect(Math.abs(back[0]! - at('18:35:04'))).toBeLessThanOrEqual(SECOND);
    expect(times(run.events, 'kettle_lifted')).toEqual([]);
    expect(mode.getCalibration().awayMs).toBe(29_600);

    run.to(at('18:49:58'));
    expect(times(run.events, 'kettle_lifted')).toEqual([]);
    expect(times(run.events, 'kettle_back')).toHaveLength(2); // the coffee's pour, and the hot water's
  });

  it('"Not heating" on the kettle leaves the brew alone', () => {
    const mode = fresh();
    const run = player(mode, eighth);
    run.to(at('18:39:30'));
    const stopped = run.tap(at('18:39:30'), 'reset', 'kettle');
    expect(stopped).toEqual([{ time: at('18:39:30'), type: 'reset', manual: true, detail: { from: 'heating', target: 'kettle' } }]);
    expect(mode.view(at('18:39:31'))).toMatchObject({ state: 'press', kettle: { state: 'idle' }, brews: [{ state: 'press' }] });
    // And with the kettle idle it does nothing at all.
    expect(mode.command(at('18:39:32'), 'reset', 'kettle')).toEqual([]);
  });

  it('learns nothing about the usual time or the pour from the warm kettle and its hot water', () => {
    const mode = fresh();
    const run = player(mode, eighth);
    run.to(at('18:36:30'));
    const before = mode.getCalibration();

    // While it heats: no "quicker than usual", and no estimate from the usual time.
    for (let time = at('18:37:00'); time <= at('18:40:50'); time += 2 * SECOND) {
      const view = run.to(time);
      expect(view.pace).toBeNull();
      expect(view.etaBasis).not.toBe('time');
    }
    run.to(at('18:49:58'));
    const after = mode.getCalibration();
    // Lit to the boil in three minutes from 44 degC: not how long this kettle takes.
    expect(after.boilMs).toBe(before.boilMs);
    expect(after.climbPerMin).toBe(before.climbPerMin);
    // Back in 11 s without being topped up: not how long a brew's pour takes.
    expect(after.awayMs).toBe(before.awayMs);
  });
});

describe('which kettles are for hot water', () => {
  const T0 = utc('12:00:00');
  // Lit at t=0: a 2 degC jump from the flame, then 2.3 degC a minute; boils at 45.6 after 500 s.
  const climb = (t: number): number => 26.4 + (2.3 / 60) * t;
  const known = { plateauC: 45.6, runs: 2 };
  /** A kettle lit at `lit` that boils, is lifted for 15 s and comes back cooler. */
  const boilAndPour = (lit: number): Sample[] => [
    ...synth(lit, 505, climb),
    ...synth(lit + 510 * SECOND, 10, () => 58),
    ...synth(lit + 525 * SECOND, 60, () => 43.5),
  ];

  it('a kettle lit after the brew was put away is an ordinary round, with its own timer', () => {
    const mode = new CoffeeMode({ steepSeconds: 60 }, known);
    replay(mode, synth(T0, 300, () => 24.4));
    const poured = T0 + 5 * MINUTE;
    mode.command(poured, 'pour');
    replay(mode, synth(poured + 5 * SECOND, 60, () => 24.4));
    mode.command(poured + 70 * SECOND, 'pressed');
    replay(mode, synth(poured + 75 * SECOND, 100, () => 24.4));

    const lit = poured + 3 * MINUTE;
    const events = replay(mode, boilAndPour(lit));
    // (The 60 s timer runs out before the recording ends.)
    expect(events.map((e) => e.type)).toEqual(['heating', 'boil', 'pour', 'brew', 'kettle_back', 'press_due']);
    expect(events.find((e) => e.type === 'pour')!.detail.water).toBeUndefined();
    expect(mode.view(lit + 585 * SECOND)).toMatchObject({ state: 'press', waterPour: null, kettle: { state: 'idle', forWater: false } });
  });

  it('a kettle lit during a brew is still for hot water if the brew is put away before it is poured', () => {
    const mode = new CoffeeMode({ steepSeconds: 60 }, known);
    replay(mode, synth(T0, 300, () => 24.4));
    const poured = T0 + 5 * MINUTE;
    mode.command(poured, 'pour');
    const lit = poured + 30 * SECOND;
    replay(mode, synth(poured + 5 * SECOND, 20, () => 24.4));
    const samples = boilAndPour(lit);
    const events = replay(mode, samples.filter((s) => s.time <= lit + 200 * SECOND));
    expect(mode.view(lit + 200 * SECOND)).toMatchObject({ state: 'press', kettle: { state: 'heating', forWater: true } });
    events.push(...mode.command(lit + 201 * SECOND, 'pressed'));
    events.push(...replay(mode, samples.filter((s) => s.time > lit + 200 * SECOND)));

    expect(events.map((e) => e.type)).toEqual(['press_due', 'heating', 'pressed', 'cycle', 'boil', 'pour', 'kettle_back']);
    expect(events.find((e) => e.type === 'pour')!.detail.water).toBe(true);
    expect(mode.view(lit + 580 * SECOND)).toMatchObject({ state: 'idle', brews: [] });
    expect(mode.view(lit + 580 * SECOND).waterPour).not.toBeNull();
  });

  it('so is one lit a moment before the brew is put away, though it is only noticed after', () => {
    const mode = new CoffeeMode({ steepSeconds: 60 }, known);
    replay(mode, synth(T0, 300, () => 24.4));
    const poured = T0 + 5 * MINUTE;
    mode.command(poured, 'pour');
    replay(mode, synth(poured + 5 * SECOND, 80, () => 24.4));
    const lit = poured + 90 * SECOND;
    const samples = boilAndPour(lit);
    // Pressed 10 s after the burner was lit: too soon for the hub to have seen it.
    replay(mode, samples.filter((s) => s.time <= lit + 10 * SECOND));
    expect(mode.view(lit + 10 * SECOND).kettle.state).toBe('idle');
    mode.command(lit + 11 * SECOND, 'pressed');
    const events = replay(mode, samples.filter((s) => s.time > lit + 10 * SECOND));
    expect(events.find((e) => e.type === 'pour')!.detail.water).toBe(true);
    expect(events.map((e) => e.type)).not.toContain('brew');
  });

  it('a timer started by hand while the hot-water kettle heats is a brew like any other', () => {
    const mode = new CoffeeMode({ steepSeconds: 60 }, known);
    replay(mode, synth(T0, 300, () => 24.4));
    const poured = T0 + 5 * MINUTE;
    mode.command(poured, 'pour');
    const lit = poured + 30 * SECOND;
    const samples = boilAndPour(lit);
    replay(mode, [...synth(poured + 5 * SECOND, 20, () => 24.4), ...samples.filter((s) => s.time <= lit + 200 * SECOND)]);
    mode.command(lit + 201 * SECOND, 'done');
    // Only the kettle is on the page now. "Start brew timer" there starts a brew from its water.
    const started = mode.command(lit + 300 * SECOND, 'pour');
    expect(started).toEqual([{ time: lit + 300 * SECOND, type: 'pour', manual: true, detail: {} }]);
    const view = mode.view(lit + 301 * SECOND);
    expect(view).toMatchObject({ state: 'steeping', kettle: { state: 'idle' } });
    expect(view.brews[0]!.cycle).toMatchObject({ pourAt: lit + 300 * SECOND, pourManual: true });
    expect(Math.abs(view.brews[0]!.cycle.heatingAt! - lit)).toBeLessThanOrEqual(10 * SECOND);
  });
});

// 2026-12-07, 17:00 to 17:17 UTC. Burner lit at about 17:04:36. At 17:11:50,
// with the kettle still heating, one reading of 35.3 between 48.5 and 50.5
// (something passing in front of the sensor). The hub as it then was took it
// for the kettle being lifted: "pour", "kettle back" three seconds later, and
// a brew timer started five minutes before there was any coffee. Burner off
// at 17:14:08, kettle really lifted at 17:15:27 and back at 17:15:50, with
// one more stray reading (54.7 between 71.9 and 70.9) while it was away.
const ninth: Sample[] = load('fixtures/kettle-gas-9.csv');

describe('one stray reading', () => {
  const at = (hms: string): number => Date.parse(`2026-12-07T${hms}Z`);
  // What the hub held that morning.
  const fresh = (): CoffeeMode =>
    new CoffeeMode({ steepSeconds: 210 }, { plateauC: 53.32, runs: 3, boilMs: 407_731, climbPerMin: 3.81, awayMs: 16_188 });

  it('is not a pour while the kettle heats', () => {
    const mode = fresh();
    const run = player(mode, ninth);
    // Half a minute after it: still the kettle, no brew, nothing learned about pours.
    const view = run.to(at('17:12:20'));
    expect(view.brews).toEqual([]);
    expect(view.kettleAway).toBe(false);
    expect(['heating', 'boiling']).toContain(view.kettle.state);
    expect(run.events.map((e) => e.type)).toEqual(['heating']);
    expect(mode.getCalibration().awayMs).toBe(16_188);
  });

  it('leaves the real pour to be seen, and timed from when the kettle left', () => {
    const mode = fresh();
    const run = player(mode, ninth);
    run.to(at('17:17:00'));
    const pours = run.events.filter((e) => e.type === 'pour');
    expect(pours).toHaveLength(1);
    // Between the last reading with the kettle there (17:15:26) and the first without (17:15:28).
    expect(Math.abs(pours[0]!.time - at('17:15:27'))).toBeLessThanOrEqual(SECOND);
    expect(pours[0]!.detail.step_c).toBeGreaterThan(20);
    // The brew starts a pour's length after that: half the 16.2 s the kettle was last away.
    expect(run.events.filter((e) => e.type === 'brew').map((e) => e.time)).toEqual([pours[0]!.time + 8094]);
  });

  it('is not the kettle coming back while it is away', () => {
    const mode = fresh();
    const run = player(mode, ninth);
    run.to(at('17:17:00'));
    const back = run.events.filter((e) => e.type === 'kettle_back');
    expect(back).toHaveLength(1);
    expect(Math.abs(back[0]!.time - at('17:15:50'))).toBeLessThanOrEqual(SECOND);
    expect(run.events.filter((e) => e.type === 'kettle_lifted')).toEqual([]);
    // Away 23 s, not 11: six tenths of 16.2 s and four tenths of 23.
    const away = mode.getCalibration().awayMs!;
    expect(away).toBeGreaterThan(18_500);
    expect(away).toBeLessThan(19_300);
    expect(mode.view(at('17:17:00'))).toMatchObject({ state: 'steeping', kettleAway: false });
  });

  it('takes the returned kettle\'s level from where it settles, not from a reading that caught it on the way in', () => {
    // As recorded on 2026-12-05: 79.2 with the kettle away, then 53.8, then
    // 45.1 and steady. Measured from 53.8, the kettle at 45.1 looked to have
    // been lifted again, and stayed "away" for the rest of the brew.
    const T0 = utc('12:00:00');
    const mode = new CoffeeMode({ steepSeconds: 210 });
    replay(mode, synth(T0, 60, () => 50));
    mode.command(T0 + 60 * SECOND, 'pour');
    const events = replay(mode, [
      ...synth(T0 + 65 * SECOND, 10, () => 50),
      ...synth(T0 + 80 * SECOND, 20, (t) => 85 - 0.3 * t),
      { time: T0 + 105 * SECOND, value: 53.8 },
      ...synth(T0 + 110 * SECOND, 60, () => 45.1),
    ]);
    expect(events.map((e) => e.type)).toEqual(['kettle_lifted', 'kettle_back']);
    expect(events[1]!.time).toBe(T0 + 105 * SECOND);
    expect(mode.view(T0 + 170 * SECOND).kettleAway).toBe(false);
  });

  it('is not the kettle being lifted while a brew is timed, and does not move its level', () => {
    // Made up: a brew running, the kettle back on the stove at 44, one reading of 36.
    const T0 = utc('12:00:00');
    const mode = new CoffeeMode({ steepSeconds: 210 });
    replay(mode, synth(T0, 60, () => 44));
    mode.command(T0 + 60 * SECOND, 'pour');
    const events = replay(mode, [
      ...synth(T0 + 65 * SECOND, 20, () => 44),
      { time: T0 + 90 * SECOND, value: 36 },
      ...synth(T0 + 95 * SECOND, 30, () => 44),
    ]);
    expect(events).toEqual([]);
    expect(mode.view(T0 + 125 * SECOND).kettleAway).toBe(false);
    // Two in a row are a lift, timed from between the last reading with the kettle and the first without.
    const lifted = replay(mode, synth(T0 + 130 * SECOND, 10, () => 60));
    expect(lifted.map((e) => [e.type, e.time])).toEqual([['kettle_lifted', T0 + 127.5 * SECOND]]);
    expect(mode.view(T0 + 140 * SECOND).kettleAway).toBe(true);
  });
});
