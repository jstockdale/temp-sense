// A short chime for "press now". Browsers only let a page make sound after
// the person has tapped something on it, so sound is off until they turn it
// on, and after a reload it comes back with their next tap.

const KEY = 'temp-sense.sound';
let context: AudioContext | null = null;

function wanted(): boolean {
  try {
    return localStorage.getItem(KEY) === 'on';
  } catch {
    return false;
  }
}

function beep(at: number, frequency: number, length: number): void {
  if (!context) return;
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.frequency.value = frequency;
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(0.3, at + 0.02);
  gain.gain.linearRampToValueAtTime(0, at + length);
  oscillator.connect(gain).connect(context.destination);
  oscillator.start(at);
  oscillator.stop(at + length + 0.02);
}

/** True when a chime would actually be heard. */
export function soundOn(): boolean {
  return wanted() && context?.state === 'running';
}

/** Call from a click. Returns whether sound is now on. */
export async function setSound(on: boolean): Promise<boolean> {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch {
    // Private browsing: the choice lasts until the page is closed.
  }
  if (!on) return false;
  context ??= new AudioContext();
  await context.resume();
  beep(context.currentTime, 660, 0.12); // so the person hears that it works
  return context.state === 'running';
}

/** Three rising notes, `times` times over. Silent if sound is off. */
export function chime(times = 1): void {
  if (!soundOn() || !context) return;
  for (let i = 0; i < times; i++) {
    const at = context.currentTime + i * 1.1;
    beep(at, 660, 0.18);
    beep(at + 0.25, 880, 0.18);
    beep(at + 0.5, 1100, 0.3);
  }
}

/** Two level notes: the kettle is boiling. Silent if sound is off. */
export function boilChime(): void {
  if (!soundOn() || !context) return;
  const now = context.currentTime;
  beep(now, 880, 0.22);
  beep(now + 0.32, 880, 0.3);
}

/**
 * How the "press now" chime repeats, `sinceMs` after the brew timer ran out:
 * every 10 s for the first minute (it is ready, enjoy), then twice over every
 * 6 s until five minutes (someone has forgotten it), then twice every 30 s
 * until the hub closes the cycle by itself at ten minutes.
 */
export function pressCadence(sinceMs: number): { everyMs: number; times: number } | null {
  if (sinceMs < 0 || sinceMs >= 10 * 60_000) return null;
  if (sinceMs < 60_000) return { everyMs: 10_000, times: 1 };
  if (sinceMs < 5 * 60_000) return { everyMs: 6_000, times: 2 };
  return { everyMs: 30_000, times: 2 };
}

// After a reload the choice is remembered, but the browser wants a tap first.
if (wanted()) {
  const resume = (): void => {
    context ??= new AudioContext();
    void context.resume();
  };
  window.addEventListener('pointerdown', resume, { once: true });
  window.addEventListener('keydown', resume, { once: true });
}
