// The page's sounds. Each thing worth hearing has its own sound, so they can
// be told apart from across the kitchen without looking, and each comes in a
// few versions to choose from (the Edit dialog plays them):
//
//   boil      the kettle is boiling (repeats until it is seen to, louder after a minute)
//   brew      the pour was seen and the brew timer is running
//   press     time to press (played once)
//   waiting   still waiting to be pressed (repeats, more often and louder with time)
//   alarm     something is wrong: an empty kettle
//
// The sounds that repeat are queued on the sound system's own clock, half a
// minute ahead, and topped up whenever the page hears from the hub. A page's
// timers cannot be trusted with this: a browser runs them as seldom as once
// a minute in a tab that has been in the background for a while, which is
// exactly where this page is when the kettle boils.
//
// Any of them can be set to "None", for someone who wants only some of them.
// With every one set to None there is nothing to hear whatever the switch
// says, and the panel's button says so (soundState).
//
// Sound is on unless the person has switched it off, and the choice is kept
// from one load of the page to the next. Browsers only let a page make sound
// once the person has tapped or typed something on it, so after a reload the
// sound system is started at once if the browser allows it, and otherwise
// with the first tap or key.

const KEY = 'temp-sense.sound';
let context: AudioContext | null = null;
let output: AudioNode | null = null;
/** Where notes go while a repeating sound is being queued: its own volume control, so it can be cut short. */
let sink: AudioNode | null = null;

/**
 * Where every sound goes: through a limiter, so that loud notes sounding
 * together are held just under full volume instead of crackling.
 */
function out(): AudioNode {
  if (!output) {
    const limiter = context!.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 6;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.15;
    limiter.connect(context!.destination);
    output = limiter;
  }
  return output;
}

/** Whether sound is switched on: the person's choice, on until they say otherwise. */
export function soundWanted(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
}

/** The overtones of a struck bell or bar, as [multiple of the note, share of its loudness]. */
const BELL: [number, number][] = [[1, 1], [2, 0.4], [3, 0.15], [4.2, 0.06]];
/** A plain, hard tone for alarms. */
const HARSH: [number, number][] = [[1, 1], [3, 0.5], [5, 0.25]];
/** A soft, round tone. */
const SOFT: [number, number][] = [[1, 1], [2, 0.12]];

/** One note: struck at `at`, ringing down over `length` seconds. */
function note(at: number, frequency: number, length: number, loudness = 0.3, overtones = BELL): void {
  if (!context) return;
  for (const [multiple, share] of overtones) {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = frequency * multiple;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(loudness * share, at + 0.012);
    // Higher overtones die away sooner, as they do on a real bell.
    gain.gain.exponentialRampToValueAtTime(0.0001, at + length / Math.sqrt(multiple));
    oscillator.connect(gain).connect(sink ?? out());
    oscillator.start(at);
    oscillator.stop(at + length + 0.05);
  }
}

/** A tone that slides from one pitch to another over `length` seconds. */
function slide(at: number, from: number, to: number, length: number, loudness = 0.3, wave: OscillatorType = 'sine'): void {
  if (!context) return;
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = wave;
  oscillator.frequency.setValueAtTime(from, at);
  oscillator.frequency.exponentialRampToValueAtTime(to, at + length);
  // Pointed waves sound louder than a sine at the same level.
  const peak = wave === 'sine' ? loudness : loudness * 0.45;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + 0.02);
  gain.gain.setValueAtTime(peak, at + length * 0.8);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
  oscillator.connect(gain).connect(sink ?? out());
  oscillator.start(at);
  oscillator.stop(at + length + 0.05);
}

// The notes the sounds are made of.
const [C4, G4, C5, E5, G5, C6, E6, G6] = [261.63, 392, 523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98];

export type SoundName = 'boil' | 'brew' | 'press' | 'waiting' | 'alarm';

interface Version {
  id: string;
  /** What the Edit dialog calls it. */
  label: string;
  /** Plays it starting at `at`, and returns how long it lasts in seconds. */
  play(at: number, loudness: number): number;
}

