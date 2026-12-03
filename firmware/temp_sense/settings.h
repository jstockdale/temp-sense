// The sensor's changeable settings, the text commands that change them, and
// the text they are saved as. No Arduino dependencies, so all of it is
// compiled and tested on a PC (firmware/test/test_native.cpp).
//
// Commands arrive as lines of text (over USB serial; later over Bluetooth):
//
//   get                     report the settings
//   set period_ms 5000      how often the sensor is read, in milliseconds
//   set power save          sleep the infrared sensor between readings
//   set power normal
//   set name kettle         the name broadcast over Bluetooth (after a reboot)
//   reset                   back to the built-in defaults
//   reboot                  restart the board
//   probe                   measure the pull-up resistors on the I2C lines
//   sleeptest               check that the infrared sensor really sleeps and wakes
//   help
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

namespace settings {

// Limits. The lower bound on the period is what the MLX90614 needs between
// readings (datasheet 4.1.4.3.13, and 0.35 s to wake from sleep); the upper
// bound is arbitrary.
const uint32_t PERIOD_MIN_MS = 1000;
const uint32_t PERIOD_MAX_MS = 300000;
// The name has to fit in the 31-byte advertisement beside the readings.
const size_t NAME_MAX = 13;

struct Settings {
  uint32_t period_ms;
  bool power_save;
  char name[NAME_MAX + 1];
};

inline Settings defaults(uint32_t period_ms, const char* name) {
  Settings s;
  s.period_ms = period_ms;
  s.power_save = false;
  strncpy(s.name, name, NAME_MAX);
  s.name[NAME_MAX] = '\0';
  return s;
}

// A name goes into the advertisement and into JSON text unescaped, so only
// characters that are safe in both are allowed.
inline bool valid_name(const char* name) {
  const size_t len = strlen(name);
  if (len == 0 || len > NAME_MAX) return false;
  if (name[0] == ' ' || name[len - 1] == ' ') return false;
  for (size_t i = 0; i < len; i++) {
    const char c = name[i];
    const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
                    c == ' ' || c == '-' || c == '_' || c == '.';
    if (!ok) return false;
  }
  return true;
}

// Whole decimal number with nothing after it. Returns false for anything else.
inline bool parse_uint(const char* text, uint32_t* out) {
  if (*text == '\0') return false;
  uint64_t value = 0;
  for (const char* p = text; *p; p++) {
    if (*p < '0' || *p > '9') return false;
    value = value * 10 + (uint64_t)(*p - '0');
    if (value > 0xFFFFFFFFull) return false;
  }
  *out = (uint32_t)value;
  return true;
}

// Changes one setting. On failure returns false and points *error at a
// message a person can act on; the settings are left as they were.
inline bool set(Settings* s, const char* key, const char* value, const char** error) {
  if (strcmp(key, "period_ms") == 0) {
    uint32_t ms = 0;
    if (!parse_uint(value, &ms) || ms < PERIOD_MIN_MS || ms > PERIOD_MAX_MS) {
      *error = "period_ms must be a whole number from 1000 to 300000";
      return false;
    }
    s->period_ms = ms;
    return true;
  }
  if (strcmp(key, "power") == 0) {
    if (strcmp(value, "save") == 0) {
      s->power_save = true;
    } else if (strcmp(value, "normal") == 0) {
      s->power_save = false;
    } else {
      *error = "power must be normal or save";
      return false;
    }
    return true;
  }
  if (strcmp(key, "name") == 0) {
    if (!valid_name(value)) {
      *error = "name must be 1 to 13 letters, digits, spaces, or - _ .";
      return false;
    }
    strcpy(s->name, value);
    return true;
  }
  *error = "unknown setting; there are period_ms, power and name";
  return false;
}

// ----------------------------------------------------------------- commands

enum CommandKind {
  CMD_NONE, CMD_GET, CMD_SET, CMD_RESET, CMD_REBOOT, CMD_PROBE, CMD_SLEEPTEST, CMD_HELP, CMD_UNKNOWN
};

struct Command {
  CommandKind kind;
  char key[16];
  char value[24];
};

// Splits a line into a command. Leading and trailing blanks are ignored; for
// "set", everything after the key is the value, so a name may contain spaces.
inline Command parse_command(const char* line) {
  Command cmd;
  cmd.kind = CMD_NONE;
  cmd.key[0] = '\0';
  cmd.value[0] = '\0';

  char buffer[64];
  while (*line == ' ' || *line == '\t') line++;
  strncpy(buffer, line, sizeof buffer - 1);
  buffer[sizeof buffer - 1] = '\0';
  size_t len = strlen(buffer);
  while (len > 0 && (buffer[len - 1] == ' ' || buffer[len - 1] == '\t' || buffer[len - 1] == '\r' ||
                     buffer[len - 1] == '\n')) {
    buffer[--len] = '\0';
  }
  if (len == 0) return cmd;

  char* rest = strchr(buffer, ' ');
  if (rest) {
    *rest++ = '\0';
    while (*rest == ' ') rest++;
  }
  if (strcmp(buffer, "get") == 0 && !rest) {
    cmd.kind = CMD_GET;
  } else if (strcmp(buffer, "reset") == 0 && !rest) {
    cmd.kind = CMD_RESET;
  } else if (strcmp(buffer, "reboot") == 0 && !rest) {
    cmd.kind = CMD_REBOOT;
  } else if (strcmp(buffer, "probe") == 0 && !rest) {
    cmd.kind = CMD_PROBE;
  } else if (strcmp(buffer, "sleeptest") == 0 && !rest) {
    cmd.kind = CMD_SLEEPTEST;
  } else if (strcmp(buffer, "help") == 0 && !rest) {
    cmd.kind = CMD_HELP;
  } else if (strcmp(buffer, "set") == 0 && rest) {
    char* value = strchr(rest, ' ');
    if (!value) {
      cmd.kind = CMD_UNKNOWN;
      return cmd;
    }
    *value++ = '\0';
    while (*value == ' ') value++;
    if (strlen(rest) >= sizeof cmd.key || strlen(value) >= sizeof cmd.value || *value == '\0') {
      cmd.kind = CMD_UNKNOWN;
      return cmd;
    }
    strcpy(cmd.key, rest);
    strcpy(cmd.value, value);
    cmd.kind = CMD_SET;
  } else {
    cmd.kind = CMD_UNKNOWN;
  }
  return cmd;
}

// ------------------------------------------------------------------ storage

// Saved as "key=value" lines, so the file can be read by eye and a firmware
// that knows more settings can still read an older file.
const size_t FILE_MAX = 96;

inline size_t to_text(const Settings& s, char* out, size_t size) {
  const int n = snprintf(out, size, "period_ms=%lu\npower=%s\nname=%s\n", (unsigned long)s.period_ms,
                         s.power_save ? "save" : "normal", s.name);
  return n < 0 ? 0 : (size_t)n;
}

// Applies each valid line of a saved file on top of `s`. Lines that are
// unknown or out of range are skipped, so a damaged file costs one setting,
// not all of them.
inline void from_text(const char* text, Settings* s) {
  char line[64];
  while (*text) {
    size_t len = 0;
    while (text[len] && text[len] != '\n') len++;
    if (len < sizeof line) {
      memcpy(line, text, len);
      line[len] = '\0';
      if (len > 0 && line[len - 1] == '\r') line[len - 1] = '\0';
      char* equals = strchr(line, '=');
      if (equals) {
        *equals = '\0';
        const char* ignored = nullptr;
        set(s, line, equals + 1, &ignored);
      }
    }
    text += len;
    if (*text == '\n') text++;
  }
}

// -------------------------------------------------------------- derived

// How often to broadcast, so that each reading goes out several times: eight
// normally and five when saving power. Never faster than every 100 ms; never
// slower than 250 ms normally or 1 s when saving power.
inline uint32_t adv_interval_ms(const Settings& s) {
  const uint32_t repeats = s.power_save ? 5 : 8;
  const uint32_t fastest = 100;
  const uint32_t slowest = s.power_save ? 1000 : 250;
  uint32_t interval = s.period_ms / repeats;
  if (interval < fastest) interval = fastest;
  if (interval > slowest) interval = slowest;
  return interval;
}

}  // namespace settings
