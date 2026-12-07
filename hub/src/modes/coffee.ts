// Coffee mode: follows a kettle on a gas burner through heating, boiling,
// burner off and the pour, then times the steep and says when to press.
//
// The numbers below come from one recorded run (2026-12-02, an infrared sensor
// about half a metre from a stainless kettle with masking tape on its lid;
// test/fixtures/kettle-gas-1.csv). What that run showed:
//
//   - lighting the burner lifts the reading about 2 degC at once (the flame
//     and hot gas are in view), then it climbs in a straight line, 2.3 degC a
//     minute, with 0.23 degC rms scatter;
//   - at the boil the climb stops dead and the reading sits flat;
//   - turning the burner off drops it about 2 degC within one sample;
//   - lifting the kettle moves it by 9 to 12 degC within one sample (upward,
//     because the kettle was hiding the hot grate).
//
// The class is a state machine fed one reading at a time. It keeps no clock of
// its own: every method is given the time, so replaying stored readings gives
// the same result as having watched them live.
//
// Two things are followed side by side, because they are two things on the
// counter: the kettle (idle, heating, boiling, off the heat) and the brews, a
// list of pots of coffee each with its own timer. A pour ends the kettle's
// part and starts a brew; from then on nothing the kettle does can end that
// brew, only a person or its own time-out. So the kettle can go back on for
// more hot water, or for a second pot, while the first is still being timed.

export interface Sample {
  /** Milliseconds since the Unix epoch. */
  time: number;
  /** Object temperature in degrees Celsius. */
  value: number;
  /** The sensor's own temperature in degrees Celsius, where known. */
  ambient?: number;
}

export interface ModeEvent {
  time: number;
  type: string;
  /** True when a person did it on the page, false when the mode worked it out. */
  manual: boolean;
  detail: Record<string, number | string | boolean | null>;
}

export interface CoffeeConfig {
  /** Seconds between pouring and pressing. */
  steepSeconds: number;
}

export interface CoffeeCalibration {
  /** What the sensor reads while this kettle boils, learned from past boils. */
  plateauC: number | null;
  /** How many boils that is based on. */
  runs: number;
  /**
   * How long this kettle usually takes from the burner being lit to the
   * boil, in milliseconds. Unlike the level it does not depend on where the
   * sensor points, only on how full the kettle is and how high the flame.
   */
  boilMs?: number | null;
  /** How fast the reading usually climbs with water in the kettle, in degrees a minute. */
  climbPerMin?: number | null;
  /**
   * How long the kettle is usually off the stove when the coffee is poured,
   * in milliseconds: lifted, poured, usually topped up at the tap, put back.
   * The pour is over about halfway through that.
   */
  awayMs?: number | null;
}

export const DEFAULT_COFFEE_CONFIG: CoffeeConfig = { steepSeconds: 210 };
export const EMPTY_COFFEE_CALIBRATION: CoffeeCalibration = { plateauC: null, runs: 0 };

/** What the kettle is doing. */
export type KettleState = 'idle' | 'heating' | 'boiling' | 'resting';
/** Where one brew has got to: the water going in, the timer running, the timer run out. */
export type BrewState = 'pouring' | 'steeping' | 'press';
export type CoffeeState = KettleState | BrewState;

/** What may be named in a command: one brew by its id, or the kettle. */
export type CommandTarget = number | 'kettle';

/** The moments of one kettle-to-press cycle. Null where it has not happened (yet). */
export interface CoffeeCycle {
  heatingAt: number | null;
  /**
   * True when the sensor only came on after the burner was lit, so heatingAt
   * is worked out from the climb that was seen and not from seeing it start.
   */
  heatingEstimated: boolean;
  boilAt: number | null;
  burnerOffAt: number | null;
  pourAt: number | null;
  /**
   * When the brew timer started: a few seconds after the kettle was lifted,
   * once the water is in, or the moment someone tapped "Start brew timer".
   */
  brewAt: number | null;
  /** True if a person started the steep timer by hand. */
  pourManual: boolean;
  pressAt: number | null;
  /** When someone tapped "Pressed": the moment the coffee was actually pressed. */
  pressedAt: number | null;
  /** When someone tapped "Pressed" or "Dismiss", or the cycle timed out. */
  endedAt: number | null;
}

/** One brew being timed. */
export interface BrewView {
  /** Names this brew in a command. It does not change while the brew is on the page. */
  id: number;
  state: BrewState;
  /** When that state began. */
  since: number;
  /** Its moments, with those of the boil its water came from. */
  cycle: CoffeeCycle;
}

export interface KettleView {
  state: KettleState;
  /** When that state began. */
  since: number;
  heatingAt: number | null;
  heatingEstimated: boolean;
  boilAt: number | null;
  burnerOffAt: number | null;
  /**
   * True when this kettle was lit while a brew was still being timed. It is
   * then taken to be for more hot water: lifting it starts no brew timer.
   */
  forWater: boolean;
}

