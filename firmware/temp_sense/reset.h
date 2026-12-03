// Why the board last restarted, as a word for the "info" line. No Arduino
// dependencies; tested on a PC (firmware/test/test_native.cpp).
//
// `reason` is the nRF52840's RESETREAS register as it stood at start-up
// (product specification, POWER, RESETREAS). `requested` is true when this
// firmware asked for the restart itself (the reboot command, or a new name).
#pragma once

#include <stdint.h>

namespace reset {

const uint32_t PIN = 1u << 0;       // the reset button or pin
const uint32_t WATCHDOG = 1u << 1;  // the firmware stopped for WATCHDOG_SECONDS
const uint32_t SOFT = 1u << 2;      // a reset asked for by software
const uint32_t LOCKUP = 1u << 3;    // the processor locked up

// The marker restart() leaves in a register that survives a soft reset.
const uint8_t REQUESTED_MARK = 0xA5;

inline const char* name(uint32_t reason, bool requested) {
  if (reason & WATCHDOG) return "watchdog";
  if (reason & LOCKUP) return "lockup";
  if (reason & SOFT) {
    // Without the marker it was not ours: the bootloader after an upload, or a fault handler.
    return requested ? "requested" : "soft";
  }
  if (reason & PIN) return "reset_pin";
  if (reason == 0) return "power_on";  // power applied, or a brown-out
  return "other";
}

}  // namespace reset
