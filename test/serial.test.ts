// Drives the hub's USB serial source through a pair of linked pseudo-terminals
// (made by socat), with the test playing the sensor on the far end.

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SerialPort } from 'serialport';
import { SerialSource } from '../hub/src/sources/serial.js';
import type { Reading, SensorInfo } from '../hub/src/types.js';

const SENSOR = 'DF:97:10:AE:5E:42';
const haveSocat = ['/usr/bin/socat', '/bin/socat', '/usr/local/bin/socat'].some((p) => fs.existsSync(p));

describe.skipIf(!haveSocat)('USB serial source over a simulated cable', () => {
  let dir: string;
  let socat: ChildProcess;
  let sensorEnd: SerialPort;
  let source: SerialSource;
  let readings: Reading[];
  let infos: SensorInfo[];
  let logs: string[];
  let received: string[];

  const until = async (test: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 4000;
    while (!test()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const say = (line: object): void => {
    sensorEnd.write(`${JSON.stringify(line)}\r\n`);
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'temp-sense-serial-'));
    const hubSide = path.join(dir, 'hub');
    const sensorSide = path.join(dir, 'sensor');
    socat = spawn('socat', [`pty,raw,echo=0,link=${hubSide}`, `pty,raw,echo=0,link=${sensorSide}`], { stdio: 'ignore' });
    await until(() => fs.existsSync(hubSide) && fs.existsSync(sensorSide), 'socat');

    received = [];
    sensorEnd = new SerialPort({ path: sensorSide, baudRate: 115200, lock: false });
    let partial = '';
    sensorEnd.on('data', (chunk: Buffer) => {
      partial += chunk.toString();
      const lines = partial.split('\n');
      partial = lines.pop()!;
      received.push(...lines);
    });
    await new Promise<void>((resolve, reject) => sensorEnd.once('open', resolve).once('error', reject));

    readings = [];
    infos = [];
    logs = [];
    source = new SerialSource(
      { reading: (r) => readings.push(r), info: (i) => infos.push(i), fault: () => {}, log: (m) => logs.push(m) },
      hubSide,
    );
    await source.start();
    await until(() => logs.some((m) => m.includes('reading from')), 'the hub to open the port');
  });

  afterEach(async () => {
    await source.stop();
    if (sensorEnd.isOpen) await new Promise<void>((resolve) => sensorEnd.close(() => resolve()));
    socat.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('takes readings and learns which sensor is on the cable', async () => {
    expect(source.link(SENSOR)).toBeNull(); // nothing has said who it is yet
    say({ type: 'reading', id: SENSOR, seq: 7, object_c: 24.5, ambient_c: 22.25 });
    await until(() => readings.length === 1, 'a reading');
    expect(readings[0]).toMatchObject({ sensorId: SENSOR, seq: 7, objectC: 24.5, source: 'serial', rssi: null });
    expect(source.link(SENSOR)).toBe('usb');
    expect(source.link('AA:BB:CC:DD:EE:FF')).toBeNull();
  });

  it('sends each setting as a command and waits for the sensor to answer it', async () => {
    say({ type: 'info', id: SENSOR, name: 'temp-sense', fw: '0.3.0', period_ms: 2000, power: 'normal' });
    await until(() => source.link(SENSOR) === 'usb', 'the sensor to identify itself');

    const done = source.apply(SENSOR, { periodMs: 5000, powerSave: true });
    await until(() => received.length === 1, 'the first command');
    expect(received[0]).toBe('set period_ms 5000');
    // The second command is not sent until the first has been answered.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(1);
    say({ type: 'settings', id: SENSOR, name: 'temp-sense', fw: '0.3.0', period_ms: 5000, power: 'normal', saved: true });
    await until(() => received.length === 2, 'the second command');
    expect(received[1]).toBe('set power save');
    say({ type: 'settings', id: SENSOR, name: 'temp-sense', fw: '0.3.0', period_ms: 5000, power: 'save', saved: true });
    await done;
    expect(infos[infos.length - 1]).toMatchObject({ periodMs: 5000, powerSave: true });
  });

  it('passes on the sensor\'s reason when it refuses', async () => {
    say({ type: 'info', id: SENSOR, name: 'temp-sense', fw: '0.3.0', period_ms: 2000, power: 'normal' });
    await until(() => source.link(SENSOR) === 'usb', 'the sensor to identify itself');
    const done = source.apply(SENSOR, { periodMs: 5000 });
    await until(() => received.length === 1, 'the command');
    say({ type: 'reply', id: SENSOR, ok: false, message: 'period_ms must be a whole number from 1000 to 300000' });
    await expect(done).rejects.toThrow('period_ms must be a whole number from 1000 to 300000');
  });

  it('gives up on a sensor that does not answer, and on one that is not on the cable', async () => {
    await expect(source.apply(SENSOR, { periodMs: 5000 })).rejects.toThrow(/not plugged/);
    say({ type: 'info', id: SENSOR, name: 'temp-sense', fw: '0.1.0', period_ms: 5000 });
    await until(() => source.link(SENSOR) === 'usb', 'the sensor to identify itself');
    await expect(source.apply(SENSOR, { periodMs: 5000 })).rejects.toThrow(/did not answer/);
  }, 8000);
});
