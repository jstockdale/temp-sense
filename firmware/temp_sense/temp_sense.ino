// temp-sense: Seeed XIAO nRF52840 + Waveshare Infrared Temperature Sensor
// (Melexis MLX90614).
//
// At a set interval the firmware reads the object and ambient temperatures
// and publishes them two ways:
//
//   Bluetooth  a BTHome v2 advertisement, which Home Assistant understands
//              natively and which the temp-sense hub also listens for. Most
//              also repeat the four readings before them (advert.h), so a
//              listener that misses most broadcasts still gets them all.
//   USB        one JSON object per line on the USB serial port, when a
//              program on the host has the port open: a "reading" or
//              "error" per sample, and an "info" line once a minute.
//
// The interval, a power-saving mode and the broadcast name can be changed
// without reflashing, by sending text commands on USB serial (settings.h lists
// them). They are saved in the board's internal flash.
//
// Wiring: sensor VCC -> 3V3, GND -> GND, SDA -> D4, SCL -> D5.
// Board package: "Seeed nRF52 Boards", board "Seeed XIAO nRF52840".

#include <Adafruit_LittleFS.h>
#include <Adafruit_TinyUSB.h>
#include <InternalFileSystem.h>
#include <Wire.h>
#include <bluefruit.h>

#include "advert.h"
#include "bthome.h"
#include "config.h"
#include "history.h"
#include "mlx90614.h"
#include "reset.h"
#include "settings.h"

using namespace Adafruit_LittleFS_Namespace;

enum ReadError : uint8_t {
  READ_OK = 0,
  READ_NO_ACK,       // nothing answered at the sensor's address
  READ_SHORT,        // the sensor answered but sent fewer than 3 bytes
  READ_BAD_CHECKSUM, // the packet error code did not match
  READ_SENSOR_FLAG,  // the sensor set the error flag in the value
  ADVERTISING_FAILED, // the reading was fine but the radio would not start broadcasting it
};

static const char* error_name(ReadError e) {
  switch (e) {
    case READ_OK: return "ok";
    case READ_NO_ACK: return "no_ack";
    case READ_SHORT: return "short_read";
    case READ_BAD_CHECKSUM: return "bad_checksum";
    case READ_SENSOR_FLAG: return "sensor_flag";
    case ADVERTISING_FAILED: return "advertising_failed";
  }
  return "unknown";
}

static settings::Settings current;
static bool storage_ok = false;   // the internal file system mounted
static bool settings_saved = false;  // the settings in use are the ones on flash

static char device_id[18];  // Bluetooth address as "AA:BB:CC:DD:EE:FF"
static uint32_t sequence = 0;
static uint8_t failed_reads = 0;
static bool sensor_asleep = false;

// ---------------------------------------------------------------- sensor

// SMBus "read word": command byte, repeated start, two data bytes and a packet
// error code. The datasheet requires the repeated start (4.1.4.3.2).
static ReadError read_word(uint8_t command, uint16_t* out) {
  Wire.beginTransmission(MLX90614_ADDRESS);
  Wire.write(command);
  if (Wire.endTransmission(false) != 0) {
    return READ_NO_ACK;
  }
  if (Wire.requestFrom((uint8_t)MLX90614_ADDRESS, (size_t)3, true) != 3) {
    return READ_SHORT;
  }
  const uint8_t lsb = Wire.read();
  const uint8_t msb = Wire.read();
  const uint8_t pec = Wire.read();
  if (mlx90614::read_word_pec(MLX90614_ADDRESS, command, lsb, msb) != pec) {
    return READ_BAD_CHECKSUM;
  }
  *out = (uint16_t)(lsb | (msb << 8));
  return READ_OK;
}

static ReadError read_temperature(uint8_t command, int32_t* centi_c) {
  uint16_t raw = 0;
  const ReadError err = read_word(command, &raw);
  if (err != READ_OK) return err;
  if (mlx90614::has_error_flag(raw)) return READ_SENSOR_FLAG;
  *centi_c = mlx90614::raw_to_centi_celsius(raw);
  return READ_OK;
}

