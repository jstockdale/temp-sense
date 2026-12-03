# temp-sense

A non-contact temperature sensor you can point at something (a mug, a pan, a
radiator, a 3D printer bed) and read from anywhere on the network.

- **Sensor**: a Seeed XIAO nRF52840 reading a Waveshare Infrared Temperature
  Sensor (Melexis MLX90614) every 5 seconds.
- **Hub**: a small Node program on any Linux machine with Bluetooth or a free
  USB port. It keeps the history and serves a web page, a JSON API, a live
  event stream, CSV, Prometheus metrics and (optionally) MQTT.

```
                     Bluetooth broadcast (BTHome v2)
 MLX90614 ──I2C── XIAO nRF52840 ─────────────┬────────────► Home Assistant (native)
                        │                    │
                        │ USB serial         ▼
                        └──────────────►  hub  ──► web page   http://hub:8080/
                          (optional)       │   ──► JSON, event stream, CSV, /metrics
                                           └────► MQTT, with Home Assistant discovery
```

The XIAO has Bluetooth but no Wi-Fi, which is why there is a hub. The sensor
sends each reading both ways at once; the hub stores it once whichever way it
arrives first.

## Wiring

Four wires. Do it with USB unplugged.

| Sensor board | XIAO nRF52840 | |
|---|---|---|
| VCC | 3V3 | The MLX90614 "B" (3 V) part runs on 2.6 to 3.6 V. |
| GND | GND | |
| SDA | D4 | I2C data (P0.04) |
| SCL | D5 | I2C clock (P0.05) |

```
        XIAO nRF52840 (USB-C at the top, seen from above)

             D0  ●  ┌─────┐  ●  5V
             D1  ●  │ USB │  ●  GND ───────── GND
             D2  ●  └─────┘  ●  3V3 ───────── VCC     Waveshare
             D3  ●           ●  D10                    Infrared
  SDA ────── D4  ●           ●  D9                     Temperature
  SCL ────── D5  ●           ●  D8                     Sensor
             D6  ●           ●  D7
```

Notes, with where each comes from:

- **Use 3V3, not 5V.** The XIAO's pins are 3.3 V logic. The sensor needs its
  I2C lines to reach its own supply voltage less 0.1 V to count as high
  (datasheet table 7), so supply and logic should be the same rail.
- **No extra resistors needed.** The firmware's I2C driver switches on the
  nRF52840's internal pull-ups (Seeed core, `Wire_nRF52.cpp`). Melexis
  recommends 3.3 kΩ pull-ups (datasheet figure 35); if the wires are longer
  than about 20 cm and you see `bad_checksum` errors, add 3.3 kΩ to 4.7 kΩ
  from SDA to 3V3 and from SCL to 3V3.
- **Keep the sensor powered whenever it is connected.** Its SDA and SCL pins
  have clamp diodes to its supply (datasheet 5.1), so an unpowered sensor
  drags the bus down.
- **XIAO nRF52840 Sense** works identically. Its IMU is on a separate internal
  I2C bus, not on D4/D5.

Not checked: Waveshare's own page for the board (their site refused automated
reading), so whether the board carries its own regulator or pull-ups, and the
exact chip variant, are unconfirmed. Waveshare sells it as the 3 V, 35°
field-of-view part (MLX90614ESF-BCC) as far as I remember; the marking is on
the metal can.

### What it measures

- **Object**: the average temperature of everything inside the sensor's cone
  of view. For the 35° part the spot is about 0.63 × the distance across
  (2 × tan 17.5°): 6 cm wide at 10 cm, 30 cm wide at 50 cm. Accuracy is only
  specified when the target fills that spot (datasheet 4.3).
- **Ambient**: the temperature of the sensor's own case.
- Standard accuracy is ±0.5 °C around room temperature; typical noise for
  this variant is 0.18 °C RMS (datasheet table 12).
- The sensor assumes emissivity 1.0. Skin, water, paint, wood, food and most
  plastics are close enough (0.9 to 0.98). **Bare shiny metal reads far too
  low**; stick matt tape on it or paint a spot.

## Firmware

Source is in [firmware/temp_sense](firmware/temp_sense). Settings (name,
sample period, radio power) are in [config.h](firmware/temp_sense/config.h).

Build and upload over USB:

```bash
firmware/build.sh upload
```

Or build, then double-tap the XIAO's reset button and drag
`firmware/build/temp_sense.uf2` onto the USB drive that appears:

```bash
firmware/build.sh
```

What you should see:

- a short **green flash every 5 s** for each good reading, **red** for a
  failed one;