export interface CoffeeView {
  mode: 'coffee';
  /**
   * The one state to show first: while any brew is being timed, that of the
   * brew to be pressed soonest; otherwise the kettle's. `since` and `cycle`
   * go with it.
   */
  state: CoffeeState;
  /** When the current state began. */
  since: number;
  cycle: CoffeeCycle;
  /** The kettle, whatever else is going on. The estimates further down are about it. */
  kettle: KettleView;
  /** The brews being timed, the one to be pressed soonest first. */
  brews: BrewView[];
  /**
   * The last pour that was taken as hot water and started no timer, for as
   * long as it can still be made a brew (command "brew_pour").
   */
  waterPour: { id: number; at: number } | null;
  /** Best estimate of when it will boil, while heating and once there is enough to go on. */
  boilEta: number | null;
  /**
   * What the estimate goes by: the level this kettle boiled at last time
   * (the usual case), or how long it usually takes, when the level cannot be
   * trusted this time. Null when there is no estimate.
   */
  etaBasis: 'level' | 'time' | null;
  /**
   * While heating: true once the reading has climbed far faster than it does
   * with water in the kettle. An empty kettle does that.
   */
  tooFast: boolean;
  /**
   * While heating: true when the boil looks to be seconds away or just
   * begun, though it cannot be called yet: the reading is within a degree of
   * where this kettle boils, or its climb has slowed to half.
   */
  comingToBoil: boolean;
  /**
   * While heating with an estimate by the level: whether this run looks like
   * taking a minute or more less ("quicker") or more ("slower") than this
   * kettle usually does, so that an unusual estimate can be told from a
   * wrong one. Null when it is about as usual, or nothing is known to compare.
   */
  pace: 'quicker' | 'slower' | null;
  /** How long this kettle usually takes from lit to the boil, when known. */
  usualBoilMs: number | null;
  /** How far the reading has climbed towards the boil, 0 to 1, while heating. */
  progress: number | null;
  /**
   * While heating: true when the reading has climbed well past the level this
   * kettle has boiled at before and is still climbing, so that level is no
   * guide this time (the sensor or the kettle has probably been moved) and
   * there is no estimate until the reading levels off.
   */
  levelPassed: boolean;
  /** While heating: false until it has been confirmed as a burner and not something passing. */
  confirmed: boolean;
  /** True while the kettle is off the burner. */
  kettleAway: boolean;
  steepSeconds: number;
  plateauC: number | null;
  /** The cycle before this one, for "last time it took...". */
  lastCycle: CoffeeCycle | null;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

// Thresholds. Each is stated against what the recorded run measured.
const K = {
  /** Readings kept for the calculations below. */
  bufferMs: 20 * MINUTE,
  /**
   * Heating is shown early and settled later, because half a minute of one
   * number cannot tell a burner from a person stepping up to the stove.
   *
   * First look: the reading has stood at least `liftedBy` above its low point
   * for `quickMs` or more, the newest reading is `heatingRise` above it, and
   * the readings after the first raised one climb at `quickSlope` or faster.
   * (Run: the flame lifts the reading about 2 degC at once and it then climbs
   * 2.3 degC a minute, a little faster in the first half minute.) Over 20 s
   * the slope is only known to about 0.6 degC a minute, so this is a guess.
   */
  liftedBy: 1.0,
  heatingRise: 1.5,
  quickMs: 20 * SECOND,
  quickSlope: 1.2,
  /**
   * The guess is dropped as soon as it stops looking like a burner: the
   * reading falls back towards its low point, or `flatAfterMs` in the last
   * minute's slope is under `flatSlope` (someone standing still is flat).
   */
  flatAfterMs: 75 * SECOND,
  flatSlope: 0.6,
  /**
   * It is dropped sooner in two cases a burner cannot produce: two readings
   * running `guessDrop` below the highest level so far (the recorded runs
   * never dip more than 0.5 once lit), or, from `steadyAfterMs` on, all the
   * readings of the last `steadyWindowMs` within `steadySpread` of each other
   * (the slowest recorded climb gains 0.9 degC in that time).
   */
  guessDrop: 1.2,
  steadyAfterMs: 40 * SECOND,
  steadyWindowMs: 30 * SECOND,
  steadySpread: 0.45,
  /**
   * Two minutes in, a real burner has gained at least `confirmRise` and is
   * still climbing at `confirmSlope` over the last 90 s. Only then is "burner
   * lit" recorded. (A recording of the sensor being handled before it was
   * mounted rose 5 degC and then sat there; it must not count.)
   */
  confirmAfterMs: 2 * MINUTE,
  confirmRise: 3,
  confirmSlope: 0.55,
  /** No boil is looked for before the climb has lasted this long and gained this much. */
  boilMinMs: 2 * MINUTE,
  boilMinRise: 6,
  /** The climb has stopped when the slope of the last 45 s is under 30% of the climb's (never under 0.6). */
  stallWindowMs: 45 * SECOND,
  stallFraction: 0.3,
  stallFloor: 0.6,
  /** A drop of this much from the recent peak is the burner going off (run: 1.7 to 2.2 degC). */
  offDrop: 1.2,
  /** A jump of this much either way is the kettle leaving or returning (run: 9 to 12 degC). */
  liftStep: 4,
  /**
   * How long a pour takes, from the kettle being lifted to the water being
   * in, before this household's own timing is known (pourMs() above). Said
   * at the stove: "5 seconds at least, sometimes 8-10", and once that the
   * pour finished about 5 s after the timer had started.
   */
  pourMs: 7 * SECOND,
  pourShortestMs: 5 * SECOND,
  pourLongestMs: 20 * SECOND,
  /** A kettle away for longer than this was not just poured and refilled (recorded: 11 to 41 s). */
  awayLongestMs: 2 * MINUTE,
  /** Readings further apart than this mean the sensor was off or out of reach in between. */
  wakeGapMs: 2 * MINUTE,
  /** A climb found within this long of the sensor coming on may have begun before it. */
  lateWithinMs: 5 * MINUTE,
  /** ... if the first reading then stood this far above a cold kettle's (a warm stove alone: up to 1.6). */
  lateRise: 2.5,
  /** How long after "the climb, followed back, meets the resting level" the burner was really lit. */
  ignitionLeadMs: 50 * SECOND,
  /** The lit time is never put more than this long before the sensor came on. */
  lateMaxMs: 15 * MINUTE,
  /**
   * With no level to go by (none learned yet, or the reading has passed it),
   * the usual time is the estimate, until it is this far overdue.
   */
  etaOverdueMs: 90 * SECOND,
  /**
   * With the boil level known, the boil is called the moment the reading
   * gets there: the middle one of the last three readings is within
   * `reachBand` of the level. (Recorded, against when the boil began: 0 to
   * 8 s after it on five runs judged by their own level; 16 s before it on a
   * run that read 0.7 degC higher than the one the level came from.) This
   * is the only thing that can say "boiling" as it happens: the climb takes
   * 20 to 40 s to show that it has stopped. Its price is the run after the
   * sensor is moved to where the kettle reads higher: the reading passes
   * the old level in mid-climb and the boil is called wrongly, until it is
   * taken back `plateauTolerance` further up (43 s, on the recorded move).
   */
  reachBand: 0.3,
  /**
   * The fallback, for a boil that reads lower than the level: the reading
   * is no more than `nearLevel` below the level and
   * the slope of the last `slowWindowMs` is at most `slowFraction` of the
   * climb's, on two readings running. (Recorded: in five climbs the slope
   * over 30 s never fell to half the climb's before the boil; over 20 s it
   * did, five times. Against the stall rule this called the boil 0 to 16 s
   * sooner on four runs and 52 s sooner on the fifth, where the climb
   * rounded off slowly and the person at the stove said "boiling" 48 s
   * before the stall rule did.)
   */
  nearLevel: 2,
  slowWindowMs: 30 * SECOND,
  slowFraction: 0.5,
  /**
   * "Coming to the boil" is shown, short of calling it, when the middle one
   * of the last three readings is within `comingBand` of the known level, or
   * when the climb has slowed as above with no level that fits. (Recorded,
   * against when the boil began: with the level learned from the run before,
   * 32 s early to 2 s late; with no fitting level, 10 to 20 s before the
   * boil is called.) It goes again if the reading climbs on by this much.
   */
  comingBand: 1,
  /**
   * An empty kettle: from `dryAfterMs` on, the climb over the last
   * `dryWindowMs` is `dryFactor` times the usual climb or more, on two
   * readings running. Not sooner: lighting the burner lifts the reading by
   * a few degrees at once, which in the first minute looks like a fast climb.
   */
  dryAfterMs: 80 * SECOND,
  dryWindowMs: 40 * SECOND,
  dryFactor: 2.5,
  /** An estimate of the boil time is not shown before the climb has lasted this long. */
  etaAfterMs: 90 * SECOND,
  /** The estimate uses the slope of this much of the most recent climb. */
  etaWindowMs: 2 * MINUTE,
  /**
   * An estimate this far from the kettle's usual time is said to be quicker
   * or slower than usual, and goes on being said until it is back within the
   * smaller figure, so that it does not come and go. (Recorded: 5 min 46 s
   * on a run that climbed 3.6 degC a minute, when the usual time stood at
   * 7 min 23 s.)
   */
  paceShowMs: 60 * SECOND,
  paceDropMs: 40 * SECOND,
  /** A boil only counts towards a learned plateau if it is within this of the last one. */
  plateauTolerance: 3,
  /**
   * A boil at a quite different level replaces the learned one only if the
   * climb to it took at least this long. The recorded kettle runs took 6.3 to
   * 8.6 minutes; the frying pan took 2.
   */
  relearnMinMs: 4 * MINUTE,
  /** After "press now", the cycle closes by itself after this long. */
  pressTimeoutMs: 10 * MINUTE,
  /**
   * A kettle that reads this far above the sensor's own temperature when the
   * burner is lit has not started cold: it was boiled a few minutes ago.
   * (Recorded: eleven cold starts stood between 3.7 below and 3.2 above the
   * sensor; the one kettle relit four minutes after a pour stood 10.8 above.)
   * It boils sooner than the kettle usually does, so it teaches nothing about
   * the usual time and is not compared with it.
   */
  warmStartBy: 6,
  /** A pour taken as hot water can be made a brew for this long afterwards. */
  waterOfferMs: 10 * MINUTE,
  /** A kettle left off the heat and not poured is forgotten after this long. */
  restingTimeoutMs: 30 * MINUTE,
} as const;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Least-squares line through the samples. Slope is in degrees per millisecond. */
function fitLine(samples: Sample[]): { slope: number; at: (time: number) => number } | null {
  const n = samples.length;
  if (n < 4) return null;
  const t0 = samples[0]!.time;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const s of samples) {
    const x = s.time - t0;
    sx += x; sy += s.value; sxx += x * x; sxy += x * s.value;
  }
  const denominator = n * sxx - sx * sx;
  if (denominator === 0) return null;
  const slope = (n * sxy - sx * sy) / denominator;
  const intercept = (sy - slope * sx) / n;
  return { slope, at: (time) => intercept + slope * (time - t0) };
}