// A few tries: a single corrupted exchange should not cost a whole sample,
// and a sensor just woken may need a moment longer than usual.
static ReadError read_both(int32_t* object_centi_c, int32_t* ambient_centi_c, int attempts, uint32_t gap_ms) {
  ReadError err = READ_OK;
  for (int attempt = 0; attempt < attempts; attempt++) {
    err = read_temperature(mlx90614::RAM_OBJECT, object_centi_c);
    if (err == READ_OK) err = read_temperature(mlx90614::RAM_AMBIENT, ambient_centi_c);
    if (err == READ_OK) break;
    delay(gap_ms);
  }
  return err;
}

// Puts the MLX90614 into its sleep mode (2 uA typical against 1.3 mA awake,
// datasheet table 7). Only the 3 V "B" variants have one. If the command is
// not acknowledged the sensor is left as it is.
static void sensor_sleep() {
  // "Enter sleep" is command 0xFF followed by its packet error code (figure 8).
  const uint8_t frame[2] = {(uint8_t)(MLX90614_ADDRESS << 1), 0xFF};
  Wire.beginTransmission(MLX90614_ADDRESS);
  Wire.write((uint8_t)0xFF);
  Wire.write(mlx90614::crc8(frame, sizeof frame));
  if (Wire.endTransmission(true) != 0) return;

  // The bus is switched off for the sleep and both lines rest high. The
  // datasheet (5.7) wants SCL held low with no pull-up on it during sleep,
  // because the sensor leaks a little through that pin when it is high. That
  // only helps on a board with no pull-up resistor: the Waveshare board has
  // about 3.3 kohm on each line (measured with "probe"), and holding SCL low
  // against that would draw 1 mA, most of what sleeping saves.
  Wire.end();
  pinMode(PIN_WIRE_SDA, INPUT_PULLUP);
#if SLEEP_HOLD_SCL_LOW
  digitalWrite(PIN_WIRE_SCL, LOW);
  pinMode(PIN_WIRE_SCL, OUTPUT);
#else
  pinMode(PIN_WIRE_SCL, INPUT_PULLUP);
#endif
  sensor_asleep = true;
}

// Wakes the MLX90614: SCL high, then SDA held low for more than 33 ms
// (figure 10). Valid data follows about 0.25 s later. Sent to a sensor that
// is already awake it does nothing: on the bus it is a start and a stop with
// nothing between them. So it is also sent once at boot, in case a restart
// found the sensor asleep.
static void sensor_wake() {
  Wire.end();
  pinMode(PIN_WIRE_SCL, INPUT_PULLUP);
  pinMode(PIN_WIRE_SDA, INPUT_PULLUP);
  delay(2);
  digitalWrite(PIN_WIRE_SDA, LOW);
  pinMode(PIN_WIRE_SDA, OUTPUT);
  delay(SLEEP_WAKE_LOW_MS);
  pinMode(PIN_WIRE_SDA, INPUT_PULLUP);
  delay(2);
  Wire.begin();  // 100 kHz, the most the MLX90614 allows; internal pull-ups on
  delay(SLEEP_SETTLE_MS);
  sensor_asleep = false;
}

// ------------------------------------------------------------- bluetooth

static history::Ring recent;  // the readings before the newest, for every broadcast to repeat

// Returns false if the radio refused to start, in which case nothing is on air.
static bool advertise(int32_t object_centi_c, int32_t ambient_centi_c) {
  uint8_t payload[advert::LEN];
  advert::build(payload, advert::carries_name(sequence), (uint8_t)sequence, object_centi_c, ambient_centi_c,
                current.period_ms, recent, current.name);

  // Always the full 31 bytes: Bluefruit (core 1.1.13, BLEAdvertising::_start)
  // records the length the first time advertising starts and reuses it.
  const uint32_t interval = settings::adv_interval_ms(current);
  Bluefruit.Advertising.stop();
  Bluefruit.Advertising.setData(payload, sizeof payload);
  Bluefruit.Advertising.setIntervalMS(interval, interval);
  return Bluefruit.Advertising.start(0);  // 0: keep going until stopped
}

