// Temperatures travel in Celsius; the page converts for display only.

export type Unit = 'C' | 'F';

export function convert(celsius: number, unit: Unit): number {
  return unit === 'F' ? celsius * 1.8 + 32 : celsius;
}

/** "24.3 °C". One decimal: the sensor's noise is about 0.2 degC, so more would be false precision. */
export function formatTemperature(celsius: number | null | undefined, unit: Unit, digits = 1): string {
  if (celsius === null || celsius === undefined || !Number.isFinite(celsius)) return '–';
  return `${convert(celsius, unit).toFixed(digits)} °${unit}`;
}

export function formatBucket(ms: number): string {
  if (ms < 60_000) return `${ms / 1000}-second`;
  if (ms < 3_600_000) return `${ms / 60_000}-minute`;
  if (ms < 86_400_000) return `${ms / 3_600_000}-hour`;
  return 'daily';
}

/**
 * "just now", "5 s ago", "12 min ago", "3 h ago", "2 days ago". Anything
 * younger than `freshFor` seconds is "just now": set that a little above the
 * time between readings, so that a sensor reporting on time says "just now"
 * steadily instead of counting up and starting over with each reading.
 */
export function formatAge(seconds: number, freshFor = 1.5): string {
  if (seconds < freshFor) return 'just now';
  if (seconds < 90) return `${Math.round(seconds)} s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}

/** "3:05" from a number of seconds. Negative values count as zero. */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** "8 min 38 s", "45 s". */
export function formatSpan(ms: number): string {
  const whole = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  if (minutes === 0) return `${seconds} s`;
  return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds} s`;
}

/** An estimate, said no more exactly than it is known: "4½ min", "1 min", "any moment". */
export function formatRough(seconds: number): string {
  if (seconds <= 20) return 'any moment';
  if (seconds < 75) return '1 min';
  const halves = Math.round(seconds / 30);
  return `${Math.floor(halves / 2)}${halves % 2 ? '½' : ''} min`;
}

/** A time of day with seconds, in the reader's own format: "11:39:01 PM". */
export function formatTimeOfDay(ms: number, seconds = true): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: seconds ? '2-digit' : undefined });
}

/** "3:30" or "210" -> 210. Null if it is not a time. */
export function parseSteep(text: string): number | null {
  const trimmed = text.trim();
  const clock = /^(\d{1,2}):([0-5]\d)$/.exec(trimmed);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  if (/^\d{1,4}$/.test(trimmed)) return Number(trimmed);
  return null;
}