const emptyCycle = (): CoffeeCycle => ({
  heatingAt: null, heatingEstimated: false, boilAt: null, burnerOffAt: null, pourAt: null, brewAt: null, pourManual: false, pressAt: null, pressedAt: null, endedAt: null,
});

/** The line a finished cycle leaves in the history: a brew, or a boil that ended without one. */
function cycleEvent(time: number, how: string, cycle: CoffeeCycle): ModeEvent {
  return {
    time,
    type: 'cycle',
    manual: false,
    detail: {
      how,
      heating_at: cycle.heatingAt,
      heating_estimated: cycle.heatingEstimated,
      boil_at: cycle.boilAt,
      burner_off_at: cycle.burnerOffAt,
      pour_at: cycle.pourAt,
      brew_at: cycle.brewAt,
      pour_manual: cycle.pourManual,
      press_at: cycle.pressAt,
      pressed_at: cycle.pressedAt,
    },
  };
}

/** One pot of coffee being timed. */
interface Brew {
  /** The time of the pour it began with. Never changed, so a stored tap can be replayed onto the same brew. */
  id: number;
  state: BrewState;
  since: number;
  /** Its own moments, and those of the boil its water came from. */
  cycle: CoffeeCycle;
  /**
   * How long its pour is given. Settled when the kettle is lifted: the
   * kettle can be back on the stove before a longer pour is over, and what
   * that return teaches is for the next pour, not for moving this one's
   * press time while it is on the screen. Null for a timer started by hand.
   */
  pourFor: number | null;
}

/** A pour taken as hot water, kept for a while in case it was a brew after all. */
interface WaterPour {
  id: number;
  at: number;
  pourFor: number;
  /** The boil it came from. */
  cycle: CoffeeCycle;
  until: number;
}

export class CoffeeMode {
  readonly id = 'coffee';

  private samples: Sample[] = [];
  /** The kettle's state. The brews keep their own (see `brews`). */
  private state: KettleState = 'idle';
  private since = 0;
  /** The kettle's present round: lit, boil, burner off. Its pour fields stay empty; a pour starts a brew. */
  private cycle = emptyCycle();
  private lastCycle: CoffeeCycle | null = null;
  /** The brews being timed. See due() for the order they are shown in. */
  private brews: Brew[] = [];
  private water: WaterPour | null = null;
  /** When a brew last left the page (pressed, dismissed, cancelled or timed out). */
  private lastBrewEndedAt: number | null = null;
  /** This round of the kettle was lit while a brew was being timed: it is for more hot water. */
  private forWater = false;
  /** This round began with the kettle already warm (K.warmStartBy). */
  private warm = false;
  /** Idle or resting: only readings after this are looked at for a burner being lit. */
  private watchFrom = 0;

  /** Unconfirmed heating: how many readings in a row have been back near the low point. */
  private fallenBack = 0;
  /** Heating: the reading just before the climb began. */
  private baseC = 0;
  /** Heating: whether it has been confirmed as a burner, and "burner lit" recorded. */
  private heatingConfirmed = false;
  /**
   * Heating that began while the kettle was resting off the heat: what to go
   * back to if it turns out not to be a burner.
   */
  private resume: { since: number; cycle: CoffeeCycle; forWater: boolean; warm: boolean } | null = null;
  private boilEta: number | null = null;
  private etaBasis: 'level' | 'time' | null = null;
  private levelPassed = false;
  private pace: 'quicker' | 'slower' | null = null;
  /** Heating: readings in a row that were near the boil level with the climb slowing. */
  private nearRun = 0;
  /** Heating: readings in a row on which the climb had slowed, wherever the level is. */
  private slowRun = 0;
  /** Heating: what the reading stood at when its climb was first seen to slow, until it climbs on. */
  private slowedAt: number | null = null;
  private comingToBoil = false;
  /**
   * Boiling: the level the reading stood at once the climb was seen to have
   * stopped. This is what is learned as the boil level. Null until then,
   * which is only so for a boil called early; what one of those teaches if
   * it ends before the climb has been seen to stop is worked out in taught().
   */
  private boilLevel: number | null = null;
  /** Boiling, when called early: the slope of the climb in degrees a minute, to tell when it has stopped. */
  private boilClimb: number | null = null;
  private tooFast = false;
  /** Readings in a row on which the climb was far faster than usual. */
  private fastRun = 0;
  /** The first reading after the sensor was silent for a while: when, its value, and the resting level to compare it with. */
  private woke: { at: number; first: number; base: number | null } | null = null;
  /**
   * When the kettle was lifted for a pour that started a brew, until its
   * return has been timed, once per pour. (A pour of hot water is not timed.
   * On the one recorded the kettle was not topped up afterwards and was back
   * in 11 s; after the brew's pour the same morning it was away 35 s.)
   */
  private awayFrom: number | null = null;
  /** Set while heating if the climb was already under way when the sensor came on. */
  private late: { wokeAt: number; base: number } | null = null;
  /** Boiling: readings taken on the plateau. */
  private plateau: number[] = [];
  /** Boiling: a first reading below the plateau, waiting for a second to confirm the burner is off. */
  private offCandidate: number | null = null;
  /** Recent readings with the kettle in place, to measure a lift against. */
  private home: number[] = [];
  /** While the kettle is off the burner: the level it left, and the readings since. */
  private away: { homeLevel: number; values: number[] } | null = null;
  /** A first reading far from the kettle's level, waiting for the next to say whether it has been lifted. */
  private liftSeen: { at: number; value: number; within: number } | null = null;
  /** With the kettle away: a first reading that looks like the kettle, waiting for the next to say whether it is back. */
  private backSeen: { at: number; value: number } | null = null;

  private calibrationChanged = false;

  constructor(
    private config: CoffeeConfig = { ...DEFAULT_COFFEE_CONFIG },
    private calibration: CoffeeCalibration = { ...EMPTY_COFFEE_CALIBRATION },
  ) {}

  setConfig(config: CoffeeConfig): void {
    this.config = { ...config };
  }

  getCalibration(): CoffeeCalibration {
    return { ...this.calibration };
  }

  /** Puts back earlier learned values, without marking them as changed. */
  setCalibration(calibration: CoffeeCalibration): void {
    this.calibration = { ...calibration };
    this.calibrationChanged = false;
  }

  /** True once after each change to the learned values, so the caller knows to save them. */
  takeCalibrationChange(): boolean {
    const changed = this.calibrationChanged;
    this.calibrationChanged = false;
    return changed;
  }

  // ------------------------------------------------------------ inputs

