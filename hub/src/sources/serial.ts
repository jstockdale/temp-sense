// Reads temp-sense readings from a XIAO plugged in over USB. The firmware
// prints one JSON object per line; see parseLine for the three kinds.

import { ReadlineParser, SerialPort } from 'serialport';
import type {
  DeviceControl, DeviceLink, DeviceSettingsPatch, Reading, ReadingSource, SensorFault, SensorInfo, SourceHandlers,
} from '../types.js';

export type SerialLine =
  | { kind: 'reading'; reading: Omit<Reading, 'time' | 'source' | 'rssi'> }
  /** `answer` is true when the line is the sensor's answer to a command rather than its routine description. */
  | { kind: 'info'; info: SensorInfo; answer: boolean }
  | { kind: 'fault'; fault: Omit<SensorFault, 'time'> }
  /** The sensor's verdict on a command it could not carry out, or a plain acknowledgement. */
  | { kind: 'reply'; sensorId: string; ok: boolean; message: string }
  /** The answer to a diagnostic command (probe, sleeptest): for a person to read, so kept as text. */
  | { kind: 'diagnostic'; sensorId: string; name: string; text: string };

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
  if (v.type === 'info' || v.type === 'settings') {
    const info: SensorInfo = { sensorId };
    if (typeof v.name === 'string') info.name = v.name;
    if (typeof v.fw === 'string') info.firmware = v.fw;
    if (typeof v.period_ms === 'number' && v.period_ms > 0) info.periodMs = v.period_ms;
    if (typeof v.emissivity === 'number' && v.emissivity > 0) info.emissivity = v.emissivity;
    if (v.power === 'save' || v.power === 'normal') info.powerSave = v.power === 'save';
    if (typeof v.reset === 'string' && /^[a-z_]{1,24}$/.test(v.reset)) info.resetReason = v.reset;
    if (typeof v.uptime_s === 'number' && v.uptime_s >= 0) info.uptimeS = v.uptime_s;
    return { kind: 'info', info, answer: v.type === 'settings' };
  }
  if (v.type === 'reply') {
    if (typeof v.ok !== 'boolean' || typeof v.message !== 'string') return null;
    return { kind: 'reply', sensorId, ok: v.ok, message: v.message };
  }
  if (v.type === 'probe' || v.type === 'sleeptest') {
    const { type: name, id: _id, ...rest } = v;
    return { kind: 'diagnostic', sensorId, name: name as string, text: JSON.stringify(rest) };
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

/** The commands that make a sensor match a patch, in the order to send them. */
export function commandsFor(patch: DeviceSettingsPatch): string[] {
  const commands: string[] = [];
  if (patch.periodMs !== undefined) commands.push(`set period_ms ${Math.round(patch.periodMs)}`);
  if (patch.powerSave !== undefined) commands.push(`set power ${patch.powerSave ? 'save' : 'normal'}`);
  // Last, because the sensor restarts after a change of name.
  if (patch.name !== undefined) commands.push(`set name ${patch.name}`);
  return commands;
}

const ANSWER_MS = 3_000;

export class SerialSource implements ReadingSource, DeviceControl {
  private port: SerialPort | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private waitingLogged = false;
  /** The sensor on the other end of the cable, once it has said who it is. */
  private sensorId: string | null = null;
  /** The command the sensor has yet to answer. One at a time. */
  private awaiting: { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null = null;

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
      this.sensorId = null;
      this.settle(new Error('the sensor was unplugged before it answered'));
      this.handlers.log(`usb: ${path} closed`);
      this.retryLater();
    });
  }

  private onLine(line: string): void {
    const parsed = parseLine(line);
    if (!parsed) return;
    const time = this.now();
    switch (parsed.kind) {
      case 'reading':
        this.sensorId = parsed.reading.sensorId;
        this.handlers.reading({ ...parsed.reading, source: 'serial', rssi: null, time });
        break;
      case 'info':
        this.sensorId = parsed.info.sensorId;
        this.handlers.info(parsed.info);
        if (parsed.answer) this.settle(null);
        break;
      case 'fault':
        this.sensorId = parsed.fault.sensorId;
        this.handlers.fault({ ...parsed.fault, time });
        break;
      case 'reply':
        if (!parsed.ok) this.settle(new Error(parsed.message));
        break;
      case 'diagnostic':
        this.handlers.log(`usb: ${parsed.name} on ${parsed.sensorId}: ${parsed.text}`);
        break;
    }
  }

  // ------------------------------------------------------- device settings

  link(sensorId: string): DeviceLink | null {
    return this.port?.isOpen && this.sensorId === sensorId ? 'usb' : null;
  }

  async apply(sensorId: string, patch: DeviceSettingsPatch): Promise<void> {
    for (const command of commandsFor(patch)) {
      if (this.link(sensorId) !== 'usb') throw new Error('the sensor is not plugged into the hub by USB');
      await this.send(command);
    }
  }

  /** Sends one command and waits for the sensor to answer it. */
  private send(command: string): Promise<void> {
    const port = this.port;
    if (!port?.isOpen) return Promise.reject(new Error('the sensor is not plugged into the hub by USB'));
    if (this.awaiting) return Promise.reject(new Error('the sensor is still answering the previous command'));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => this.settle(new Error('the sensor did not answer (its firmware may be too old for settings)')),
        ANSWER_MS,
      );
      this.awaiting = { resolve, reject, timer };
      port.write(`${command}\n`, (error) => {
        if (error) this.settle(new Error(`could not write to the sensor: ${error.message}`));
      });
    });
  }

  private settle(error: Error | null): void {
    const awaiting = this.awaiting;
    if (!awaiting) return;
    this.awaiting = null;
    clearTimeout(awaiting.timer);
    if (error) awaiting.reject(error);
    else awaiting.resolve();
  }
}
