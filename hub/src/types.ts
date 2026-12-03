/** Where a reading reached the hub from. */
export type Source = 'ble' | 'serial' | 'sim';

/** One temperature sample from a sensor, stamped with the hub's clock. */
export interface Reading {
  sensorId: string;
  /** Sample counter from the sensor. Over Bluetooth only its low 8 bits arrive. */
  seq: number;
  /** Temperature of whatever the sensor is pointed at, in degrees Celsius. */
  objectC: number;
  /** Temperature of the sensor itself, in degrees Celsius. */
  ambientC: number;
  source: Source;
  /** Bluetooth signal strength in dBm, when the reading came over Bluetooth. */
  rssi: number | null;
  /**
   * Milliseconds since the Unix epoch: when the reading was taken where the
   * hub can work that out (sources/fill.ts), otherwise when it arrived.
   */
  time: number;
  /** True when the reading was recovered from a later broadcast, not heard in its own. */
  filled?: boolean;
}

/** What a sensor says about itself. Every field but the id is optional. */
export interface SensorInfo {
  sensorId: string;
  name?: string;
  firmware?: string;
  periodMs?: number;
  emissivity?: number;
  /** True when the sensor sleeps its infrared sensor between readings. */
  powerSave?: boolean;
  /** Why the sensor last restarted, in its own word: power_on, watchdog, requested, soft, ... */
  resetReason?: string;
  /** Seconds since the sensor last restarted. */
  uptimeS?: number;
}

/** Settings kept on the sensor itself, which the hub can ask it to change. */
export interface DeviceSettingsPatch {
  periodMs?: number;
  powerSave?: boolean;
  /** The name the sensor broadcasts. Changing it restarts the sensor. */
  name?: string;
}

/** How the hub can reach a sensor to change its settings, if at all. */
export type DeviceLink = 'usb' | 'bluetooth';

export interface DeviceControl {
  /** The way this sensor's settings can be changed right now, or null if there is none. */
  link(sensorId: string): DeviceLink | null;
  /** Applies the changes on the sensor. Rejects with a message a person can act on. */
  apply(sensorId: string, patch: DeviceSettingsPatch): Promise<void>;
}

/** A failed read reported by the sensor (USB only). */
export interface SensorFault {
  sensorId: string;
  error: string;
  time: number;
}

/** A place readings come from. */
export interface ReadingSource {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface SourceHandlers {
  reading(reading: Reading): void;
  info(info: SensorInfo): void;
  fault(fault: SensorFault): void;
  /** A human-readable note about the source itself (connected, lost, retrying). */
  log(message: string): void;
}