  /** A new reading. Returns what it revealed. */
  push(sample: Sample): ModeEvent[] {
    const events = this.advance(sample.time);
    const previous = this.samples[this.samples.length - 1];
    if (!previous || sample.time - previous.time > K.wakeGapMs) {
      // The sensor has just come on (or come back). What a cold kettle would
      // read now: what it read before a short silence, or else the sensor's
      // own temperature, which a kettle left alone settles to within a few
      // tenths of a degree (a night of readings: -0.3 to +0.2 degC apart).
      const recentlyIdle =
        previous !== undefined && this.state === 'idle' && this.brews.length === 0 && sample.time - previous.time < 30 * MINUTE && this.home.length > 0;
      this.woke = { at: sample.time, first: sample.value, base: recentlyIdle ? median(this.home) : (sample.ambient ?? null) };
    }
    this.samples.push(sample);
    const cutoff = sample.time - K.bufferMs;
    while (this.samples.length > 0 && this.samples[0]!.time < cutoff) this.samples.shift();

    switch (this.state) {
      case 'idle': {
        // With a brew being timed, or the kettle still away after a pour, the
        // kettle is followed as it leaves and comes back: a reading taken
        // with it away is of the grate, not of a kettle being heated.
        const followed = this.followed();
        if (followed && this.watchForLift(sample, events, false)) break;
        this.watchForHeating(sample, events, !followed);
        break;
      }
      case 'heating':
        // A lift only means a pour once the heating is known to be real.
        if (!(this.heatingConfirmed && this.watchForLift(sample, events, true))) this.whileHeating(sample, events);
        break;
      case 'boiling':
        if (!this.watchForLift(sample, events, true)) this.whileBoiling(sample, events);
        break;
      case 'resting':
        if (!this.watchForLift(sample, events, true)) this.watchForHeating(sample, events, true);
        break;
    }
    return events;
  }

  /** Lets time pass with no reading: the steep timers running out, and timeouts. */
  advance(now: number): ModeEvent[] {
    const events: ModeEvent[] = [];
    for (const brew of [...this.brews]) {
      if (brew.state === 'pouring' && now >= this.brewStart(brew)) {
        // The water is in: the brew begins.
        brew.cycle.brewAt = this.brewStart(brew);
        brew.state = 'steeping';
        brew.since = brew.cycle.brewAt;
        events.push({ time: brew.cycle.brewAt, type: 'brew', manual: false, detail: {} });
      }
      if (brew.state === 'steeping' && now >= this.pressAt(brew)) {
        brew.cycle.pressAt = this.pressAt(brew);
        brew.state = 'press';
        brew.since = brew.cycle.pressAt;
        events.push({ time: brew.cycle.pressAt, type: 'press_due', manual: false, detail: {} });
      }
      if (brew.state === 'press' && now >= brew.cycle.pressAt! + K.pressTimeoutMs) {
        this.closeBrew(brew, brew.cycle.pressAt! + K.pressTimeoutMs, 'timeout', events);
      }
    }
    if (this.water && now >= this.water.until) this.closeWater(this.water.until, events);
    if (this.state === 'resting' && now >= this.since + K.restingTimeoutMs) {
      const time = this.since + K.restingTimeoutMs;
      this.cycle.endedAt = time;
      events.push(cycleEvent(time, 'not_poured', this.cycle));
      this.lastCycle = this.cycle;
      this.kettleIdle(time);
    }
    return events;
  }

  /**
   * Something a person did on the page. Unknown actions are ignored.
   *
   * `target` says what it was done to: a brew, by its id, or the kettle.
   * Left out, it means what it meant when there was only ever one thing on
   * the page: the brew to be pressed soonest, or with "reset" everything.
   */
  command(now: number, action: string, target?: CommandTarget): ModeEvent[] {
    const events = this.advance(now);

    if (action === 'brew_pour') {
      // "That pour was a brew": time it from when the kettle was seen to be lifted.
      const water = this.water;
      if (!water || (typeof target === 'number' && target !== water.id)) return events;
      this.water = null;
      this.addBrew({
        id: water.id,
        state: 'pouring',
        since: water.at,
        cycle: { ...water.cycle, pourAt: water.at, pourManual: false },
        pourFor: water.pourFor,
      });
      events.push({ time: now, type: 'brew_claimed', manual: true, detail: { pour_at: water.at } });
      // The pour may be over by now, and even the whole brew.
      events.push(...this.advance(now));
      return events;
    }

    const named = typeof target === 'number' ? this.brews.find((brew) => brew.id === target) : undefined;
    // A brew that has gone since the button was drawn: nothing to do it to.
    if (typeof target === 'number' && !named) return events;
    const brew = target === 'kettle' ? undefined : (named ?? this.due()[0]);
    const mark: ModeEvent['detail'] = named ? { brew: named.id } : {};

    if (action === 'pour' && target !== 'kettle') {
      // "I have poured": start, or restart, a brew timer from now.
      if (brew) {
        brew.cycle.pourAt = now;
        brew.cycle.brewAt = now;
        brew.cycle.pourManual = true;
        brew.cycle.pressAt = null;
        brew.pourFor = null;
        brew.state = 'steeping';
        brew.since = now;
      } else {
        // No brew yet: this is the kettle's water, poured without the sensor seeing it.
        this.addBrew({
          id: now,
          state: 'steeping',
          since: now,
          cycle: { ...this.cycle, pourAt: now, brewAt: now, pourManual: true, pressAt: null },
          pourFor: null,
        });
        this.kettleIdle(now);
      }
      events.push({ time: now, type: 'pour', manual: true, detail: mark });
    } else if (action === 'pressed' && brew) {
      // "I am pressing it now": the real brew time is from the pour to this.
      brew.cycle.pressedAt = now;
      events.push({ time: now, type: 'pressed', manual: true, detail: mark });
      this.closeBrew(brew, now, 'pressed', events);
    } else if (action === 'done' && brew) {
      // Put away without saying when it was pressed.
      events.push({ time: now, type: 'dismissed', manual: true, detail: mark });
      this.closeBrew(brew, now, 'done', events);
    } else if (action === 'reset') {
      if (named) {
        // "Cancel" on one brew: it was not a brew, and is not listed as one.
        events.push({ time: now, type: 'reset', manual: true, detail: { from: named.state, brew: named.id } });
        this.dropBrew(named, now);
      } else if (target === 'kettle') {
        // "Not heating", or "Cancel" on a kettle off the heat: the brews are left alone.
        if (this.state !== 'idle') {
          events.push({ time: now, type: 'reset', manual: true, detail: { from: this.state, target: 'kettle' } });
          this.kettleIdle(now);
        }
      } else if (this.state !== 'idle' || this.brews.length > 0) {
        events.push({ time: now, type: 'reset', manual: true, detail: { from: this.due()[0]?.state ?? this.state } });
        this.brews = [];
        this.water = null;
        this.lastBrewEndedAt = now;
        this.home = [];
        this.away = null;
        this.backSeen = null;
        this.awayFrom = null;
        this.kettleIdle(now);
      }
    }
    return events;
  }

  view(now: number): CoffeeView {
    const plateau = this.calibration.plateauC;
    const latest = this.samples[this.samples.length - 1];
    let progress: number | null = null;
    const levelPassed = this.state === 'heating' && this.levelPassed;
    const byLevel = this.state === 'heating' && this.etaBasis !== 'time';
    if (byLevel && plateau !== null && latest && plateau > this.baseC && !levelPassed) {
      progress = Math.min(1, Math.max(0, (latest.value - this.baseC) / (plateau - this.baseC)));
    }
    const brews: BrewView[] = this.due().map((brew) => ({
      id: brew.id,
      state: brew.state,
      since: brew.since,
      cycle: { ...brew.cycle, pressAt: this.pressAt(brew) },
    }));
    const first = brews[0];
    return {
      mode: 'coffee',
      state: first ? first.state : this.state,
      since: first ? first.since : this.since,
      cycle: first ? first.cycle : { ...this.cycle },
      kettle: {
        state: this.state,
        since: this.since,
        heatingAt: this.cycle.heatingAt,
        heatingEstimated: this.cycle.heatingEstimated,
        boilAt: this.cycle.boilAt,
        burnerOffAt: this.cycle.burnerOffAt,
        forWater: this.state !== 'idle' && this.forWater,
      },
      brews,
      waterPour: this.water ? { id: this.water.id, at: this.water.at } : null,
      boilEta: this.state === 'heating' && this.boilEta !== null ? Math.max(this.boilEta, now) : null,
      etaBasis: this.state === 'heating' && this.boilEta !== null ? this.etaBasis : null,
      tooFast: this.state === 'heating' && this.tooFast,
      comingToBoil: this.state === 'heating' && this.comingToBoil,
      pace: this.state === 'heating' ? this.pace : null,
      usualBoilMs: this.calibration.boilMs ?? null,
      progress,
      levelPassed,
      confirmed: this.state !== 'heating' || this.heatingConfirmed,
      kettleAway: this.away !== null,
      steepSeconds: this.config.steepSeconds,
      plateauC: plateau,
      lastCycle: this.lastCycle,
    };
  }

