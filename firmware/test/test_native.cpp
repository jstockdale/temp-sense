// Tests the firmware's protocol arithmetic on a PC, against the worked
// examples in the MLX90614 datasheet and the BTHome v2 format page.
//
//   firmware/test/run.sh
#include <cstdio>
#include <cstring>

#include "../temp_sense/bthome.h"
#include "../temp_sense/mlx90614.h"

static int failures = 0;

static void check(bool ok, const char* what) {
  std::printf("%s  %s\n", ok ? "ok  " : "FAIL", what);
  if (!ok) failures++;
}

static void hex(const uint8_t* data, size_t len, char* out) {
  for (size_t i = 0; i < len; i++) std::sprintf(out + 2 * i, "%02X", data[i]);
}

int main() {
  // Datasheet figure 6: read RAM 0x07 from address 0x5A gives 0x3AD2, PEC 0x30.
  check(mlx90614::read_word_pec(0x5A, 0x07, 0xD2, 0x3A) == 0x30,
        "PEC of the datasheet's read-word example is 0x30");

  // Datasheet figure 8: sleep command B4 FF has PEC 0xE8.
  const uint8_t sleep_frame[2] = {0xB4, 0xFF};
  check(mlx90614::crc8(sleep_frame, 2) == 0xE8, "PEC of the sleep command is 0xE8");

  // Datasheet figure 7: write EEPROM 0x02 with 0xC807 has PEC 0x48.
  const uint8_t write_frame[4] = {0xB4, 0x22, 0x07, 0xC8};
  check(mlx90614::crc8(write_frame, 4) == 0x48, "PEC of the write-word example is 0x48");

  // Datasheet 4.1.8.2 examples.
  check(mlx90614::raw_to_centi_celsius(0x3AF7) == 2875, "0x3AF7 is 28.75 degC");
  check(mlx90614::raw_to_centi_celsius(0x3AF8) == 2877, "0x3AF8 is 28.77 degC");
  check(mlx90614::raw_to_centi_celsius(0x7FFF) == 38219, "0x7FFF is 382.19 degC");
  // Datasheet 4.1.8.1: Ta register 0x2DE4 is -38.2 degC, 0x4DC4 is +125 degC.
  check(mlx90614::raw_to_centi_celsius(0x2DE4) == -3819, "0x2DE4 is -38.19 degC");
  check(mlx90614::raw_to_centi_celsius(0x4DC4) == 12501, "0x4DC4 is 125.01 degC");

  check(!mlx90614::has_error_flag(0x7FFF), "0x7FFF carries no error flag");
  check(mlx90614::has_error_flag(0x8000), "0x8000 carries the error flag");

  check(mlx90614::emissivity_to_milli(0xFFFF) == 1000, "emissivity 0xFFFF is 1.000");
  check(mlx90614::emissivity_to_milli(62258) == 950, "emissivity 62258 is 0.950");

  // BTHome: packet id 9, object 25.00 degC, ambient 22.34 degC.
  // 2500 = 0x09C4 and 2234 = 0x08BA, both low byte first. "02C409" is the
  // format page's own encoding of 25.00 degC.
  uint8_t data[bthome::SERVICE_DATA_LEN];
  char text[2 * bthome::SERVICE_DATA_LEN + 1];
  size_t n = bthome::build_service_data(data, 9, 2500, 2234);
  hex(data, n, text);
  check(n == 11 && std::strcmp(text, "D2FC40000902C40902BA08") == 0,
        "service data for 25.00 / 22.34 degC");

  // Negative values are two's complement: -7.05 degC = -705 = 0xFD3F.
  n = bthome::build_service_data(data, 255, -705, -1);
  hex(data, n, text);
  check(std::strcmp(text, "D2FC4000FF023FFD02FFFF") == 0, "service data for negative values");

  // The sensor can report up to 382.19 degC but the field stops at 327.67.
  n = bthome::build_service_data(data, 0, 38219, -30000);
  hex(data, n, text);
  check(std::strcmp(text, "D2FC40000002FF7F02D08A") == 0, "values beyond the field are clamped");

  std::printf("%s\n", failures == 0 ? "all passed" : "FAILED");
  return failures == 0 ? 0 : 1;
}