/** Every sound, with the versions it comes in. The first of each is the one used until another is chosen. */
export const SOUNDS: Record<SoundName, { label: string; versions: Version[] }> = {
  boil: {
    label: 'Kettle boiling',
    versions: [
      {
        // Two bell strokes, each a note with the one a fourth above it, over a soft low note for warmth.
        id: 'doorbell', label: 'Doorbell',
        play: (at, l) => {
          for (const d of [0, 0.38]) {
            note(at + d, G5, 0.9, l);
            note(at + d, C6, 0.9, l * 0.6);
            note(at + d, C5, 0.7, l * 0.5, SOFT);
          }
          return 1.2;
        },
      },
      {
        // Two bells struck in turn, quickly, as a telephone's are, then both left to ring.
        id: 'ring', label: 'Ring',
        play: (at, l) => {
          for (let i = 0; i < 10; i++) note(at + i * 0.06, i % 2 ? E6 : C6, 0.12, l * 0.8);
          note(at + 0.6, C6, 0.7, l * 0.8);
          note(at + 0.6, E6, 0.7, l * 0.8);
          return 1.2;
        },
      },
      { id: 'whistle', label: 'Whistle', play: (at, l) => (slide(at, 900, 1900, 0.5, l * 0.8), slide(at + 0.5, 1900, 1850, 0.5, l * 0.8), 1.0) },
      { id: 'triplet', label: 'Three taps', play: (at, l) => ([0, 0.16, 0.32].forEach((d) => note(at + d, C6, 0.25, l)), 0.6) },
    ],
  },
  brew: {
    label: 'Brew timer started',
    versions: [
      { id: 'taps', label: 'Soft taps', play: (at, l) => (note(at, C4, 0.18, l * 0.75, SOFT), note(at + 0.2, C4, 0.3, l * 0.75, SOFT), 0.5) },
      { id: 'drop', label: 'Drop', play: (at, l) => (slide(at, 1100, 420, 0.14, l * 0.9), 0.2) },
      { id: 'step', label: 'Step up', play: (at, l) => (note(at, C5, 0.25, l * 0.7, SOFT), note(at + 0.15, G5, 0.4, l * 0.7, SOFT), 0.55) },
    ],
  },
  press: {
    label: 'Time to press',
    versions: [
      {
        id: 'fanfare', label: 'Fanfare',
        play: (at, l) => {
          [[0, C5, 0.35], [0.14, E5, 0.35], [0.28, G5, 0.35], [0.42, C6, 0.25], [0.62, G5, 0.25]].forEach(([d, f, n]) => note(at + d!, f!, n!, l));
          note(at + 0.76, C6, 1.4, l * 1.2);
          return 2.2;
        },
      },
      {
        id: 'tada', label: 'Ta-da',
        play: (at, l) => {
          [C5, E5, G5].forEach((f) => note(at, f, 0.22, l * 0.7));
          [C6, E6, G6].forEach((f) => note(at + 0.24, f, 1.5, l * 0.7));
          return 1.8;
        },
      },
      {
        id: 'tune', label: 'Little tune',
        play: (at, l) => {
          [[0, G5], [0.16, C6], [0.32, E6], [0.56, C6], [0.72, E6]].forEach(([d, f]) => note(at + d!, f!, 0.3, l));
          note(at + 0.9, G6, 1.3, l * 1.1);
          return 2.2;
        },
      },
    ],
  },
  waiting: {
    label: 'Still waiting to be pressed',
    versions: [
      { id: 'rising', label: 'Three rising', play: (at, l) => (note(at, E5, 0.3, l), note(at + 0.16, G5, 0.3, l), note(at + 0.32, C6, 0.5, l), 0.75) },
      { id: 'dingdong', label: 'Ding-dong', play: (at, l) => (note(at, C6, 0.45, l), note(at + 0.28, G5, 0.7, l), 0.85) },
      { id: 'knock', label: 'Knock knock', play: (at, l) => ([0, 0.13, 0.26].forEach((d) => note(at + d, C6, 0.14, l * 1.1)), 0.6) },
    ],
  },
  alarm: {
    label: 'Empty kettle',
    versions: [
      {
        id: 'twotone', label: 'Two-tone',
        play: (at, l) => {
          for (let i = 0; i < 3; i++) {
            note(at + i * 0.36, 440, 0.16, l * 0.65, HARSH);
            note(at + i * 0.36 + 0.18, 587.33, 0.16, l * 0.65, HARSH);
          }
          return 1.1;
        },
      },
      { id: 'siren', label: 'Siren', play: (at, l) => ([0, 0.4, 0.8].forEach((d) => slide(at + d, 520, 1040, 0.36, l, 'sawtooth')), 1.2) },
      { id: 'beeps', label: 'Rapid beeps', play: (at, l) => ([0, 0.14, 0.28, 0.42, 0.56].forEach((d) => note(at + d, 880, 0.09, l * 0.7, HARSH)), 0.7) },
    ],
  },
};