  // ------------------------------------------------------------- brews

  /** When a brew's timer starts, or started: when its pour is over. */
  private brewStart(brew: Brew): number {
    return brew.cycle.brewAt ?? brew.cycle.pourAt! + (brew.pourFor ?? this.pourMs());
  }

  private pressAt(brew: Brew): number {
    return this.brewStart(brew) + this.config.steepSeconds * SECOND;
  }

  /**
   * How long after the kettle is lifted the water is taken to be in. The
   * reading only shows the kettle leaving and coming back, and it comes back
   * after being topped up at the tap; the pour is over about halfway through
   * that, so: half the usual time away, kept between 5 and 20 s (the range
   * asked for at the stove). 7 s until a return has been timed.
   */
  private pourMs(): number {
    const away = this.calibration.awayMs ?? null;
    return away === null ? K.pourMs : Math.min(K.pourLongestMs, Math.max(K.pourShortestMs, Math.round(away / 2)));
  }

  /**
   * The brews with the one to be pressed soonest first. That is the order
   * they were poured in, unless the timer of an earlier one was restarted.
   */
  private due(): Brew[] {
    return [...this.brews].sort((a, b) => this.pressAt(a) - this.pressAt(b) || a.id - b.id);
  }

  private addBrew(brew: Brew): void {
    // Two brews are never begun in the same millisecond, but an id must be the only one of its kind.
    while (this.brews.some((other) => other.id === brew.id)) brew.id += 1;
    this.brews.push(brew);
  }

  /** Records a brew as finished, remembers it as the last one, and takes it off the page. */
  private closeBrew(brew: Brew, time: number, how: string, events: ModeEvent[]): void {
    brew.cycle.endedAt = time;
    brew.cycle.pressAt = this.pressAt(brew);
    events.push(cycleEvent(time, how, brew.cycle));
    this.lastCycle = brew.cycle;
    this.dropBrew(brew, time);
  }

  private dropBrew(brew: Brew, time: number): void {
    this.brews = this.brews.filter((other) => other !== brew);
    this.lastBrewEndedAt = time;
    // With nothing left to time and the kettle idle, the kettle is no longer followed.
    if (this.brews.length === 0 && this.state === 'idle') {
      this.home = [];
      this.away = null;
      this.backSeen = null;
      this.awayFrom = null;
    }
  }

  /** A pour that stayed hot water: listed as a boil with no brew. */
  private closeWater(time: number, events: ModeEvent[]): void {
    const water = this.water;
    if (!water) return;
    this.water = null;
    events.push(cycleEvent(time, 'water', { ...water.cycle, pourAt: water.at, endedAt: time }));
  }

  // ------------------------------------------------------------ kettle

  /** True while the kettle is watched for leaving and coming back although it is idle. */
  private followed(): boolean {
    return this.brews.length > 0 || this.away !== null;
  }

  private enter(state: KettleState, time: number): void {
    this.state = state;
    this.since = time;
    this.watchFrom = time;
    this.fallenBack = 0;
    this.offCandidate = null;
    this.liftSeen = null;
    if (state === 'idle') {
      if (!this.followed()) {
        this.home = [];
        this.away = null;
        this.backSeen = null;
        this.awayFrom = null;
      }
      this.forWater = false;
      this.warm = false;
      this.boilEta = null;
      this.etaBasis = null;
      this.levelPassed = false;
      this.pace = null;
      this.tooFast = false;
      this.fastRun = 0;
      this.comingToBoil = false;
    }
  }

  /** Ends the kettle's present round, whatever it had got to. The brews are not touched. */
  private kettleIdle(time: number): void {
    this.cycle = emptyCycle();
    this.resume = null;
    this.enter('idle', time);
  }

  private lastWindow(ms: number, now: number): Sample[] {
    return this.samples.filter((s) => s.time > now - ms);
  }

  /** Slope of the last `ms`, in degrees per minute, or null if there are too few readings to say. */
  private slopePerMinute(ms: number, now: number): number | null {
    const window = this.lastWindow(ms, now);
    if (window.length < 5) return null;
    const fit = fitLine(window);
    return fit ? fit.slope * MINUTE : null;
  }

  /**
   * Idle or resting: is a burner being lit under the kettle? `note` is false
   * where the reading has already been counted as one of the kettle in place.
   */
  private watchForHeating(sample: Sample, events: ModeEvent[], note: boolean): void {
    if (note) this.noteHome(sample.value);
    // The low point of the last three minutes, taking three readings at a
    // time so one noisy reading cannot set it. Only readings from the present
    // state count, and only those since the kettle was last put back:
    // straight after the burner goes off, the last three minutes still hold
    // the climb to the boil, and that climb must not be found a second time;
    // and readings taken with the kettle away are of the grate.
    const from = Math.max(sample.time - 3 * MINUTE, this.watchFrom);
    const recent = this.samples.filter((s) => s.time > from);
    if (recent.length < 6) return;
    let low = Infinity;
    for (let i = 2; i < recent.length; i++) {
      low = Math.min(low, median([recent[i - 2]!.value, recent[i - 1]!.value, recent[i]!.value]));
    }
    if (sample.value - low < K.heatingRise) return;

    // The newest unbroken run of raised readings. Its first reading is where
    // the jump is, so the slope is taken over the ones after it.
    let first = recent.length - 1;
    while (first > 0 && recent[first - 1]!.value - low >= K.liftedBy) first--;
    const raised = recent.slice(first);
    const start = raised[0]!.time;
    if (sample.time - start < K.quickMs) return;
    const climb = fitLine(raised.slice(1));
    if (!climb || climb.slope * MINUTE < K.quickSlope) return;

    this.resume =
      this.state === 'resting' ? { since: this.since, cycle: { ...this.cycle }, forWater: this.forWater, warm: this.warm } : null;
    this.cycle = emptyCycle();
    // Lit while a brew was being timed (or one that was put away since the
    // burner was lit): this is for more hot water, and lifting it will not
    // start a brew timer by itself.
    this.forWater = this.brews.length > 0 || (this.lastBrewEndedAt !== null && this.lastBrewEndedAt >= start);
    // Was the burner already lit when the sensor came on? Then the first
    // reading it took stood well above where a cold kettle reads, and there
    // has been no time for it to get there since. The start of the climb is
    // then worked out afterwards (see where the heating is confirmed); until
    // then the earliest it can be vouched for is the first reading.
    // "No time to get there" also means it has only gone up since: a sensor
    // that comes on looking at something hot that is cooling (a kettle just
    // refilled after boiling dry) and then sees a burner lit has seen that
    // climb from its start.
    const woke = this.woke;
    this.late =
      woke &&
      woke.base !== null &&
      sample.time - woke.at <= K.lateWithinMs &&
      woke.first - woke.base >= K.lateRise &&
      woke.first - low < K.liftedBy
        ? { wokeAt: woke.at, base: woke.base }
        : null;
    this.tooFast = false;
    this.pace = null;
    this.fastRun = 0;
    this.nearRun = 0;
    this.slowRun = 0;
    this.slowedAt = null;
    this.comingToBoil = false;
    this.boilLevel = null;
    this.boilClimb = null;
    this.cycle.heatingAt = this.late ? this.late.wokeAt : start;
    this.cycle.heatingEstimated = this.late !== null;
    this.baseC = this.late ? this.late.base : low;
    this.warm = sample.ambient !== undefined && this.baseC - sample.ambient >= K.warmStartBy;
    this.heatingConfirmed = false;
    this.plateau = [];
    this.enter('heating', start);
    this.whileHeating(sample, events);
  }