static void setup_bluetooth() {
  Bluefruit.autoConnLed(false);
  Bluefruit.begin();  // this also mounts the internal file system
  Bluefruit.setTxPower(TX_POWER_DBM);

  uint8_t mac[6];
  Bluefruit.getAddr(mac);  // least significant byte first
  snprintf(device_id, sizeof device_id, "%02X:%02X:%02X:%02X:%02X:%02X",
           mac[5], mac[4], mac[3], mac[2], mac[1], mac[0]);

  // Broadcast only: nothing can connect to it or send it a scan request
  // (advert.h says why).
  Bluefruit.Advertising.setType(BLE_GAP_ADV_TYPE_NONCONNECTABLE_NONSCANNABLE_UNDIRECTED);
  Bluefruit.Advertising.restartOnDisconnect(false);
  Bluefruit.Advertising.setFastTimeout(0);
  history::clear(&recent);
}

// --------------------------------------------------------------- storage

static const char SETTINGS_FILE[] = "/settings.txt";
static const char SETTINGS_NEW[] = "/settings.new";

static void load_settings() {
  current = settings::defaults(SAMPLE_PERIOD_MS, DEVICE_NAME);
  settings_saved = false;
  storage_ok = InternalFS.begin();
  if (!storage_ok) return;
  File file(InternalFS);
  if (!file.open(SETTINGS_FILE, FILE_O_READ)) return;
  char text[settings::FILE_MAX + 1];
  const int n = file.read(text, settings::FILE_MAX);
  file.close();
  if (n <= 0) return;
  text[n] = '\0';
  settings::from_text(text, &current);
  settings_saved = true;
}

// Writes the new file beside the old one and then swaps them, so a power cut
// part-way leaves the old settings rather than none.
static bool save_settings() {
  settings_saved = false;
  if (!storage_ok) return false;
  char text[settings::FILE_MAX];
  const size_t n = settings::to_text(current, text, sizeof text);
  InternalFS.remove(SETTINGS_NEW);
  File file(InternalFS);
  if (!file.open(SETTINGS_NEW, FILE_O_WRITE)) return false;
  const bool written = file.write(text, n) == n;
  file.close();
  if (!written) return false;
  InternalFS.remove(SETTINGS_FILE);
  settings_saved = InternalFS.rename(SETTINGS_NEW, SETTINGS_FILE);
  return settings_saved;
}

// ------------------------------------------------------------------- usb

// Sends a line only if a host program has the port open and the whole line
// fits in the transmit buffer. Serial.write() waits for space, so without the
// second check a host that stops reading would stall the sensor.
static void send_line(const char* line) {
  const size_t len = strlen(line);
  if (!Serial) return;
  if ((size_t)Serial.availableForWrite() < len + 2) return;
  Serial.write((const uint8_t*)line, len);
  Serial.write((const uint8_t*)"\r\n", 2);
  Serial.flush();
}

// Formats hundredths as a decimal number, e.g. -705 -> "-7.05".
static void format_centi(char* out, size_t size, int32_t centi) {
  const char* sign = centi < 0 ? "-" : "";
  const int32_t magnitude = centi < 0 ? -centi : centi;
  snprintf(out, size, "%s%ld.%02ld", sign, (long)(magnitude / 100), (long)(magnitude % 100));
}

static ReadError boot_sensor_state = READ_OK;
static uint32_t boot_reset_reason = 0;      // why the board last restarted (reset.h)
static bool boot_reset_requested = false;   // ... and whether this firmware asked for it
static uint16_t boot_emissivity_milli = 0;

// What the sensor is and how it is set. `type` is "info" for the line sent
// when a host connects and once a minute, "settings" for the answer to a
// command.
static void send_description(const char* type) {
  char line[320];
  int n = snprintf(line, sizeof line,
                   "{\"type\":\"%s\",\"id\":\"%s\",\"name\":\"%s\",\"fw\":\"%s\","
                   "\"period_ms\":%lu,\"power\":\"%s\",\"adv_ms\":%lu,\"saved\":%s,\"sensor\":\"%s\","
                   "\"reset\":\"%s\",\"uptime_s\":%lu",
                   type, device_id, current.name, FIRMWARE_VERSION, (unsigned long)current.period_ms,
                   current.power_save ? "save" : "normal", (unsigned long)settings::adv_interval_ms(current),
                   settings_saved ? "true" : "false", error_name(boot_sensor_state),
                   reset::name(boot_reset_reason, boot_reset_requested), (unsigned long)(millis() / 1000));
  if (boot_sensor_state == READ_OK && n > 0 && (size_t)n < sizeof line) {
    n += snprintf(line + n, sizeof line - n, ",\"emissivity\":%u.%03u",
                  boot_emissivity_milli / 1000, boot_emissivity_milli % 1000);
  }
  if (n > 0 && (size_t)n < sizeof line - 1) {
    line[n] = '}';
    line[n + 1] = '\0';
  }
  send_line(line);
}