const choiceKey = (name: SoundName): string => `${KEY}.${name}`;
/** The choice that switches one sound off. */
export const NONE = 'none';
/** Choices made where they cannot be stored (private browsing): kept until the page is closed. */
const unsaved = new Map<SoundName, string>();

/** The id of the version in use for a sound, or NONE if it has been switched off. */
export function chosen(name: SoundName): string {
  let stored: string | null = unsaved.get(name) ?? null;
  try {
    stored ??= localStorage.getItem(choiceKey(name));
  } catch {
    // Private browsing: the first version.
  }
  const versions = SOUNDS[name].versions;
  return stored === NONE || versions.some((v) => v.id === stored) ? stored! : versions[0]!.id;
}

/** The version to play for a sound, or null if that sound is switched off. */
function versionOf(name: SoundName, id = chosen(name)): Version | null {
  if (id === NONE) return null;
  return SOUNDS[name].versions.find((v) => v.id === id) ?? SOUNDS[name].versions[0]!;
}

/**
 * What the panel's Sound button should say. "none": every sound is set to
 * None, so nothing will be heard whichever way the switch is. Otherwise the
 * switch: "on" or "off".
 */
export function soundState(): 'on' | 'off' | 'none' {
  if ((Object.keys(SOUNDS) as SoundName[]).every((name) => chosen(name) === NONE)) return 'none';
  return soundWanted() ? 'on' : 'off';
}

/** True when a sound would actually be heard: switched on, and the browser has let the sound system start. */
function soundOn(): boolean {
  return soundWanted() && context?.state === 'running';
}

/** Plays a sound in its chosen version, `times` times over. Silent if sound is off. */
function play(name: SoundName, times = 1, loudness = 0.3): void {
  const version = versionOf(name);
  if (!soundOn() || !context || !version) return;
  let at = context.currentTime;
  for (let i = 0; i < times; i++) at += version.play(at, loudness);
}

/**
 * Plays one version of a sound because the person tapped it in the Edit
 * dialog, whether or not sound is switched on, and makes it the one in use.
 * NONE plays nothing and switches that sound off. If the sound is repeating
 * at the time, the next keepRinging call takes up the change.
 */
export async function choose(name: SoundName, id: string): Promise<void> {
  unsaved.set(name, id);
  try {
    localStorage.setItem(choiceKey(name), id);
    unsaved.delete(name);
  } catch {
    // Private browsing: the choice lasts until the page is closed.
  }
  const version = versionOf(name, id);
  if (!version) return;
  context ??= new AudioContext();
  await context.resume();
  version.play(context.currentTime, 0.3);
}

/** Switches sound on or off and remembers it. Call from a click. Returns whether sound can now be heard. */
export async function setSound(on: boolean): Promise<boolean> {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch {
    // Private browsing: the choice lasts until the page is closed.
  }
  if (!on) {
    stopRinging();
    return false;
  }
  context ??= new AudioContext();
  await context.resume();
  note(context.currentTime, 660, 0.25); // so the person hears that it works
  return context.state === 'running';
}

/** Time to press. */
export const fanfare = (): void => play('press');
/** The pour was seen and the brew timer has started. */
export const brewChime = (): void => play('brew');

/** How a repeating sound goes at one moment: how often, how many times over, how loud. */
export interface Cadence {
  everyMs: number;
  times: number;
  loudness: number;
}

/** How far ahead repeats are queued, in seconds. */
const AHEAD = 30;
/** The repeating sound now queued: which one, in which version, its volume control, and when its next ring is due on the sound clock. */
let ringing: { key: string; version: string; bus: GainNode; nextAt: number } | null = null;