  private whileHeating(sample: Sample, events: ModeEvent[]): void {
    this.noteHome(sample.value);
    const start = this.cycle.heatingAt!;
    const elapsed = sample.time - start;
    const rise = sample.value - this.baseC;

    // An empty kettle: nothing to soak up the heat, so the reading climbs
    // several times faster than it does with water. (Recorded: 7 to 11 degC a
    // minute empty against 2.4 with water. A sensor that has just been moved
    // can make an ordinary run look up to 2.2 times its old rate, hence 2.5.)
    const usual = this.calibration.climbPerMin ?? null;
    if (usual !== null && usual > 0 && elapsed >= K.dryAfterMs) {
      const now = this.slopePerMinute(K.dryWindowMs, sample.time);
      this.fastRun = now !== null && now >= K.dryFactor * usual ? this.fastRun + 1 : 0;
      if (this.fastRun >= 2) this.tooFast = true;
    }

    if (!this.heatingConfirmed) {
      const cancel = (): void => {
        // Something warm came into view; it was not the burner.
        const resume = this.resume;
        this.resume = null;
        this.cycle = resume ? resume.cycle : emptyCycle();
        if (resume) {
          this.enter('resting', resume.since);
          this.forWater = resume.forWater;
          this.warm = resume.warm;
          this.home = [sample.value];
        } else {
          this.enter('idle', sample.time);
        }
      };
      this.fallenBack = rise < K.liftedBy ? this.fallenBack + 1 : 0;
      if (this.fallenBack >= 2) return cancel();
      // A burner under a kettle only goes up. Two readings running that are
      // well below the highest level reached so far: whatever lifted the
      // reading has gone again (a hand at the kettle read 30 degC for half a
      // minute, then 28.2).
      const sinceStart = this.samples.filter((s) => s.time >= start);
      let peak = -Infinity;
      for (let i = 2; i < sinceStart.length; i++) {
        peak = Math.max(peak, median([sinceStart[i - 2]!.value, sinceStart[i - 1]!.value, sinceStart[i]!.value]));
      }
      const lastTwo = sinceStart.slice(-2);
      if (lastTwo.length === 2 && lastTwo.every((s) => peak - s.value >= K.guessDrop)) return cancel();
      // ... and it keeps going up. Half a minute in which the reading stays
      // within a few tenths of a degree is something warm standing still.
      if (elapsed >= K.steadyAfterMs) {
        const window = this.lastWindow(K.steadyWindowMs, sample.time);
        if (window.length >= 8) {
          const values = window.map((s) => s.value);
          if (Math.max(...values) - Math.min(...values) <= K.steadySpread) return cancel();
        }
      }
      if (elapsed >= K.flatAfterMs) {
        const lastMinute = this.slopePerMinute(MINUTE, sample.time);
        if (lastMinute !== null && lastMinute < K.flatSlope) return cancel();
      }
      if (elapsed >= K.confirmAfterMs) {
        const stillClimbing = this.slopePerMinute(90 * SECOND, sample.time);
        if (rise < K.confirmRise || stillClimbing === null || stillClimbing < K.confirmSlope) return cancel();
        this.heatingConfirmed = true;
        this.resume = null;
        if (this.late) {
          // Follow the climb seen so far back down to the resting level. In
          // the two runs seen from the start, such a line met the resting
          // level 39 to 62 s before the burner was really lit, because
          // lighting it lifts the reading by a couple of degrees at once; so
          // the burner was lit about 50 s after where the line says.
          const seen = fitLine(this.samples.filter((s) => s.time >= this.late!.wokeAt));
          if (seen && seen.slope > 0) {
            const crossed = this.late.wokeAt - (seen.at(this.late.wokeAt) - this.late.base) / seen.slope;
            const lit = Math.max(crossed + K.ignitionLeadMs, this.late.wokeAt - K.lateMaxMs);
            this.cycle.heatingAt = Math.round(Math.min(this.late.wokeAt, lit));
          }
          events.push({
            time: this.cycle.heatingAt!, type: 'heating', manual: false,
            detail: { from_c: round(this.baseC), estimated: true, seen_from: this.late.wokeAt },
          });
        } else {
          events.push({ time: start, type: 'heating', manual: false, detail: { from_c: round(this.baseC) } });
        }
      }
    }

    // The climb, leaving out the first seconds where the flame's own jump is.
    const climb = fitLine(this.samples.filter((s) => s.time >= start + 15 * SECOND));
    // For the estimate only the last two minutes count. The second recorded
    // run started slowly and sped up (1.8 then 2.8 degC a minute); a line
    // through the whole climb ran a minute behind it.
    const lately = fitLine(this.samples.filter((s) => s.time >= Math.max(start + 15 * SECOND, sample.time - K.etaWindowMs)));
    const plateau = this.calibration.plateauC;
    // A kettle relit while still warm boils sooner than it usually does: its
    // usual time says nothing about this run.
    const usualMs = this.warm ? null : (this.calibration.boilMs ?? null);
    this.boilEta = null;
    this.etaBasis = null;
    this.levelPassed = false;
    if (lately && elapsed >= K.etaAfterMs && lately.slope * MINUTE > 0.3) {
      // Two things are known about this kettle from earlier boils: the level
      // it boiled at, and how long it took. The level is the guide: seen from
      // one place a kettle boils at the same reading to within a degree,
      // however full it is. How long it takes changes from day to day with
      // how much water is in it (recorded: 7 min 30 s one afternoon and 9 min
      // 30 s the next from the same spot), so the time only stands in where
      // there is no level to go by: before the first boil has been seen, and
      // once the reading has climbed past the level, which means the sensor
      // or the kettle has been moved. (A sensor moved so that the kettle
      // reads lower leaves the estimate too long for that one run; the level
      // is learned afresh from it.)
      if (plateau !== null) {
        if (lately.at(sample.time) > plateau + K.plateauTolerance) {
          this.levelPassed = true;
        } else {
          this.boilEta = sample.time + (plateau - lately.at(sample.time)) / lately.slope;
          this.etaBasis = 'level';
        }
      }
      const byTime = usualMs !== null ? start + usualMs : null;
      // Not once it is well overdue: then the usual time is no guide either.
      if (this.boilEta === null && byTime !== null && sample.time - byTime <= K.etaOverdueMs) {
        this.boilEta = byTime;
        this.etaBasis = 'time';
      }
    }
    // Is this run quicker or slower than the kettle usually is? Only where
    // the estimate comes from the level: one that is the usual time has
    // nothing to be compared with.
    if (this.boilEta !== null && this.etaBasis === 'level' && usualMs !== null) {
      const over = this.boilEta - start - usualMs;
      const now = over < 0 ? 'quicker' : 'slower';
      if (Math.abs(over) >= K.paceShowMs) this.pace = now;
      else if (Math.abs(over) < K.paceDropMs || this.pace !== now) this.pace = null;
    } else {
      this.pace = null;
    }

    this.comingToBoil = false;
    if (!this.heatingConfirmed || elapsed < K.boilMinMs || rise < K.boilMinRise || !climb) return;

    // Three ways to tell the boil, quickest first. The reading has reached
    // the level this kettle boils at (a little further down). Or it is close
    // to that level and the climb is letting up, for a boil that reads lower
    // today: knowing the level, half the slope is enough. Or, with no level
    // that fits, the climb has all but stopped, which takes most of a minute
    // of flat readings to be sure of (the stall, below). (Never while the
    // reading is falling: that is the burner going off, which the stall rule
    // sorts out.)
    const slow = this.slopePerMinute(K.slowWindowMs, sample.time);
    const near = plateau !== null && sample.value >= plateau - K.nearLevel && sample.value <= plateau + K.plateauTolerance;
    const slowed = slow !== null && slow <= K.slowFraction * climb.slope * MINUTE && slow >= -K.stallFloor;
    this.nearRun = near && slowed ? this.nearRun + 1 : 0;

    // Short of calling it: is the boil seconds away, or just begun? The page
    // says so in place of a countdown that can no longer be right. Either
    // the reading is all but at the level (the middle one of three, so that
    // one high reading does not count), or the climb has slowed, which is
    // all there is to go by when the level does not fit this run.
    this.slowRun = slowed ? this.slowRun + 1 : 0;
    if (this.slowRun >= 2 && this.slowedAt === null) this.slowedAt = sample.value;
    if (this.slowedAt !== null && sample.value > this.slowedAt + K.comingBand) this.slowedAt = null;
    const lastThree = this.samples.slice(-3).map((s) => s.value);
    const atLevel =
      plateau !== null && lastThree.length === 3 && median(lastThree) >= plateau - K.comingBand && sample.value <= plateau + K.plateauTolerance;
    this.comingToBoil = atLevel || this.slowedAt !== null;

    // The reading is where this kettle boils: boiling, now.
    const reached = plateau !== null && lastThree.length === 3 && median(lastThree) >= plateau - K.reachBand && sample.value <= plateau + K.plateauTolerance;

    if (reached || this.nearRun >= 2) {
      this.cycle.boilAt = sample.time;
      this.plateau = this.samples.slice(-2).map((s) => s.value);
      this.boilLevel = null;
      this.boilClimb = climb.slope * MINUTE;
      events.push({
        time: sample.time, type: 'boil', manual: false,
        detail: { plateau_c: round(sample.value), early: true, by: reached ? 'level' : 'slowing' },
      });
      this.enter('boiling', sample.time);
      return;
    }

    const recentSlope = this.slopePerMinute(K.stallWindowMs, sample.time);
    if (recentSlope === null) return;
    if (recentSlope > Math.max(K.stallFloor, K.stallFraction * climb.slope * MINUTE)) return;

    // The climb has stopped. Either the reading is sitting flat (boiling) or
    // it has stepped down (the burner was turned off before we saw a plateau).
    const lastMinute = this.lastWindow(MINUTE, sample.time);
    const level = median(lastMinute.slice(-3).map((s) => s.value));
    let peak = -Infinity;
    for (let i = 2; i < lastMinute.length; i++) {
      peak = Math.max(peak, median([lastMinute[i - 2]!.value, lastMinute[i - 1]!.value, lastMinute[i]!.value]));
    }

    if (peak - level >= K.offDrop) {
      // Burner off. Count it as a boil if it got to where this kettle boils,
      // or if we have never seen this kettle boil (people turn kettles off
      // because they have boiled).
      const reachedBoil = plateau === null || peak >= plateau - K.plateauTolerance;
      const boilSample = lastMinute.find((s) => s.value >= peak - 0.3) ?? sample;
      const offSample = lastMinute.find((s) => s.time > boilSample.time && s.value <= peak - K.offDrop) ?? sample;
      if (reachedBoil) {
        this.cycle.boilAt = boilSample.time;
        events.push({ time: boilSample.time, type: 'boil', manual: false, detail: { plateau_c: round(peak) } });
        this.learnPlateau(peak);
      }
      this.cycle.burnerOffAt = offSample.time;
      events.push({ time: offSample.time, type: 'burner_off', manual: false, detail: { boiled: reachedBoil } });
      this.enter('resting', offSample.time);
      return;
    }

    // One reading well below the three before it may be the burner going
    // off: a single low reading is enough to flatten the slope. Wait for the
    // next reading to tell a step down from a plateau.
    const lastFour = lastMinute.slice(-4).map((s) => s.value);
    if (lastFour.length === 4 && median(lastFour.slice(0, 3)) - lastFour[3]! >= K.offDrop) return;

    // Flat: boiling. It began with the first reading at the flat level.
    const flat = median(lastMinute.slice(-4).map((s) => s.value));
    const first = lastMinute.find((s) => s.value >= flat - 0.2) ?? sample;
    this.cycle.boilAt = first.time;
    this.plateau = this.samples.filter((s) => s.time >= first.time).map((s) => s.value);
    this.boilLevel = flat;
    this.boilClimb = null;
    events.push({ time: first.time, type: 'boil', manual: false, detail: { plateau_c: round(flat) } });
    this.enter('boiling', first.time);
  }