- on USB serial (115200 baud), one JSON object per line:

  ```
  {"type":"info","id":"DF:97:10:AE:5E:42","name":"temp-sense","fw":"0.1.0","period_ms":5000,"sensor":"ok","emissivity":1.000}
  {"type":"reading","id":"DF:97:10:AE:5E:42","seq":3,"object_c":24.29,"ambient_c":25.79}
  {"type":"error","id":"DF:97:10:AE:5E:42","seq":4,"error":"no_ack"}
  ```

  `no_ack` means nothing answered at the sensor's address (a loose wire);
  `bad_checksum` means the answer was corrupted in transit.

After three failed reads in a row the firmware stops broadcasting, so
listeners see the sensor go quiet instead of an old value that looks live. A
watchdog restarts the board if the main loop ever stalls for 20 s.

### Building the firmware: tools

`build.sh` needs `arduino-cli` with Seeed's nRF52 core, and `adafruit-nrfutil`:

```bash
arduino-cli config add board_manager.additional_urls https://files.seeedstudio.com/arduino/package_seeeduino_boards_index.json
arduino-cli core update-index
arduino-cli core install Seeeduino:nrf52
python3 -m venv ~/.local/share/temp-sense-tools/venv
~/.local/share/temp-sense-tools/venv/bin/pip install adafruit-nrfutil
```

## Hub

```bash
npm install
npm run build
npm start
```

Then open <http://localhost:8080/>, or `http://<the hub's address>:8080/` from
another device. The hub listens on all network interfaces by default and
everything it serves is read-only.

To try the page without a sensor, `npm run sim` serves a made-up one on port
8081 (its data goes to `data-sim/`, never into the real history).

| Variable | Default | |
|---|---|---|
| `TEMP_SENSE_PORT` | `8080` | |
| `TEMP_SENSE_HOST` | `0.0.0.0` | `127.0.0.1` to keep it to this machine |
| `TEMP_SENSE_DATA` | `data` | where `temp-sense.sqlite` lives |
| `TEMP_SENSE_BLE` | `on` | `off`, or an adapter name such as `hci1` |
| `TEMP_SENSE_BLE_RESCAN_S` | `2.5` | see "Bluetooth on Linux" below; `0` to disable |
| `TEMP_SENSE_SERIAL` | `auto` | `off`, or a device path such as `/dev/ttyACM0` |
| `TEMP_SENSE_MQTT_URL` | unset | e.g. `mqtt://user:pass@broker:1883` to turn MQTT on |
| `TEMP_SENSE_MQTT_PREFIX` | `temp-sense` | |
| `TEMP_SENSE_RAW_DAYS` | `30` | individual readings older than this are dropped; per-minute summaries are kept for good |
| `TEMP_SENSE_STALE_S` | `60` | a sensor silent this long is reported offline |

The same settings can go in a file named `temp-sense.env` beside
`package.json`, one `NAME=value` per line (see
[temp-sense.env.example](temp-sense.env.example)). Git ignores that file, so it
is the place for a broker password. Real environment variables win over it.

Permissions: USB needs your user in the `dialout` group; Bluetooth needs
access to BlueZ over D-Bus, which a desktop login has (on a headless box, add
the user to the `bluetooth` group).

To keep it running across reboots, a systemd user unit is enough
(`~/.config/systemd/user/temp-sense.service`, then
`systemctl --user enable --now temp-sense` and `loginctl enable-linger $USER`):

```ini
[Unit]
Description=temp-sense hub
After=bluetooth.target

[Service]
WorkingDirectory=/path/to/temp-sense
ExecStart=/usr/bin/node dist/hub/main.js
Restart=on-failure

[Install]
WantedBy=default.target
```

## Using the readings

### HTTP

| | |
|---|---|
| `GET /api/current` | the newest reading, flat: `object_c`, `ambient_c`, `online`, `age_s`, `time`, `rssi` |
| `GET /api/sensors` | every sensor the hub knows, with its newest reading and link state |
| `GET /api/history?range=24h` | averaged history as columns: `time_ms`, `count`, `object_c.{mean,min,max}`, `ambient_c.{mean,min,max}`. `range` takes `s`, `m`, `h`, `d`; or give `from` and `to` (ISO 8601 or epoch milliseconds). `points` sets how many buckets at most (default 600). |
| `GET /api/export.csv?range=24h` | individual readings as CSV |
| `GET /api/stream` | server-sent events: `reading` for each new reading, `sensor` when a sensor's state changes |
| `GET /metrics` | Prometheus text format |

With more than one sensor, add `?sensor=<id>`. Any web page may call these
from a browser (`Access-Control-Allow-Origin: *`).

```bash
curl -s http://localhost:8080/api/current
```

```js
new EventSource('http://hub:8080/api/stream')
  .addEventListener('reading', (e) => console.log(JSON.parse(e.data).object_c));
```

### Home Assistant

Three ways, pick by where Home Assistant sits. The first was confirmed on a
real install on 2026-12-02; the other two have not been run against Home
Assistant yet.