static void send_reply(bool ok, const char* message) {
  char line[200];
  snprintf(line, sizeof line, "{\"type\":\"reply\",\"id\":\"%s\",\"ok\":%s,\"message\":\"%s\"}",
           device_id, ok ? "true" : "false", message);
  send_line(line);
}

static void send_reading_line(int32_t object_centi_c, int32_t ambient_centi_c) {
  char object[16], ambient[16], line[160];
  format_centi(object, sizeof object, object_centi_c);
  format_centi(ambient, sizeof ambient, ambient_centi_c);
  snprintf(line, sizeof line,
           "{\"type\":\"reading\",\"id\":\"%s\",\"seq\":%lu,\"object_c\":%s,\"ambient_c\":%s}",
           device_id, (unsigned long)sequence, object, ambient);
  send_line(line);
}

static void send_error_line(ReadError err) {
  char line[128];
  snprintf(line, sizeof line, "{\"type\":\"error\",\"id\":\"%s\",\"seq\":%lu,\"error\":\"%s\"}",
           device_id, (unsigned long)sequence, error_name(err));
  send_line(line);
}

// ------------------------------------------------------------- utilities

// The XIAO's LEDs light when their pin is LOW (the core's initVariant() turns
// them off by writing HIGH). No flashes when saving power.
static void flash(uint8_t pin) {
#if STATUS_LED
  if (current.power_save) return;
  digitalWrite(pin, LOW);
  delay(3);
  digitalWrite(pin, HIGH);
#else
  (void)pin;
#endif
}

static void watchdog_start() {
#if WATCHDOG_SECONDS > 0
  NRF_WDT->CONFIG = (WDT_CONFIG_SLEEP_Run << WDT_CONFIG_SLEEP_Pos) |
                    (WDT_CONFIG_HALT_Pause << WDT_CONFIG_HALT_Pos);
  NRF_WDT->CRV = 32768UL * WATCHDOG_SECONDS - 1;
  NRF_WDT->RREN = WDT_RREN_RR0_Msk;
  NRF_WDT->TASKS_START = 1;
#endif
}

static void watchdog_feed() {
#if WATCHDOG_SECONDS > 0
  NRF_WDT->RR[0] = WDT_RR_RR_Reload;
#endif
}

static void restart() {
  delay(200);  // let the reply leave over USB
  // Leave a note for the next start-up that this restart was asked for.
  sd_power_gpregret_clr(1, 0xFF);
  sd_power_gpregret_set(1, reset::REQUESTED_MARK);
  NVIC_SystemReset();
}

