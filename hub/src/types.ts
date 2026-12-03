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
  /** Milliseconds since the Unix epoch, taken when the hub received it. */
  time: number;
}

/** What a sensor says about itself. Every field but the id is optional. */
export interface SensorInfo {
  sensorId: string;
  name?: string;
  firmware?: string;
  periodMs?: number;
  emissivity?: number;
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
