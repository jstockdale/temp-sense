// Reads temp-sense readings from a XIAO plugged in over USB. The firmware
// prints one JSON object per line; see parseLine for the three kinds.

import { ReadlineParser, SerialPort } from 'serialport';
import type { Reading, ReadingSource, SensorFault, SensorInfo, SourceHandlers } from '../types.js';

export type SerialLine =
  | { kind: 'reading'; reading: Omit<Reading, 'time' | 'source' | 'rssi'> }
  | { kind: 'info'; info: SensorInfo }
  | { kind: 'fault'; fault: Omit<SensorFault, 'time'> };

const ADDRESS = /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/;

/** Turns one line of firmware output into a typed value, or null if it is not one of ours. */
export function parseLine(line: string): SerialLine | null {
  const text = line.trim();
  if (!text.startsWith('{')) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || !ADDRESS.test(v.id)) return null;
  const sensorId = v.id;

  if (v.type === 'reading') {
    if (!Number.isSafeInteger(v.seq) || (v.seq as number) < 0) return null;
    if (typeof v.object_c !== 'number' || typeof v.ambient_c !== 'number') return null;
    if (!Number.isFinite(v.object_c) || !Number.isFinite(v.ambient_c)) return null;
    return { kind: 'reading', reading: { sensorId, seq: v.seq as number, objectC: v.object_c, ambientC: v.ambient_c } };
  }
  if (v.type === 'info') {
    const info: SensorInfo = { sensorId };
    if (typeof v.name === 'string') info.name = v.name;
    if (typeof v.fw === 'string') info.firmware = v.fw;
    if (typeof v.period_ms === 'number' && v.period_ms > 0) info.periodMs = v.period_ms;
    if (typeof v.emissivity === 'number' && v.emissivity > 0) info.emissivity = v.emissivity;
    return { kind: 'info', info };
  }
  if (v.type === 'error') {
    if (typeof v.error !== 'string') return null;
    return { kind: 'fault', fault: { sensorId, error: v.error } };
  }
  return null;
}

// USB ids of a XIAO nRF52840 running an Arduino sketch (plain and Sense). The
// bootloader uses 0x0044 / 0x0045, which is deliberately not matched: opening
// the bootloader's port would get in the way of a firmware upload.
const SEEED_VENDOR = '2886';
const XIAO_PRODUCTS = new Set(['8044', '8045']);
const POLL_MS = 5_000;

export async function findXiao(): Promise<string | null> {
  const ports = await SerialPort.list();
  const match = ports.find(
    (port) =>
      port.vendorId?.toLowerCase() === SEEED_VENDOR && XIAO_PRODUCTS.has((port.productId ?? '').toLowerCase()),
  );
  return match?.path ?? null;
}

export class SerialSource implements ReadingSource {
  private port: SerialPort | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private waitingLogged = false;

  constructor(
    private readonly handlers: SourceHandlers,
    /** 'auto' to look for a XIAO, or a device path such as /dev/ttyACM0. */
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.tryOpen();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const port = this.port;
    this.port = null;
    if (port?.isOpen) await new Promise<void>((resolve) => port.close(() => resolve()));
  }

  private retryLater(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tryOpen(), POLL_MS);
  }

  private async tryOpen(): Promise<void> {
    let path: string | null;
    try {
      path = this.path === 'auto' ? await findXiao() : this.path;
    } catch (error) {
      this.handlers.log(`usb: could not list serial ports: ${(error as Error).message}`);
      path = null;
    }
    if (!path) {
      if (!this.waitingLogged) this.handlers.log('usb: no XIAO plugged in; will keep looking');
      this.waitingLogged = true;
      this.retryLater();
      return;
    }

    // The baud rate is ignored by a USB serial device, with one exception:
    // 1200 tells the XIAO to reboot into its bootloader, so never use that.
    // lock: false lets a firmware upload take the port over while the hub runs.
    const port = new SerialPort({ path, baudRate: 115200, autoOpen: false, lock: false });
    const opened = await new Promise<Error | null>((resolve) => port.open((error) => resolve(error)));
    if (opened) {
      if (!this.waitingLogged) this.handlers.log(`usb: cannot open ${path}: ${opened.message}; will keep trying`);
      this.waitingLogged = true;
      this.retryLater();
      return;
    }
    this.port = port;
    this.waitingLogged = false;
    this.handlers.log(`usb: reading from ${path}`);

    const lines = port.pipe(new ReadlineParser({ delimiter: '\n' }));
    lines.on('data', (line: string) => this.onLine(line));
    port.on('error', (error) => this.handlers.log(`usb: ${error.message}`));
    port.on('close', () => {
      if (this.port !== port) return;
      this.port = null;
      this.handlers.log(`usb: ${path} closed`);
      this.retryLater();
    });
  }

  private onLine(line: string): void {
    const parsed = parseLine(line);
    if (!parsed) return;
    const time = this.now();
    if (parsed.kind === 'reading') {
      this.handlers.reading({ ...parsed.reading, source: 'serial', rssi: null, time });
    } else if (parsed.kind === 'info') {
      this.handlers.info(parsed.info);
    } else {
      this.handlers.fault({ ...parsed.fault, time });
    }
  }
}
