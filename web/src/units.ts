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

/** "5 s ago", "12 min ago", "3 h ago", "2 days ago". */
export function formatAge(seconds: number): string {
  if (seconds < 1.5) return 'just now';
  if (seconds < 90) return `${Math.round(seconds)} s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}