1. **Directly over Bluetooth (no hub involved).** If the Home Assistant
   machine, or an ESPHome Bluetooth proxy, is in radio range, the sensor shows
   up by itself under Settings → Devices & services as a BTHome device named
   `temp-sense` plus the last four digits of its address (`temp-sense 5E42`).
   It has two entities, both called "Temperature": the first is the object,
   the second is ambient. Rename them once. To be sure which is which, hold a
   hand in front of the sensor: the object one jumps, ambient barely moves.
2. **MQTT, for names that set themselves.** Over Bluetooth the sensor can
   only say "here are two temperatures": BTHome has no field for a name, and
   Home Assistant labels both "Temperature". Through MQTT the hub announces
   them as "Object temperature", "Ambient temperature" and "Signal strength"
   under one `temp-sense` device, and they go unavailable when the sensor or
   the hub stops. It needs a broker and the hub running:
   1. In Home Assistant: Settings → Add-ons → Add-on store → Mosquitto broker
      → Install → Start. Home Assistant then offers the MQTT integration under
      Settings → Devices & services; accept it.
   2. Create a Home Assistant user for the hub to log in as (Settings →
      People → Users → Add user).
   3. Put that login in `temp-sense.env` and restart the hub:

      ```
      TEMP_SENSE_MQTT_URL=mqtt://USER:PASSWORD@HOME_ASSISTANT_ADDRESS:1883
      ```

   The sensor will then be in Home Assistant twice, once per route. Keep the
   MQTT one and choose "Ignore" on the BTHome discovery (or delete that
   device), or keep both.
3. **Polling the hub.** In `configuration.yaml`:

   ```yaml
   rest:
     - resource: http://HUB_ADDRESS:8080/api/current
       scan_interval: 15
       sensor:
         - name: IR object temperature
           value_template: "{{ value_json.object_c }}"
           availability: "{{ value_json.online }}"
           unit_of_measurement: "°C"
           device_class: temperature
           state_class: measurement
         - name: IR ambient temperature
           value_template: "{{ value_json.ambient_c }}"
           availability: "{{ value_json.online }}"
           unit_of_measurement: "°C"
           device_class: temperature
           state_class: measurement
   ```

### MQTT topics

With the default prefix and a sensor whose address is `DF:97:10:AE:5E:42`:

| Topic | Payload |
|---|---|
| `temp-sense/df9710ae5e42/state` | `{"object_c":24.3,"ambient_c":25.8,"rssi":-58,"seq":41,"source":"ble","time":"…"}` |
| `temp-sense/df9710ae5e42/availability` | `online` / `offline`, retained |
| `temp-sense/hub/status` | `online` / `offline`, retained, set to `offline` by the broker if the hub dies |

### Bluetooth, for your own receivers

The sensor broadcasts a non-connectable advertisement every 500 ms:
flags, the name, and BTHome v2 service data (UUID `0xFCD2`):

```
40          not encrypted, BTHome version 2
00 pp       packet id: goes up by one with each new reading
02 ll hh    object temperature, signed 16-bit little-endian, 0.01 °C
02 ll hh    ambient temperature, same encoding
```

Readings are not encrypted: anyone in radio range can read the temperature.

## Bluetooth on Linux

While scanning, a Bluetooth controller reports each address once and then
filters its later advertisements, even when their contents have changed.
BlueZ runs scans of about 10 s back to back, so a plain BlueZ listener gets
one advertisement per sensor per ~10.5 s. Measured here (BlueZ 5.85): with
the sensor sampling every 5 s the hub stored exactly every second sample.

The hub therefore stops and restarts the scan every 2.5 s, which clears the
filter; with that it stored 19 of 19 consecutive samples. The cleaner fix is
BlueZ's advertisement-monitor interface, which only exists when `bluetoothd`
runs with experimental features on; the hub does not use it yet.

Scanning continuously takes radio time away from other Bluetooth use on the
same adapter (audio in particular). If that matters on the hub machine, use
USB there and set `TEMP_SENSE_BLE=off`.

## Tests

```bash
npm test
```

```bash
npm run test:firmware
```

`npm test` covers the BTHome decoder, USB line parsing, de-duplication,
history bucketing and retention, the HTTP API including the event stream, and
the MQTT bridge against a real in-process broker. `test:firmware` compiles
the firmware's checksum, temperature conversion and BTHome encoder on the PC
and checks them against the worked examples in the Melexis datasheet and the
BTHome format page.

## Sources

- Melexis MLX90614 datasheet, DOC#3901090614 rev 021:
  <https://www.melexis.com/-/media/files/documents/datasheets/mlx90614-datasheet-melexis.pdf>
- Seeed XIAO nRF52840 pinout and Arduino setup: <https://wiki.seeedstudio.com/XIAO_BLE/>
- BTHome v2 format: <https://bthome.io/format/>
