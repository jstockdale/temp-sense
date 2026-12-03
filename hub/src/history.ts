// The "recent readings" element a temp-sense sensor adds to each Bluetooth
// broadcast from firmware 0.4 (firmware/temp_sense/history.h has the layout
// and the reason for it). BlueZ hands it over as manufacturer data under
// company id 0xFFFF, with the two company bytes already removed.

export const HISTORY_COMPANY_ID = 0xffff;
const NONE = -0x8000;

export interface AdvertHistory {
  /** Low 8 bits of the newest reading's number: the BTHome packet id sent in the same broadcast. */
  seq: number;
  /** The sensor's reading interval. */
  periodMs: number;
  /** Object temperatures of the readings before the newest, nearest first; null where there was none. */
  previous: (number | null)[];
}

/** Decodes the bytes that follow the company id. Returns null for anything that is not this element. */
export function parseHistory(data: Uint8Array): AdvertHistory | null {
  if (data.length < 5 || (data.length - 3) % 2 !== 0) return null;
  const periodMs = (data[1]! | (data[2]! << 8)) * 10;
  if (periodMs === 0) return null;
  const previous: (number | null)[] = [];
  for (let at = 3; at + 1 < data.length; at += 2) {
    let raw = data[at]! | (data[at + 1]! << 8);
    if (raw >= 0x8000) raw -= 0x10000;
    previous.push(raw === NONE ? null : raw / 100);
  }
  return { seq: data[0]!, periodMs, previous };
}