// Measures what is pulling each I2C line up, to answer a question the board's
// documentation leaves open: does the sensor board carry its own pull-up
// resistors? With the bus switched off, each line is loaded with the nRF's
// internal pull-down (about 13 kohm, 11 to 16 by the chip's datasheet) and
// its voltage measured. Nothing pulling up reads near 0 mV; a resistor R to
// 3.3 V reads 3300 * 13 / (13 + R). It matters for power saving: holding SCL
// low during sleep draws 3.3 V / R through such a resistor (see
// SLEEP_HOLD_SCL_LOW in config.h).
static void probe_bus() {
  const bool was_asleep = sensor_asleep;
  Wire.end();
  analogReference(AR_INTERNAL);  // 0 to 3.6 V
  analogReadResolution(12);
  uint32_t mv[2];
  const uint8_t pins[2] = {PIN_WIRE_SDA, PIN_WIRE_SCL};
  for (int i = 0; i < 2; i++) {
    pinMode(pins[i], INPUT_PULLDOWN);
    delay(10);
    uint32_t sum = 0;
    for (int k = 0; k < 8; k++) sum += analogRead(pins[i]);
    mv[i] = (sum / 8) * 3600UL / 4095UL;
    pinMode(pins[i], INPUT_PULLUP);
  }
  analogReadResolution(10);
  // The core's analogRead() leaves the converter's input selection pointing
  // at the last pin it read. Left like that, the next I2C transfer never
  // started and the board sat there until the watchdog restarted it (seen
  // twice on the bench). Disconnect it.
  NRF_SAADC->CH[0].PSELP = SAADC_CH_PSELP_PSELP_NC;
  NRF_SAADC->CH[0].PSELN = SAADC_CH_PSELN_PSELN_NC;
  // The pulses on the lines may have woken a sleeping sensor or confused an
  // awake one's bus state; a wake sequence settles both.
  sensor_wake();
  if (was_asleep) sensor_sleep();

  char line[200];
  snprintf(line, sizeof line,
           "{\"type\":\"probe\",\"id\":\"%s\",\"sda_mv\":%lu,\"scl_mv\":%lu,\"pulldown_ohm\":13000,"
           "\"note\":\"near 0 mV means no pull-up resistor on the sensor board\"}",
           device_id, (unsigned long)mv[0], (unsigned long)mv[1]);
  send_line(line);
}

// Proves the sleep mode is real, which the readings alone cannot: a sensor
// that ignored the sleep command would go on answering exactly as before. So:
// send it to sleep, switch the bus back on without the wake pulse, and ask for
// a reading. A sleeping sensor does not answer its address. Then wake it and
// ask again.
static void sleep_test() {
  if (sensor_asleep) sensor_wake();
  uint16_t raw = 0;
  const ReadError before = read_word(mlx90614::RAM_AMBIENT, &raw);
  sensor_sleep();
  const bool accepted = sensor_asleep;  // false if the sleep command was not acknowledged
  ReadError asleep = READ_OK;
  if (accepted) {
    delay(50);
    pinMode(PIN_WIRE_SCL, INPUT_PULLUP);  // release the clock line, no wake pulse
    delay(2);
    Wire.begin();
    asleep = read_word(mlx90614::RAM_AMBIENT, &raw);
  }
  sensor_wake();
  const ReadError after = read_word(mlx90614::RAM_AMBIENT, &raw);
  if (current.power_save) sensor_sleep();

  const bool pass = before == READ_OK && accepted && asleep == READ_NO_ACK && after == READ_OK;
  char line[220];
  snprintf(line, sizeof line,
           "{\"type\":\"sleeptest\",\"id\":\"%s\",\"pass\":%s,\"before\":\"%s\",\"sleep_command\":\"%s\","
           "\"read_while_asleep\":\"%s\",\"read_after_wake\":\"%s\"}",
           device_id, pass ? "true" : "false", error_name(before), accepted ? "acknowledged" : "not_acknowledged",
           accepted ? error_name(asleep) : "not_tried", error_name(after));
  send_line(line);
}

// -------------------------------------------------------------- commands

static void handle_command(const char* text) {
  const settings::Command cmd = settings::parse_command(text);
  switch (cmd.kind) {
    case settings::CMD_NONE:
      return;
    case settings::CMD_GET:
      send_description("settings");
      return;
    case settings::CMD_HELP:
      send_reply(true, "get | set period_ms <1000-300000> | set power <normal|save> | set name <text> | reset | reboot | probe | sleeptest");
      return;
    case settings::CMD_PROBE:
      probe_bus();
      return;
    case settings::CMD_SLEEPTEST:
      sleep_test();
      return;
    case settings::CMD_REBOOT:
      send_reply(true, "restarting");
      restart();
      return;
    case settings::CMD_RESET: {
      const bool renamed = strcmp(current.name, DEVICE_NAME) != 0;
      current = settings::defaults(SAMPLE_PERIOD_MS, DEVICE_NAME);
      save_settings();
      if (sensor_asleep) sensor_wake();
      send_description("settings");
      if (renamed) restart();  // the broadcast name only changes at boot
      return;
    }
    case settings::CMD_SET: {
      settings::Settings next = current;
      const char* error = nullptr;
      if (!settings::set(&next, cmd.key, cmd.value, &error)) {
        send_reply(false, error);
        return;
      }
      const bool renamed = strcmp(next.name, current.name) != 0;
      current = next;
      if (!save_settings()) {
        send_reply(false, "applied, but could not be saved to flash; it will be lost at the next restart");
      }
      if (!current.power_save && sensor_asleep) sensor_wake();
      send_description("settings");
      if (renamed) restart();
      return;
    }
    case settings::CMD_UNKNOWN:
      send_reply(false, "unknown command; send help");
      return;
  }
}

