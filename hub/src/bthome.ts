// Decoder for BTHome v2 service data (https://bthome.io/format/), as far as
// temp-sense needs it.

export interface BthomePayload {
  /** Goes up by one each time the sender has new data. */
  packetId: number | null;
  /** Every temperature in the payload, in degrees Celsius, in payload order. */
  temperatures: number[];
  /** Other measurements we can name, in payload order. */
  other: { object: string; value: number }[];
  /** False when decoding stopped early at an object this decoder does not know. */
  complete: boolean;
}

interface ObjectSpec {
  name: string;
  bytes: 1 | 2 | 3;
  signed: boolean;
  /** The value is the raw integer times this. */
  factor: number;
}

// Object ids from the format page. A receiver has to know the length of every
// object up to the ones it wants, because objects carry no length of their own.
const OBJECTS: ReadonlyMap<number, ObjectSpec> = new Map([
  [0x00, { name: 'packet_id', bytes: 1, signed: false, factor: 1 }],
  [0x01, { name: 'battery', bytes: 1, signed: false, factor: 1 }],
  [0x02, { name: 'temperature', bytes: 2, signed: true, factor: 0.01 }],
  [0x03, { name: 'humidity', bytes: 2, signed: false, factor: 0.01 }],
  [0x04, { name: 'pressure', bytes: 3, signed: false, factor: 0.01 }],
  [0x05, { name: 'illuminance', bytes: 3, signed: false, factor: 0.01 }],
  [0x08, { name: 'dewpoint', bytes: 2, signed: true, factor: 0.01 }],
  [0x0c, { name: 'voltage', bytes: 2, signed: false, factor: 0.001 }],
  [0x2e, { name: 'humidity', bytes: 1, signed: false, factor: 1 }],
  [0x45, { name: 'temperature', bytes: 2, signed: true, factor: 0.1 }],
  [0x4a, { name: 'voltage', bytes: 2, signed: false, factor: 0.1 }],
  [0x57, { name: 'temperature', bytes: 1, signed: true, factor: 1 }],
  [0x58, { name: 'temperature', bytes: 1, signed: true, factor: 0.35 }],
]);

/**
 * raw * factor, without the binary rounding error: 2500 * 0.01 is
 * 25.000000000000004, but 2500 / 100 is 25. Used when 1 / factor is a whole number.
 */
function scale(raw: number, factor: number): number {
  const divisor = Math.round(1 / factor);
  return Math.abs(divisor * factor - 1) < 1e-9 ? raw / divisor : raw * factor;
}

export const BTHOME_UUID16 = 0xfcd2;
export const BTHOME_UUID = '0000fcd2-0000-1000-8000-00805f9b34fb';

/**
 * Decodes the bytes that follow the 0xFCD2 service UUID.
 *
 * Returns null when the payload is not something we can read: empty, a
 * version other than 2, or encrypted.
 */
export function parseBthome(data: Uint8Array): BthomePayload | null {
  const info = data[0];
  if (info === undefined) return null;
  const encrypted = (info & 0x01) !== 0;
  const version = info >> 5;
  if (encrypted || version !== 2) return null;

  const payload: BthomePayload = { packetId: null, temperatures: [], other: [], complete: true };
  let at = 1;
  while (at < data.length) {
    const spec = OBJECTS.get(data[at]!);
    if (!spec || at + 1 + spec.bytes > data.length) {
      payload.complete = false;
      break;
    }
    let raw = 0;
    for (let i = spec.bytes - 1; i >= 0; i--) raw = raw * 256 + data[at + 1 + i]!;
    const bits = spec.bytes * 8;
    if (spec.signed && raw >= 2 ** (bits - 1)) raw -= 2 ** bits;
    if (spec.name === 'packet_id') payload.packetId = raw;
    else if (spec.name === 'temperature') payload.temperatures.push(scale(raw, spec.factor));
    else payload.other.push({ object: spec.name, value: scale(raw, spec.factor) });
    at += 1 + spec.bytes;
  }
  return payload;
}

export interface TempSenseAdvert {
  packetId: number;
  objectC: number;
  ambientC: number;
}

/**
 * Picks out a temp-sense reading: a packet id followed by exactly two
 * temperatures, object first, and nothing else. Other BTHome devices nearby
 * (thermometers, buttons, plugs) do not have that shape and return null.
 */
export function parseTempSenseAdvert(data: Uint8Array): TempSenseAdvert | null {
  const payload = parseBthome(data);
  if (!payload || !payload.complete) return null;
  if (payload.packetId === null || payload.temperatures.length !== 2 || payload.other.length !== 0) {
    return null;
  }
  const [objectC, ambientC] = payload.temperatures as [number, number];
  return { packetId: payload.packetId, objectC, ambientC };
}
