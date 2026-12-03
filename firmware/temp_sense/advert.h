// The 31 bytes of one Bluetooth broadcast. No Arduino dependencies; tested on
// a PC (firmware/test/test_native.cpp).
//
// Every broadcast starts the same way:
//
//   02 01 06                        flags: general discoverable, no classic Bluetooth
//   0C 16 D2 FC 40 00 ss 02 .. 02 ..   BTHome v2 service data (bthome.h): the reading
//
// The remaining 15 bytes hold one of two things:
//
//   0E FF FF FF ss pp pp aa aa bb bb cc cc dd dd
//       the four readings before this one (history.h). Seven readings in
//       eight go out like this.
//
//   nn 09 <name> 00 ..
//       the sensor's name, then zeros. Every eighth reading goes out like
//       this, starting with the first after power-on, so that Home Assistant
//       and phones can show a name. The Bluetooth specification lets
//       advertising data end in zeros (Core 5.4, Vol 3, Part C, 11: the
//       "non-significant part").
//
// Why not put the name in a scan response and keep the history in every
// broadcast: a sensor that answers scan requests has to listen after every
// packet, and may end a broadcast early once it has answered one (Core 5.4,
// Vol 6, Part B, 4.4.2.5). Sending only keeps its timing and its battery use
// independent of whatever is scanning nearby.
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "bthome.h"
#include "history.h"

namespace advert {

const size_t LEN = 31;
const size_t NAME_MAX = 13;
const uint32_t NAME_EVERY = 8;

// Whether reading number `sequence` (which starts at 1) carries the name.
inline bool carries_name(uint32_t sequence) { return sequence % NAME_EVERY == 1; }

// Fills all LEN bytes. `name` is used only when with_name is true and is cut
// at NAME_MAX characters.
inline void build(uint8_t out[LEN], bool with_name, uint8_t seq, int32_t object_centi_c, int32_t ambient_centi_c,
                  uint32_t period_ms, const history::Ring& ring, const char* name) {
  memset(out, 0, LEN);
  size_t n = 0;
  out[n++] = 0x02;
  out[n++] = 0x01;  // flags
  out[n++] = 0x06;
  out[n++] = (uint8_t)(1 + bthome::SERVICE_DATA_LEN);
  out[n++] = 0x16;  // service data, 16-bit UUID
  n += bthome::build_service_data(out + n, seq, object_centi_c, ambient_centi_c);
  if (with_name) {
    size_t len = strlen(name);
    if (len > NAME_MAX) len = NAME_MAX;
    out[n++] = (uint8_t)(1 + len);
    out[n++] = 0x09;  // complete local name
    memcpy(out + n, name, len);
  } else {
    out[n++] = (uint8_t)(1 + history::DATA_LEN);
    out[n++] = 0xFF;  // manufacturer specific data
    history::build(out + n, seq, period_ms, ring);
  }
}

}  // namespace advert