// Collects characters from USB into lines and acts on each complete one.
static void poll_commands() {
  static char line[64];
  static size_t length = 0;
  static bool overflow = false;
  while (Serial.available() > 0) {
    const char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (overflow) {
        send_reply(false, "line too long");
      } else if (length > 0) {
        line[length] = '\0';
        handle_command(line);
      }
      length = 0;
      overflow = false;
    } else if (length < sizeof line - 1) {
      line[length++] = c;
    } else {
      overflow = true;
    }
  }
}

// ------------------------------------------------------------------ main

static uint32_t info_sent_at = 0;
static bool info_sent = false;

void setup() {
  // Before Bluetooth starts, while these registers can still be read directly.
  boot_reset_reason = readResetReason();
  boot_reset_requested = NRF_POWER->GPREGRET2 == reset::REQUESTED_MARK;
  NRF_POWER->GPREGRET2 = 0;

  Serial.begin(115200);
  setup_bluetooth();
  load_settings();
  Bluefruit.setName(current.name);

  // Results are valid 250 ms after power-on (table 7); the wake sequence
  // waits longer than that, and rouses a sensor that a restart found asleep.
  sensor_wake();

  uint16_t emissivity_raw = 0;
  boot_sensor_state = read_word(mlx90614::EEPROM_EMISSIVITY, &emissivity_raw);
  boot_emissivity_milli = mlx90614::emissivity_to_milli(emissivity_raw);

  watchdog_start();
}

void loop() {
  const uint32_t started = millis();
  watchdog_feed();

  // Say who we are when a host opens the port, and again every minute, so a
  // program that starts listening at any time learns it soon.
  if (!Serial) {
    info_sent = false;
  } else if (!info_sent || started - info_sent_at >= INFO_PERIOD_MS) {
    send_description("info");
    info_sent = true;
    info_sent_at = started;
  }

  if (sensor_asleep) sensor_wake();
  int32_t object_centi_c = 0, ambient_centi_c = 0;
  // A sensor just woken gets more tries, further apart.
  const ReadError err = current.power_save ? read_both(&object_centi_c, &ambient_centi_c, 4, 100)
                                           : read_both(&object_centi_c, &ambient_centi_c, 2, 20);
  if (current.power_save) sensor_sleep();
  sequence++;

  if (err == READ_OK) {
    failed_reads = 0;
    const bool on_air = advertise(object_centi_c, ambient_centi_c);
    history::push(&recent, history::clamp(object_centi_c));
    send_reading_line(object_centi_c, ambient_centi_c);
    // The reading is still good and still goes out over USB and in the next
    // broadcasts' history; say so if this one's broadcast did not start.
    if (!on_air) send_error_line(ADVERTISING_FAILED);
    flash(on_air ? LED_GREEN : LED_RED);
  } else {
    // A failed read still takes a place in the history, marked as missing,
    // so the readings around it keep their positions.
    history::push(&recent, history::NONE);
    if (failed_reads < 255) failed_reads++;
    if (failed_reads >= MAX_FAILED_READS) Bluefruit.Advertising.stop();
    send_error_line(err);
    flash(LED_RED);
  }

  // Wait for the next reading, in short steps so that commands are answered
  // promptly while a host is connected, and the watchdog is fed on long
  // intervals. Reading current.period_ms each time round lets a new interval
  // take effect at once.
  for (;;) {
    watchdog_feed();
    poll_commands();
    const uint32_t elapsed = millis() - started;
    if (elapsed >= current.period_ms) break;
    const uint32_t remaining = current.period_ms - elapsed;
    const uint32_t step = Serial ? 20 : 1000;
    delay(remaining < step ? remaining : step);
  }
}
