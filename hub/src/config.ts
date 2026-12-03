import path from 'node:path';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** Directory holding the built web page, or null to serve the API only. */
  webDir: string | null;
  ble: { enabled: boolean; adapter: string | null; rescanMs: number };
  /** 'auto' looks for a XIAO, 'off' disables USB, anything else is a device path. */
  serial: string;
  sim: boolean;
  mqtt: { url: string; prefix: string; discoveryPrefix: string } | null;
  /** Individual readings older than this are dropped; per-minute summaries are kept. */
  rawRetentionDays: number;
  /** A sensor with no reading for this long is reported as offline. */
  staleAfterMs: number;
}

function number(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const text = env[key];
  if (text === undefined || text === '') return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a non-negative number, got "${text}"`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Config {
  const sim = ['1', 'true', 'on', 'yes'].includes((env.TEMP_SENSE_SIM ?? '').toLowerCase());
  const ble = (env.TEMP_SENSE_BLE ?? 'on').trim();
  const bleOff = ['off', '0', 'false', 'no'].includes(ble.toLowerCase());
  const mqttUrl = (env.TEMP_SENSE_MQTT_URL ?? '').trim();
  return {
    host: env.TEMP_SENSE_HOST ?? '0.0.0.0',
    port: number(env, 'TEMP_SENSE_PORT', 8080),
    // Simulated readings get their own directory so they can never end up in
    // the real history.
    dataDir: path.resolve(cwd, env.TEMP_SENSE_DATA ?? (sim ? 'data-sim' : 'data')),
    webDir: env.TEMP_SENSE_WEB === 'off' ? null : path.resolve(cwd, env.TEMP_SENSE_WEB ?? 'dist/web'),
    ble: {
      enabled: !bleOff,
      adapter: bleOff || ['on', '1', 'true', 'yes', ''].includes(ble.toLowerCase()) ? null : ble,
      rescanMs: number(env, 'TEMP_SENSE_BLE_RESCAN_S', 2.5) * 1000,
    },
    serial: (env.TEMP_SENSE_SERIAL ?? 'auto').trim() || 'auto',
    sim,
    mqtt: mqttUrl
      ? {
          url: mqttUrl,
          prefix: env.TEMP_SENSE_MQTT_PREFIX ?? 'temp-sense',
          discoveryPrefix: env.TEMP_SENSE_MQTT_DISCOVERY_PREFIX ?? 'homeassistant',
        }
      : null,
    rawRetentionDays: number(env, 'TEMP_SENSE_RAW_DAYS', 30),
    staleAfterMs: number(env, 'TEMP_SENSE_STALE_S', 60) * 1000,
  };
}
