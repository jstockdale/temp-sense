// MLX90614 protocol arithmetic, with no Arduino dependencies so that it can be
// compiled and tested on a PC (see firmware/test/test_native.cpp).
//
// Section and table numbers refer to the Melexis MLX90614 datasheet,
// DOC#3901090614 rev 021.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace mlx90614 {

// SMBus commands (table 15): 000x xxxx reads RAM, 001x xxxx reads EEPROM.
const uint8_t RAM_AMBIENT = 0x06;        // Ta, linearised die temperature
const uint8_t RAM_OBJECT = 0x07;         // To1, object temperature
const uint8_t EEPROM_EMISSIVITY = 0x24;  // EEPROM address 0x04

// Packet error code: CRC-8, polynomial x^8 + x^2 + x + 1, initial value 0,
// most significant bit first (4.1.4.3.1).
inline uint8_t crc8(const uint8_t* data, size_t len) {
  uint8_t crc = 0;
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (int bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80) ? (uint8_t)((crc << 1) ^ 0x07) : (uint8_t)(crc << 1);
    }
  }
  return crc;
}

// The PEC of a read-word exchange covers every byte on the wire: the address
// with the write bit, the command, the address with the read bit, then the two
// data bytes (figure 6).
inline uint8_t read_word_pec(uint8_t address, uint8_t command, uint8_t lsb, uint8_t msb) {
  const uint8_t frame[5] = {
      (uint8_t)(address << 1), command, (uint8_t)((address << 1) | 1), lsb, msb};
  return crc8(frame, sizeof frame);
}

// For a temperature register the top bit is an error flag, not data (4.1.4.3.6, 4.1.8.2).
inline bool has_error_flag(uint16_t raw) { return (raw & 0x8000) != 0; }

// A temperature register counts in steps of 0.02 K. Returns hundredths of a
// degree Celsius: raw * 0.02 - 273.15, kept in integers.
inline int32_t raw_to_centi_celsius(uint16_t raw) { return (int32_t)raw * 2 - 27315; }

// Emissivity register: 65535 means 1.0 (4.1.3.3). Returns thousandths.
inline uint16_t emissivity_to_milli(uint16_t raw) {
  return (uint16_t)(((uint32_t)raw * 1000u + 32767u) / 65535u);
}

}  // namespace mlx90614
