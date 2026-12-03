// temp-sense: Seeed XIAO nRF52840 + Waveshare Infrared Temperature Sensor
// (Melexis MLX90614).
//
// Every SAMPLE_PERIOD_MS the firmware reads the object and ambient
// temperatures and publishes them two ways:
//
//   Bluetooth  a BTHome v2 advertisement, which Home Assistant understands
//              natively and which the temp-sense hub also listens for.
//   USB        one JSON object per line on the USB serial port, when a
//              program on the host has the port open: a "reading" or
//              "error" per sample, and an "info" line once a minute.
//
// Wiring: sensor VCC -> 3V3, GND -> GND, SDA -> D4, SCL -> D5.
// Board package: "Seeed nRF52 Boards", board "Seeed XIAO nRF52840".

#include <Adafruit_TinyUSB.h>
#include <Wire.h>
#include <bluefruit.h>

#include "bthome.h"
#include "config.h"
#include "mlx90614.h"

enum ReadError : uint8_t {
  READ_OK = 0,
  READ_NO_ACK,       // nothing answered at the sensor's address
  READ_SHORT,        // the sensor answered but sent fewer than 3 bytes
  READ_BAD_CHECKSUM, // the packet error code did not match
  READ_SENSOR_FLAG,  // the sensor set the error flag in the value
};

static const char* error_name(ReadError e) {
  switch (e) {
    case READ_OK: return "ok";
    case READ_NO_ACK: return "no_ack";
    case READ_SHORT: return "short_read";
    case READ_BAD_CHECKSUM: return "bad_checksum";
    case READ_SENSOR_FLAG: return "sensor_flag";
  }
  return "unknown";
}

static char device_id[18];  // Bluetooth address as "AA:BB:CC:DD:EE:FF"
static uint32_t sequence = 0;
static uint8_t failed_reads = 0;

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

// One retry: a single corrupted exchange should not cost a whole sample.
static ReadError read_both(int32_t* object_centi_c, int32_t* ambient_centi_c) {
  ReadError err = READ_OK;
  for (int attempt = 0; attempt < 2; attempt++) {
    err = read_temperature(mlx90614::RAM_OBJECT, object_centi_c);
    if (err == READ_OK) err = read_temperature(mlx90614::RAM_AMBIENT, ambient_centi_c);
    if (err == READ_OK) break;
    delay(20);
  }
  return err;
}

// ------------------------------------------------------------- bluetooth

static void advertise(int32_t object_centi_c, int32_t ambient_centi_c) {
  uint8_t service_data[bthome::SERVICE_DATA_LEN];
  bthome::build_service_data(service_data, (uint8_t)sequence, object_centi_c, ambient_centi_c);

  // The advertisement must come out the same length every time. Bluefruit
  // (core 1.1.13, BLEAdvertising::_start) records the length the first time
  // advertising starts and reuses it, so a longer or shorter payload later
  // would be sent truncated or padded. The three elements below are fixed
  // size: 3 + 13 + (2 + strlen(DEVICE_NAME)) bytes.
  Bluefruit.Advertising.stop();
  Bluefruit.Advertising.clearData();
  Bluefruit.Advertising.addFlags(BLE_GAP_ADV_FLAGS_LE_ONLY_GENERAL_DISC_MODE);
  Bluefruit.Advertising.addData(BLE_GAP_AD_TYPE_SERVICE_DATA, service_data, sizeof service_data);
  Bluefruit.Advertising.addName();
  Bluefruit.Advertising.start(0);  // 0: keep going until stopped
}

static void setup_bluetooth() {
  Bluefruit.autoConnLed(false);
  Bluefruit.begin();
  Bluefruit.setTxPower(TX_POWER_DBM);
  Bluefruit.setName(DEVICE_NAME);

  uint8_t mac[6];
  Bluefruit.getAddr(mac);  // least significant byte first
  snprintf(device_id, sizeof device_id, "%02X:%02X:%02X:%02X:%02X:%02X",
           mac[5], mac[4], mac[3], mac[2], mac[1], mac[0]);

  // Broadcast only: nothing can connect to it or send it a scan request.
  Bluefruit.Advertising.setType(BLE_GAP_ADV_TYPE_NONCONNECTABLE_NONSCANNABLE_UNDIRECTED);
  Bluefruit.Advertising.restartOnDisconnect(false);
  Bluefruit.Advertising.setIntervalMS(ADV_INTERVAL_MS, ADV_INTERVAL_MS);
  Bluefruit.Advertising.setFastTimeout(0);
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

static void send_info_line(ReadError sensor, uint16_t emissivity_milli) {
  char line[224];
  int n = snprintf(line, sizeof line,
                   "{\"type\":\"info\",\"id\":\"%s\",\"name\":\"%s\",\"fw\":\"%s\","
                   "\"period_ms\":%lu,\"sensor\":\"%s\"",
                   device_id, DEVICE_NAME, FIRMWARE_VERSION, (unsigned long)SAMPLE_PERIOD_MS,
                   error_name(sensor));
  if (sensor == READ_OK && n > 0 && (size_t)n < sizeof line) {
    n += snprintf(line + n, sizeof line - n, ",\"emissivity\":%u.%03u",
                  emissivity_milli / 1000, emissivity_milli % 1000);
  }
  if (n > 0 && (size_t)n < sizeof line - 1) {
    line[n] = '}';
    line[n + 1] = '\0';
  }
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
// them off by writing HIGH).
static void flash(uint8_t pin) {
#if STATUS_LED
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

// ------------------------------------------------------------------ main

static ReadError boot_sensor_state = READ_OK;
static uint16_t boot_emissivity_milli = 0;
static uint32_t info_sent_at = 0;
static bool info_sent = false;

void setup() {
  Serial.begin(115200);
  setup_bluetooth();

  Wire.begin();  // 100 kHz, the most the MLX90614 allows; internal pull-ups on
  delay(300);    // results are valid 250 ms after power-on (table 7)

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
    send_info_line(boot_sensor_state, boot_emissivity_milli);
    info_sent = true;
    info_sent_at = started;
  }

  int32_t object_centi_c = 0, ambient_centi_c = 0;
  const ReadError err = read_both(&object_centi_c, &ambient_centi_c);
  sequence++;

  if (err == READ_OK) {
    failed_reads = 0;
    advertise(object_centi_c, ambient_centi_c);
    send_reading_line(object_centi_c, ambient_centi_c);
    flash(LED_GREEN);
  } else {
    if (failed_reads < 255) failed_reads++;
    if (failed_reads >= MAX_FAILED_READS) Bluefruit.Advertising.stop();
    send_error_line(err);
    flash(LED_RED);
  }

  const uint32_t elapsed = millis() - started;
  if (elapsed < SAMPLE_PERIOD_MS) delay(SAMPLE_PERIOD_MS - elapsed);
}
