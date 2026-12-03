// Settings for the temp-sense firmware. Change, rebuild, reflash.
#pragma once

// Name broadcast over Bluetooth and printed on USB. At most 13 characters, so
// that it fits in the 31-byte advertisement next to the readings.
#define DEVICE_NAME "temp-sense"

#define FIRMWARE_VERSION "0.2.0"

// How often the sensor is read. The MLX90614 datasheet (4.1.4.3.13) warns that
// reading continuously disturbs the measurement, and its output takes 0.14 s
// to settle (table 12), so keep this at 1000 or more.
//
// 2 s, down from 5 s, so that a kettle being lifted cannot fall between two
// readings and the burner going off shows within a few seconds.
#define SAMPLE_PERIOD_MS 2000

// How often the current reading is broadcast. Each reading is repeated
// SAMPLE_PERIOD_MS / ADV_INTERVAL_MS times (8 here), so a listener that
// misses a few broadcasts still gets it.
#define ADV_INTERVAL_MS 250

// Radio power in dBm. The nRF52840 accepts -40, -20, -16, -12, -8, -4, 0, 2,
// 3, 4, 5, 6, 7, 8.
#define TX_POWER_DBM 4

// How often the firmware describes itself (name, version, sample period) on
// USB, besides when a program first opens the port.
#define INFO_PERIOD_MS 60000

// After this many failed reads in a row the firmware stops broadcasting, so
// listeners see the sensor go quiet instead of an old value that looks live.
#define MAX_FAILED_READS 3

// I2C address of the MLX90614 (factory default, datasheet table 7).
#define MLX90614_ADDRESS 0x5A

// Short green flash on each good reading, red on each failed one.
#define STATUS_LED 1

// Restart the board if the main loop stops for this long (for instance a
// shorted I2C line, which makes the core's I2C driver wait forever while the
// radio would carry on broadcasting the last value). 0 turns it off.
#define WATCHDOG_SECONDS 20
