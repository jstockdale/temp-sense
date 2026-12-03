// Tests the firmware's protocol arithmetic on a PC, against the worked
// examples in the MLX90614 datasheet and the BTHome v2 format page.
//
//   firmware/test/run.sh
#include <cstdio>
#include <cstring>

#include "../temp_sense/advert.h"
#include "../temp_sense/bthome.h"
#include "../temp_sense/history.h"
#include "../temp_sense/mlx90614.h"
#include "../temp_sense/reset.h"
#include "../temp_sense/settings.h"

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

  // ---- settings and commands
  {
    using namespace settings;
    Settings s = defaults(2000, "temp-sense");
    const char* error = nullptr;
    check(s.period_ms == 2000 && !s.power_save && std::strcmp(s.name, "temp-sense") == 0, "defaults");

    check(set(&s, "period_ms", "5000", &error) && s.period_ms == 5000, "set period_ms 5000");
    check(!set(&s, "period_ms", "999", &error) && s.period_ms == 5000, "period under 1000 ms refused, value kept");
    check(!set(&s, "period_ms", "300001", &error), "period over 300000 ms refused");
    check(!set(&s, "period_ms", "5e3", &error) && !set(&s, "period_ms", "", &error) &&
              !set(&s, "period_ms", "-5000", &error) && !set(&s, "period_ms", "99999999999", &error),
          "period that is not a plain whole number refused");
    check(set(&s, "power", "save", &error) && s.power_save, "set power save");
    check(set(&s, "power", "normal", &error) && !s.power_save, "set power normal");
    check(!set(&s, "power", "off", &error), "unknown power value refused");
    check(set(&s, "name", "kettle 2", &error) && std::strcmp(s.name, "kettle 2") == 0, "set name with a space");
    check(!set(&s, "name", "fourteen chars", &error), "name over 13 characters refused");
    check(!set(&s, "name", "bad\"name", &error) && !set(&s, "name", "", &error) && !set(&s, "name", " x", &error),
          "name with a quote, empty, or with a leading space refused");
    check(!set(&s, "colour", "red", &error) && error != nullptr, "unknown setting refused with a message");

    Command c = parse_command("get");
    check(c.kind == CMD_GET, "command: get");
    c = parse_command("  set period_ms 5000\r\n");
    check(c.kind == CMD_SET && std::strcmp(c.key, "period_ms") == 0 && std::strcmp(c.value, "5000") == 0,
          "command: set with surrounding blanks and line ending");
    c = parse_command("set name kettle 2");
    check(c.kind == CMD_SET && std::strcmp(c.value, "kettle 2") == 0, "command: set name keeps the space");
    check(parse_command("reset").kind == CMD_RESET && parse_command("reboot").kind == CMD_REBOOT &&
              parse_command("probe").kind == CMD_PROBE && parse_command("help").kind == CMD_HELP &&
              parse_command("sleeptest").kind == CMD_SLEEPTEST,
          "commands: reset, reboot, probe, sleeptest, help");
    check(parse_command("").kind == CMD_NONE && parse_command("   ").kind == CMD_NONE, "blank line is nothing");
    check(parse_command("set").kind == CMD_UNKNOWN && parse_command("set period_ms").kind == CMD_UNKNOWN &&
              parse_command("get now").kind == CMD_UNKNOWN && parse_command("explode").kind == CMD_UNKNOWN,
          "malformed commands are unknown");
    check(parse_command("set name aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").kind ==
              CMD_UNKNOWN,
          "over-long value does not overflow");

    // Saved text round trip, and tolerance of a damaged or newer file.
    Settings a = defaults(2000, "temp-sense");
    set(&a, "period_ms", "7000", &error);
    set(&a, "power", "save", &error);
    set(&a, "name", "stove", &error);
    char file[FILE_MAX];
    const size_t written = to_text(a, file, sizeof file);
    check(written > 0 && written < FILE_MAX && std::strcmp(file, "period_ms=7000\npower=save\nname=stove\n") == 0,
          "settings saved as key=value lines");
    Settings b = defaults(2000, "temp-sense");
    from_text(file, &b);
    check(b.period_ms == 7000 && b.power_save && std::strcmp(b.name, "stove") == 0, "saved settings read back");
    Settings d = defaults(2000, "temp-sense");
    from_text("period_ms=banana\nfuture_setting=1\npower=save\r\nname=", &d);
    check(d.period_ms == 2000 && d.power_save && std::strcmp(d.name, "temp-sense") == 0,
          "bad and unknown lines skipped, good ones kept");
    // The longest possible file fits the buffer.
    Settings longest = defaults(300000, "thirteen char");
    set(&longest, "power", "normal", &error);
    check(to_text(longest, file, sizeof file) < FILE_MAX, "longest settings file fits");

    // Broadcast interval: 8 repeats normally, 5 when saving, within limits.
    Settings v = defaults(2000, "x");
    check(adv_interval_ms(v) == 250, "2 s interval: broadcast every 250 ms");
    v.period_ms = 1000;
    check(adv_interval_ms(v) == 125, "1 s interval: every 125 ms");
    v.period_ms = 5000;
    check(adv_interval_ms(v) == 250, "5 s interval: no slower than 250 ms");
    v.period_ms = 60000;
    check(adv_interval_ms(v) == 250, "long interval, normal power: capped at 250 ms");
    v.power_save = true;
    check(adv_interval_ms(v) == 1000, "long interval, saving power: capped at 1 s");
    v.period_ms = 2000;
    check(adv_interval_ms(v) == 400, "2 s interval, saving power: 5 repeats");
    v.period_ms = 1000;
    check(adv_interval_ms(v) == 200, "1 s interval, saving power: 200 ms");
  }

  // ---- history carried in each broadcast
  {
    history::Ring ring;
    history::clear(&ring);
    uint8_t out[history::DATA_LEN];
    char text2[2 * history::DATA_LEN + 1];
    size_t len = history::build(out, 7, 2000, ring);
    hex(out, len, text2);
    // company FFFF, newest reading 7, interval 200 x 10 ms = C8 00, four empty slots.
    check(len == 13 && std::strcmp(text2, "FFFF07C8000080008000800080") == 0, "history: nothing before the first reading");

    history::push(&ring, history::clamp(2500));   // reading 7 was 25.00
    history::push(&ring, history::clamp(-705));   // reading 8 was -7.05
    history::push(&ring, history::NONE);          // reading 9 failed
    len = history::build(out, 10, 2000, ring);
    hex(out, len, text2);
    // Before reading 10: reading 9 missing, 8 = -7.05 (FD3F), 7 = 25.00 (09C4), then nothing.
    check(std::strcmp(text2, "FFFF0AC80000803FFDC4090080") == 0, "history: newest first, a failed read keeps its place");

    for (int i = 0; i < 6; i++) history::push(&ring, history::clamp(100 * i));
    len = history::build(out, 16, 300000, ring);
    hex(out, len, text2);
    // Only the last four are kept: 5.00, 4.00, 3.00, 2.00. 300 s = 30000 x 10 ms = 7530.
    check(std::strcmp(text2, "FFFF103075F4019001" "2C01C800") == 0, "history: only the last four are kept");

    check(history::clamp(40000) == 32767 && history::clamp(-40000) == -32767 && history::clamp(-32768) == -32767,
          "history: values clamp, and never collide with the missing marker");
    len = history::build(out, 0, 700000, ring);
    check(out[3] == 0xFF && out[4] == 0xFF, "history: an interval too long for the field saturates");
  }

  // ---- the whole 31-byte broadcast
  {
    history::Ring ring;
    history::clear(&ring);
    history::push(&ring, history::clamp(2450));  // the reading before: 24.50
    uint8_t out[advert::LEN];
    char text3[2 * advert::LEN + 1];
    std::memset(out, 0xAA, sizeof out);
    advert::build(out, false, 9, 2500, 2234, 2000, ring, "temp-sense");
    hex(out, sizeof out, text3);
    // flags, BTHome service data (as tested above), then the history as manufacturer data.
    check(std::strcmp(text3, "020106" "0C16D2FC40000902C40902BA08" "0EFFFFFF09C8009209008000800080") == 0,
          "broadcast with history fills the 31 bytes exactly");

    std::memset(out, 0xAA, sizeof out);
    advert::build(out, true, 9, 2500, 2234, 2000, ring, "temp-sense");
    hex(out, sizeof out, text3);
    check(std::strcmp(text3, "020106" "0C16D2FC40000902C40902BA08" "0B0974656D702D73656E7365" "000000") == 0,
          "broadcast with the name ends in zeros");

    advert::build(out, true, 9, 2500, 2234, 2000, ring, "thirteen char");
    check(out[16] == 14 && out[17] == 0x09 && out[30] == 'r', "a 13-character name fills the broadcast");
    advert::build(out, true, 9, 2500, 2234, 2000, ring, "a name that is far too long");
    check(out[16] == 14 && out[30] == 'i', "a longer name is cut at 13 characters, never overrun");

    int named = 0;
    for (uint32_t seq = 1; seq <= 800; seq++) named += advert::carries_name(seq) ? 1 : 0;
    check(advert::carries_name(1) && !advert::carries_name(2) && !advert::carries_name(8) && advert::carries_name(9) && named == 100,
          "the name goes out with the first reading and every eighth after it");
  }

  // ---- why the board restarted
  check(std::strcmp(reset::name(0, false), "power_on") == 0 && std::strcmp(reset::name(reset::PIN, false), "reset_pin") == 0,
        "reset reason: power applied, reset pin");
  check(std::strcmp(reset::name(reset::SOFT, true), "requested") == 0 && std::strcmp(reset::name(reset::SOFT, false), "soft") == 0,
        "reset reason: a restart this firmware asked for is told from any other soft reset");
  check(std::strcmp(reset::name(reset::WATCHDOG | reset::SOFT, true), "watchdog") == 0 &&
            std::strcmp(reset::name(reset::LOCKUP, false), "lockup") == 0 && std::strcmp(reset::name(1u << 16, false), "other") == 0,
        "reset reason: watchdog wins, lockup, anything else");

  std::printf("%s\n", failures == 0 ? "all passed" : "FAILED");
  return failures == 0 ? 0 : 1;
}