  private whileBoiling(sample: Sample, events: ModeEvent[]): void {
    // A boil called early may still be climbing its last degree, so a drop is
    // measured from where the reading stands now, not from the middle of
    // everything since the call. (Recorded: called at 46.4, sat at 47.8, then
    // the burner was turned down and it read 45.9. Against the middle of the
    // lot that was no drop, and 45.9 was learned as the level.)
    const level = this.boilClimb !== null ? this.top() : median(this.plateau);
    if (sample.value <= level - K.offDrop) {
      // Two readings in a row below the plateau: the burner is off.
      if (this.offCandidate === null) {
        this.offCandidate = sample.time;
        return;
      }
      this.learnPlateau(this.taught());
      this.cycle.burnerOffAt = this.offCandidate;
      events.push({ time: this.offCandidate, type: 'burner_off', manual: false, detail: { boiled: true } });
      this.enter('resting', this.cycle.burnerOffAt);
      // The kettle's level is now the lower one; a lift is measured from it.
      this.home = [sample.value];
      return;
    }
    this.offCandidate = null;
    this.plateau.push(sample.value);
    this.noteHome(sample.value);

    if (this.boilClimb !== null) {
      // This boil was called early, on the strength of the known level.
      const known = this.calibration.plateauC;
      if (known !== null && sample.value > known + K.plateauTolerance) {
        // It went on climbing, well past where this kettle boils (a boil
        // creeps up a degree or so, no more): that was a pause in the climb,
        // not the boil. Back to heating; with the level now passed it will
        // not be called early again.
        this.cycle.boilAt = null;
        this.plateau = [];
        this.boilLevel = null;
        this.boilClimb = null;
        this.nearRun = 0;
        this.comingToBoil = false;
        events.push({ time: sample.time, type: 'boil_withdrawn', manual: false, detail: { at_c: round(sample.value) } });
        this.enter('heating', this.cycle.heatingAt ?? sample.time);
        return;
      }
      if (this.boilLevel === null) {
        // Has the climb stopped yet? Where the reading stands then is what this boil teaches.
        // (Stopped, not falling: a reading on its way down is the burner going off.)
        const recent = this.slopePerMinute(K.stallWindowMs, sample.time);
        if (recent !== null && recent <= Math.max(K.stallFloor, K.stallFraction * this.boilClimb) && recent >= -K.stallFloor) {
          this.boilLevel = this.top();
        }
      }
    }
  }

  /** Where the reading stands during a boil: the middle of the last four readings at the boil. */
  private top(): number {
    return median(this.plateau.slice(-4));
  }

  /**
   * The level this boil teaches, as it ends with the burner going off or the
   * kettle being lifted. Where the climb was seen to stop, that level. A boil
   * called early and ended before that could be seen (the usual case: the
   * boil is called, someone comes and pours) teaches where the reading stood
   * at the end, but only if that is above the level already known: the
   * kettle was on the burner at that reading, so the known level was too low
   * for this run. A reading below the known level teaches nothing, since it
   * may only mean the kettle was taken off before it boiled.
   */
  private taught(): number | null {
    if (this.boilLevel !== null || this.boilClimb === null) return this.boilLevel;
    const known = this.calibration.plateauC;
    const top = this.top();
    return known !== null && top > known ? top : null;
  }