/**
 * Keeps a sound repeating. Call it as often as you like while the sound is
 * wanted (on every message from the hub, and on a timer): each call queues
 * whatever rings are due in the next half minute and not queued yet.
 *
 * `key` names what is being rung for; a different key replaces what was
 * ringing. `cadence` gives the pattern at a time since it began, or null once
 * it is over; `sinceMs` is how long ago it began; a new one waits
 * `firstAfterMs` before its first ring.
 *
 * A sound set to None does not ring, and stops at once if it was ringing. A
 * sound changed to another version while it rings carries on in the new one
 * from its next turn (the Edit dialog has just played it once).
 */
export function keepRinging(key: string, name: SoundName, cadence: (sinceMs: number) => Cadence | null, sinceMs: number, firstAfterMs = 0): void {
  const version = versionOf(name);
  if (!soundOn() || !context || !version) return stopRinging();
  const now = context.currentTime;
  if (ringing?.key !== key || ringing.version !== version.id) {
    const changed = ringing?.key === key;
    stopRinging();
    const bus = context.createGain();
    bus.connect(out());
    const wait = changed ? (cadence(sinceMs)?.everyMs ?? 0) : firstAfterMs;
    ringing = { key, version: version.id, bus, nextAt: now + wait / 1000 };
  }
  // After a long sleep, carry on from now: not all the missed rings at once.
  if (ringing.nextAt < now) ringing.nextAt = now;
  sink = ringing.bus;
  try {
    while (ringing.nextAt < now + AHEAD) {
      const pattern = cadence(sinceMs + (ringing.nextAt - now) * 1000);
      if (!pattern) break;
      let at = ringing.nextAt;
      for (let i = 0; i < pattern.times; i++) at += version.play(at, pattern.loudness);
      ringing.nextAt += pattern.everyMs / 1000;
    }
  } finally {
    sink = null;
  }
}

/** Stops the repeating sound, including the rings already queued. */
export function stopRinging(): void {
  if (!ringing) return;
  const { bus } = ringing;
  ringing = null;
  if (!context) return;
  // Faded over a few hundredths of a second: cutting a note dead makes a click.
  bus.gain.setTargetAtTime(0, context.currentTime, 0.03);
  window.setTimeout(() => bus.disconnect(), 1000);
}

/** An empty kettle: the alarm every 5 s for as long as it lasts. */
export const alarmCadence = (): Cadence => ({ everyMs: 5_000, times: 1, loudness: 0.3 });

/**
 * How the press chime repeats, `sinceMs` after the brew timer ran out. Hard
 * to ignore from the start, and harder as it waits: every 5 s for the first
 * minute, then twice over and louder every 4 s until five minutes, then
 * twice every 20 s until the hub closes the cycle by itself at ten minutes
 * (by then nobody is in the room, and it should not drive the next person
 * who walks in out again).
 */
export function pressCadence(sinceMs: number): Cadence | null {
  if (sinceMs < 0 || sinceMs >= 10 * 60_000) return null;
  if (sinceMs < 60_000) return { everyMs: 5_000, times: 1, loudness: 0.3 };
  if (sinceMs < 5 * 60_000) return { everyMs: 4_000, times: 2, loudness: 0.4 };
  return { everyMs: 20_000, times: 2, loudness: 0.4 };
}

/**
 * How the boil sound repeats, `sinceMs` after this page saw the kettle come
 * to the boil. A boiling kettle wants someone now, so it rings from the
 * first moment: every 4 s for a minute, then twice over and louder every 3 s
 * for a minute, then twice every 8 s for as long as it boils (it does not
 * give up on a kettle that is boiling dry).
 */
export function boilCadence(sinceMs: number): Cadence | null {
  if (sinceMs < 0) return null;
  if (sinceMs < 60_000) return { everyMs: 4_000, times: 1, loudness: 0.4 };
  if (sinceMs < 2 * 60_000) return { everyMs: 3_000, times: 2, loudness: 0.6 };
  return { everyMs: 8_000, times: 2, loudness: 0.6 };
}

/**
 * Starts the sound system if sound is switched on and it is not running yet.
 * Tried as the page loads, which the browser may refuse, and again on every
 * tap and key, which it does not.
 */
function wake(): void {
  if (!soundWanted()) return;
  try {
    context ??= new AudioContext();
    if (context.state !== 'running') void context.resume().catch(() => undefined);
  } catch {
    // No sound system in this browser: the page works without.
  }
}

wake();
window.addEventListener('pointerdown', wake);
window.addEventListener('keydown', wake);
