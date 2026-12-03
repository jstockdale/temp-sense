// Recent readings, repeated in later broadcasts so that a listener which
// misses most broadcasts still gets every reading. No Arduino dependencies;
// tested on a PC (firmware/test/test_native.cpp).
//
// Why: no listener hears every broadcast. Measured in one home, a receiver
// doing nothing else heard 50 to 86% of them depending on the channel (other
// devices' traffic collides with ours), and a tablet whose one radio was also
// streaming music and sharing the band with Wi-Fi heard 10 to 30%. Sending
// each reading more often buys little against that; carrying the last four
// readings along costs no extra transmissions and means any one broadcast
// heard in ten seconds delivers them all. advert.h shows where this sits in
// the broadcast.
//
// It travels as a "manufacturer specific data" element (AD type 0xFF), which
// BTHome receivers such as Home Assistant ignore:
//
//   FF FF          company id 0xFFFF, the value reserved for private use
//   ss             low 8 bits of the newest reading's number: the same value
//                  as the BTHome packet id in the same broadcast, so a
//                  receiver can check the two belong together
//   pp pp          the reading interval, in units of 10 ms, low byte first
//   aa aa          object temperature of the reading before the newest,
//   bb bb          the one before that, and so on back: signed 16 bit,
//   cc cc          0.01 degC, low byte first. 0x8000 means "no reading"
//   dd dd          (not taken yet, or the read failed).
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace history {

const uint16_t COMPANY_ID = 0xFFFF;
const size_t DEPTH = 4;
const size_t DATA_LEN = 2 + 1 + 2 + 2 * DEPTH;  // 13 bytes after the AD type
const int16_t NONE = (int16_t)0x8000;

// The last DEPTH object temperatures, newest first.
struct Ring {
  int16_t values[DEPTH];
};

inline void clear(Ring* ring) {
  for (size_t i = 0; i < DEPTH; i++) ring->values[i] = NONE;
}

inline int16_t clamp(int32_t centi_c) {
  // -32768 is taken for "no reading", so the lowest value is one above it.
  if (centi_c > 32767) return 32767;
  if (centi_c < -32767) return -32767;
  return (int16_t)centi_c;
}

// Call once per reading, after the broadcast for it has been built: the
// reading that was the newest becomes the first entry of the history.
inline void push(Ring* ring, int16_t value) {
  for (size_t i = DEPTH - 1; i > 0; i--) ring->values[i] = ring->values[i - 1];
  ring->values[0] = value;
}

// Writes DATA_LEN bytes: the contents of the manufacturer data element.
inline size_t build(uint8_t out[DATA_LEN], uint8_t newest_seq, uint32_t period_ms, const Ring& ring) {
  uint32_t period = period_ms / 10;
  if (period > 0xFFFF) period = 0xFFFF;
  size_t n = 0;
  out[n++] = (uint8_t)(COMPANY_ID & 0xFF);
  out[n++] = (uint8_t)(COMPANY_ID >> 8);
  out[n++] = newest_seq;
  out[n++] = (uint8_t)(period & 0xFF);
  out[n++] = (uint8_t)(period >> 8);
  for (size_t i = 0; i < DEPTH; i++) {
    const uint16_t v = (uint16_t)ring.values[i];
    out[n++] = (uint8_t)(v & 0xFF);
    out[n++] = (uint8_t)(v >> 8);
  }
  return n;
}

}  // namespace history