  /**
   * The kettle leaving or coming back. Returns true if this reading was not
   * one of the kettle in its place (it was away, or something was in the
   * way), so the caller should not treat it as a kettle reading.
   *
   * Neither is taken from one reading. Something crossing in front of the
   * sensor (a hand reaching for the stove) gives a single reading far from
   * the kettle's, about once a run: recorded 36.7 between 43.8 and 44.1,
   * 44.2 between 52.5 and 52.4, and 35.3 between 48.5 and 50.5, which, while
   * the kettle was heating, was taken for the pour and started the brew
   * timer. So the kettle has left, or is back, when the next reading says so
   * too. A real lift lasts ten seconds or more (recorded: 11 to 41 s away),
   * so it is still seen, one reading later, and is timed from the first.
   */
  private watchForLift(sample: Sample, events: ModeEvent[], firstLiftIsPour: boolean): boolean {
    if (this.away) {
      // Back when the reading is nearer to where the kettle was than to what
      // was seen when it left. (The uncovered grate cools fast: 77, 68, 66,
      // 64 degC in the second run. That fall is not the kettle returning.)
      const jump = this.away.values[0]! - this.away.homeLevel;
      const halfway = this.away.homeLevel + jump / 2;
      const back = jump > 0 ? sample.value < halfway : sample.value > halfway;
      if (!back) {
        // (If the reading before this looked like the kettle, it was something passing.)
        this.backSeen = null;
        this.away.values.push(sample.value);
        return true;
      }
      if (this.backSeen === null) {
        this.backSeen = { at: sample.time, value: sample.value };
        return true;
      }
      const backAt = this.backSeen.at;
      // Its level is taken from this reading, not the one before: that one
      // can catch the kettle on its way in (recorded: 79.2 with it away, then
      // 53.8, then 45.1 and steady; measured from 53.8 the kettle then looked
      // to have been lifted again).
      this.home = [sample.value];
      this.backSeen = null;
      this.away = null;
      this.backSeen = null;
      this.watchFrom = backAt;
      events.push({ time: backAt, type: 'kettle_back', manual: false, detail: {} });
      if (this.awayFrom !== null) {
        // The first time back after the pour: how long this household's
        // pour-and-refill takes. Not if it stayed away for minutes (left in
        // the sink), which says nothing about the pour.
        const away = backAt - this.awayFrom;
        this.awayFrom = null;
        if (away > 0 && away <= K.awayLongestMs) {
          const known = this.calibration.awayMs ?? null;
          this.calibration = { ...this.calibration, awayMs: Math.round(known === null ? away : known * 0.6 + away * 0.4) };
          this.calibrationChanged = true;
        }
      }
      return false;
    }
    if (this.home.length === 0) {
      this.liftSeen = null;
      if (!firstLiftIsPour) this.noteHome(sample.value);
      return false;
    }
    const homeLevel = median(this.home);
    const step = sample.value - homeLevel;
    if (Math.abs(step) < K.liftStep) {
      // (Whatever the reading before this was, the kettle is where it was.)
      this.liftSeen = null;
      if (!firstLiftIsPour) this.noteHome(sample.value);
      return false;
    }

    const seen = this.liftSeen;
    if (seen === null || Math.sign(seen.value - homeLevel) !== Math.sign(step)) {
      // The first reading away from the kettle's level. If it has been
      // lifted, that was somewhere between the previous reading and this
      // one: take the middle.
      const previous = this.samples[this.samples.length - 2];
      this.liftSeen = {
        at: previous ? Math.round((previous.time + sample.time) / 2) : sample.time,
        value: sample.value,
        within: previous ? round((sample.time - previous.time) / 2000) : 0,
      };
      return true;
    }

    // A second reading away from it, on the same side: the kettle has been lifted.
    this.liftSeen = null;
    const liftedAt = seen.at;
    this.away = { homeLevel, values: [seen.value, sample.value] };
    if (!firstLiftIsPour) {
      events.push({ time: liftedAt, type: 'kettle_lifted', manual: false, detail: {} });
      return true;
    }
    if (this.state === 'boiling' && this.plateau.length >= 3) this.learnPlateau(this.taught());
    const detail = { step_c: round(seen.value - homeLevel), within_s: seen.within };
    // An earlier pour of hot water can no longer be made a brew: this is the pour that counts now.
    this.closeWater(liftedAt, events);
    if (this.forWater) {
      // More hot water: no timer, but it is kept for a while in case it was a second brew.
      this.water = { id: liftedAt, at: liftedAt, pourFor: this.pourMs(), cycle: { ...this.cycle }, until: liftedAt + K.waterOfferMs };
      this.awayFrom = null;
      events.push({ time: liftedAt, type: 'pour', manual: false, detail: { ...detail, water: true } });
    } else {
      // The kettle has been lifted: the pour has begun. The brew timer starts
      // when it ends (advance), not now, or it would run a pour's length early.
      this.addBrew({
        id: liftedAt,
        state: 'pouring',
        since: liftedAt,
        cycle: { ...this.cycle, pourAt: liftedAt, pourManual: false },
        pourFor: this.pourMs(),
      });
      this.awayFrom = liftedAt;
      events.push({ time: liftedAt, type: 'pour', manual: false, detail });
    }
    // The kettle's round ends with its pour. It stays followed until it is back on the stove.
    this.kettleIdle(liftedAt);
    return true;
  }

  private noteHome(value: number): void {
    this.home.push(value);
    if (this.home.length > 3) this.home.shift();
  }

  /** Takes in what a boil has to teach. `level` is null when it showed how long the kettle took but not at what reading it boils. */
  private learnPlateau(level: number | null): void {
    const { plateauC: known, runs, boilMs, climbPerMin } = this.calibration;
    const lit = this.cycle.heatingAt ?? 0;
    const boiled = this.cycle.boilAt ?? 0;
    const climbMs = boiled - lit;
    // A full-length climb from cold: a kettle of water coming to the boil. A
    // frying pan reached its "plateau" two minutes after the burner was lit,
    // and a kettle relit while still warm gets there sooner than it usually does.
    const full = climbMs >= K.relearnMinMs && !this.warm;
    const far = known !== null && level !== null && Math.abs(level - known) > K.plateauTolerance;
    const mix = (old: number | null | undefined, now: number): number => (old == null ? now : old * 0.6 + now * 0.4);
    // How long it took and how fast it climbed are only learned from full-length climbs.
    const climb = full ? fitLine(this.samples.filter((s) => s.time >= lit + 15 * SECOND && s.time <= boiled)) : null;
    const rate = climb && climb.slope > 0 ? climb.slope * MINUTE : null;
    const time = full ? { boilMs: Math.round(mix(boilMs, climbMs)) } : {};

    if (level === null) {
      if (!full) return;
      this.calibration = { ...this.calibration, ...time, ...(rate === null ? {} : { climbPerMin: round(mix(climbPerMin, rate)) }) };
    } else if (far && full) {
      // Boils of one kettle seen from one place agree to within a degree or
      // so. A full-length climb to a quite different level is a step change:
      // the sensor or the kettle has moved. Averaging it in would leave the
      // estimate wrong for many runs, so the new level is taken outright,
      // and with it the rate of climb, which moves with the level. How long
      // the kettle takes does not, so that is still averaged.
      this.calibration = { ...this.calibration, plateauC: round(level), runs: 1, ...time, ...(rate === null ? {} : { climbPerMin: round(rate) }) };
    } else if (far && runs >= 2) {
      // A short climb to an odd level, with a level already well known: not
      // this kettle boiling. Learn nothing.
      return;
    } else {
      this.calibration = {
        ...this.calibration,
        plateauC: round(known === null ? level : known * 0.6 + level * 0.4),
        runs: runs + 1,
        ...time,
        ...(rate === null ? {} : { climbPerMin: round(mix(climbPerMin, rate)) }),
      };
    }
    this.calibrationChanged = true;
  }
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
