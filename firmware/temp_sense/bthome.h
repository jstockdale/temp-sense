// Builds the BTHome v2 service data for a temp-sense reading. No Arduino
// dependencies, so it can be compiled and tested on a PC.
//
// Format: https://bthome.io/format/
//
//   D2 FC          service UUID 0xFCD2, low byte first
//   40             device information: not encrypted, regular updates, version 2
//   00 pp          packet id, goes up by one with every new reading
//   02 ll hh       temperature, signed 16 bit, 0.01 degC: the object
//   02 ll hh       temperature, signed 16 bit, 0.01 degC: the sensor itself
//
// Objects must be in ascending id order. Two objects of one type are told
// apart by their position, so the order here must never change: receivers
// call them temperature 1 (object) and temperature 2 (ambient).
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace bthome {

const uint16_t SERVICE_UUID = 0xFCD2;
const uint8_t DEVICE_INFO_V2_UNENCRYPTED = 0x40;
const uint8_t OBJECT_PACKET_ID = 0x00;
const uint8_t OBJECT_TEMPERATURE_CENTI = 0x02;

const size_t SERVICE_DATA_LEN = 11;

inline int16_t clamp_int16(int32_t value) {
  if (value > 32767) return 32767;
  if (value < -32768) return -32768;
  return (int16_t)value;
}

// Writes SERVICE_DATA_LEN bytes: the contents of a "service data, 16-bit UUID"
// advertising element (type 0x16), starting with the UUID.
inline size_t build_service_data(uint8_t out[SERVICE_DATA_LEN], uint8_t packet_id,
                                 int32_t object_centi_c, int32_t ambient_centi_c) {
  const uint16_t object = (uint16_t)clamp_int16(object_centi_c);
  const uint16_t ambient = (uint16_t)clamp_int16(ambient_centi_c);
  size_t n = 0;
  out[n++] = (uint8_t)(SERVICE_UUID & 0xFF);
  out[n++] = (uint8_t)(SERVICE_UUID >> 8);
  out[n++] = DEVICE_INFO_V2_UNENCRYPTED;
  out[n++] = OBJECT_PACKET_ID;
  out[n++] = packet_id;
  out[n++] = OBJECT_TEMPERATURE_CENTI;
  out[n++] = (uint8_t)(object & 0xFF);
  out[n++] = (uint8_t)(object >> 8);
  out[n++] = OBJECT_TEMPERATURE_CENTI;
  out[n++] = (uint8_t)(ambient & 0xFF);
  out[n++] = (uint8_t)(ambient >> 8);
  return n;
}

}  // namespace bthome
