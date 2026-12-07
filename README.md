# temp-sense

A non-contact temperature sensor you can point at something (a kettle, a pan,
a mug, a radiator, a 3D printer bed) and read from anywhere on your network,
with modes that turn the readings into something useful. The first mode times
a pot of French press coffee from the kettle alone.

> [!WARNING]
> **Under heavy development and changing frequently.** The firmware, the
> Bluetooth broadcast format, the HTTP API, the stored data and this document
> can all change from one commit to the next, without notice or migration.
> It runs one kitchen, not many. Expect rough edges, and please do not build
> anything on it yet that you cannot afford to redo.

| Heating, with a time-to-boil estimate | Full-screen view while the coffee brews |
|---|---|
| ![The sensor page while a kettle heats: three minutes to the boil, and the climb on the chart](docs/images/heating.png) | ![Full-screen countdown: brewing, 2 minutes 15 seconds until press](docs/images/brewing-full-screen.png) |

![The sensor page at "Press now": the whole kettle run on the chart with lit, boil, off, pour and press marked, and the list of past coffee cycles](docs/images/press-now.png)

(The screenshots are from the built-in simulator replaying a recorded boil;
step 1 below runs the same thing.)

## What it is

- **Sensor**: a Seeed XIAO nRF52840 reading a Waveshare Infrared Temperature
  Sensor (Melexis MLX90614) every 2 seconds, and broadcasting each reading
  over Bluetooth. It runs from USB or a power bank.
- **Hub**: a small Node program on any Linux machine with Bluetooth or a free
  USB port. It keeps the history and serves a web page, a JSON API, a live
  event stream, CSV, Prometheus metrics and (optionally) MQTT.
- **Modes**: each sensor has a location and, if you like, a mode. **Coffee**
  watches a kettle on a burner: it sees the burner lit, estimates the time to
  the boil, sees the boil, the burner going off and the pour, and counts down
  to pressing. More modes are planned.
- **Home Assistant** picks the sensor up by itself, with no hub needed, because
  the broadcast is in the open BTHome v2 format.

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

## Getting started

### 1. Try the page without any hardware

You need Node.js 22 or newer.

```bash
git clone https://github.com/jstockdale/temp-sense.git
cd temp-sense
npm install
npm run build
npm run sim:kettle
```

Open <http://localhost:8082/>. A recorded kettle boil plays back at its real
speed, starting a few minutes into the heating, so within about ten minutes
you see every step of Coffee mode.

### 2. Build a sensor

You need:

- a Seeed XIAO nRF52840 (the plain one or the Sense);
- a Waveshare Infrared Temperature Sensor (the MLX90614 board);
- four wires and a USB-C cable.

Wire it with USB unplugged ([Wiring](#wiring) has the picture and the
reasons):

| Sensor board | XIAO nRF52840 |
|---|---|
| VCC | 3V3 |
| GND | GND |
| SDA | D4 |
| SCL | D5 |

Install the build tools once ([Building the firmware: tools](#building-the-firmware-tools)),
plug the XIAO in, and flash it:

```bash
firmware/build.sh upload
```

A short green flash every 2 seconds means it is reading and broadcasting.

### 3. Run the hub

On a Linux machine with Bluetooth, or with the sensor plugged into its USB:

```bash
npm start
```

Open <http://localhost:8080/>, or `http://<that machine's address>:8080/`
from a phone. The page has no login: keep it on a network you trust
([Hub](#hub) says exactly what anyone on the network can do).

Two optional steps make it dependable:

- `scripts/enable-bluetooth-monitoring.sh` lets the hub listen for broadcasts
  continuously. Without it the hub falls back to restarting its scan every
  few seconds, which hears fewer of them ([Bluetooth on Linux](#bluetooth-on-linux)
  explains what the script changes and how to undo it).
- `scripts/install-service.sh` keeps the hub running across restarts
  ([Running as a service](#running-as-a-service)).

### 4. Point it at something

Aim the sensor at the thing to watch. It reports one temperature for
everything in its wide field of view, so the closer it is, the more of that
is your target ([What it measures](#what-it-measures)). Bare shiny metal
reads far too low; a strip of masking tape on the spot helps.

On the page, use **Edit** to give the sensor a name and a location, and the
**Mode** menu to switch on Coffee if it is watching a kettle
([Locations and modes](#locations-and-modes)).

### 5. Home Assistant

With Bluetooth set up in Home Assistant (a built-in adapter or a Bluetooth
proxy in range), the sensor appears under Settings → Devices as a BTHome
device with two temperatures. [Home Assistant](#home-assistant) has the
details, and the MQTT route for when the hub should do the listening.

## Contents

- [Wiring](#wiring) · [What it measures](#what-it-measures)
- [Firmware](#firmware) · [Settings that do not need a reflash](#settings-that-do-not-need-a-reflash) · [Power saving](#power-saving) · [Building the firmware: tools](#building-the-firmware-tools)
- [Hub](#hub) · [Running as a service](#running-as-a-service)
- [Locations and modes](#locations-and-modes) · [Coffee mode](#coffee-mode)
- [Using the readings](#using-the-readings): [HTTP](#http), [Home Assistant](#home-assistant), [MQTT topics](#mqtt-topics), [An assistant that can see the stove (MCP)](#an-assistant-that-can-see-the-stove-mcp), [Bluetooth, for your own receivers](#bluetooth-for-your-own-receivers)
- [Bluetooth on Linux](#bluetooth-on-linux) · [How much gets through, and why](#how-much-gets-through-and-why)
- [Tests](#tests) · [Sources](#sources) · [Licence](#licence)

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
- **No extra resistors needed.** The Waveshare board has pull-ups of its own
  (see below), and the firmware's I2C driver also switches on the nRF52840's
  internal ones (Seeed core, `Wire_nRF52.cpp`). A bare MLX90614 would want
  3.3 kΩ from SDA to 3V3 and from SCL to 3V3 (datasheet figure 35).
- **Keep the sensor powered whenever it is connected.** Its SDA and SCL pins
  have clamp diodes to its supply (datasheet 5.1), so an unpowered sensor
  drags the bus down.
- **XIAO nRF52840 Sense** works identically. Its IMU is on a separate internal
  I2C bus, not on D4/D5.

The Waveshare board carries its own pull-up resistors, about 3.3 kΩ on each
of SDA and SCL (measured with the firmware's `probe` command), which is what
Melexis recommends. Waveshare's page for the board could not be read while
this was written, so the exact chip variant is taken from the marking and the
behaviour: the 3 V part with the 35° field of view (MLX90614ESF-BCC).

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

- a short **green flash every 2 s** for each good reading, **red** for a
  failed one;
- on USB serial (115200 baud), one JSON object per line:

  ```
  {"type":"info","id":"DF:97:10:AE:5E:42","name":"temp-sense","fw":"0.4.1","period_ms":2000,"power":"normal","adv_ms":250,"saved":true,"sensor":"ok","reset":"power_on","uptime_s":61,"emissivity":1.000}
  {"type":"reading","id":"DF:97:10:AE:5E:42","seq":3,"object_c":24.29,"ambient_c":25.79}
  {"type":"error","id":"DF:97:10:AE:5E:42","seq":4,"error":"no_ack"}
  ```

  `no_ack` means nothing answered at the sensor's address (a loose wire);
  `bad_checksum` means the answer was corrupted in transit.

After three failed reads in a row the firmware stops broadcasting, so
listeners see the sensor go quiet instead of an old value that looks live. A
watchdog restarts the board if the main loop ever stalls for 20 s.

### Settings that do not need a reflash

Three things can be changed on a running sensor and are saved in its internal
flash: how often it reads, power saving, and the name it broadcasts. With the
sensor plugged into the hub by USB, the page's Edit dialog has them under
"Kept on the sensor". They are also plain text commands on the USB serial
port (115200 baud, one per line), so any serial console works:

| Command | |
|---|---|
| `get` | report the settings |
| `set period_ms 5000` | read every 5 s (1000 to 300000) |
| `set power save` / `set power normal` | power saving on / off |
| `set name kettle` | broadcast name, up to 13 characters; the sensor restarts to apply it |
| `reset` | back to the built-in defaults |
| `reboot` | restart |
| `probe` | measure the pull-up resistors on the I2C lines (see below) |

Each is answered with one JSON line: the settings as they now are, or
`{"type":"reply","ok":false,"message":"..."}` saying what was wrong.

### Power saving

The processor already sleeps between readings, and the radio is only on for
a few milliseconds per broadcast. What draws power all the time is the
infrared sensor itself: 1.3 mA typical, against 2 µA in its sleep mode
(datasheet table 7). So power saving does three things: puts the infrared
sensor to sleep after each reading and wakes it for the next, broadcasts each
reading five times instead of eight (and no more often than once a second),
and stops the status LED flashing.

What it costs: waking takes about a third of a second per reading, and the
first measurement after waking skips the sensor's smoothing filter (datasheet
4.1.4.3.11), so readings should be somewhat noisier.

Rough arithmetic for the infrared sensor alone, from the datasheet figures:
awake for 0.35 s of every interval, it averages about 0.09 mA at a 5 s
interval and 0.015 mA at 30 s, against 1.3 mA when always on.

What has not been measured:

- **Any current.** There was no meter to hand. The figures above are
  datasheet arithmetic for one part; the board's regulator, the XIAO's flash
  chip and the radio add to them.
- **Whether sleep helps on this sensor board at all.** The datasheet says
  the clock line must be held low during sleep (5.7). If the Waveshare board
  has its own pull-up resistor on that line, holding it low draws current
  through the resistor. `probe` answers that: it reads each I2C line against
  the chip's internal 13 kΩ pull-down, and a result near 0 mV means there is
  no resistor on the board.

Power saving is for a battery wired to the XIAO's battery pads. A USB power
bank is the wrong partner for it: most switch themselves off when the load is
this small (one here cut out after about half an hour even without power
saving).

Long intervals and modes: Coffee mode's timings assume a reading every few
seconds. At 10 s or more it will still follow a boil, but the pour and
burner-off are only known to within an interval.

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
another device. The hub listens on all network interfaces by default and has
no login. Readings are read-only; anyone on your network can also change a
sensor's name, location and mode and press its mode's buttons (start a timer,
mark it done), because that is what the page does.

The chart covers the last 1, 3, 6, 12 or 24 hours, or 3, 7 or 30 days.

- **Moving through time.** "Earlier" and "Later" step through older readings
  half a chart at a time; dragging the chart sideways, or a sideways scroll on
  a trackpad, moves it by as much as it is pushed. While the chart shows the
  past it stops updating, the "Live" chip beside the buttons turns into an
  amber "Paused", and the chart's subtitle says which stretch is on screen.
  Clicking "Paused" goes back to live. The big numbers and the mode panel
  always show the present.
- **Zooming the temperature axis.** The axis fits everything in view by
  itself. To look closely at a small change with a tall event in the same
  chart, use "+" in the chart's top right corner: the lowest reading stays
  near the bottom and the top of the axis comes down towards it, so the tall
  event runs off the top and the small one fills the chart. Once zoomed,
  dragging the chart up or down slides the axis to whatever level matters.
  (On a touchscreen that means a finger moving up or down on a zoomed chart
  slides the axis instead of scrolling the page; touch outside the chart to
  scroll.) "−" steps back out, and "Fit", or a double-click on the chart,
  shows everything again. The level chosen is kept when the range or the
  stretch of time changes.

To try the page without a sensor:

- `npm run sim` serves a made-up sensor on port 8081;
- `npm run sim:kettle` replays a real recorded kettle boil at its true speed
  on port 8082, starting four minutes into the heating, alongside the made-up
  sensor. It is the quick way to watch Coffee mode go through every step.

Simulated data goes to `data-sim/` and `data-sim-kettle/`, never into the
real history.

| Variable | Default | |
|---|---|---|
| `TEMP_SENSE_PORT` | `8080` | |
| `TEMP_SENSE_HOST` | `0.0.0.0` | `127.0.0.1` to keep it to this machine |
| `TEMP_SENSE_DATA` | `data` | where `temp-sense.sqlite` lives |
| `TEMP_SENSE_BLE` | `on` | `off`, or an adapter name such as `hci1` |
| `TEMP_SENSE_BLE_MONITOR` | `on` | `off` to use the scanning fallback even where monitoring is available; see "Bluetooth on Linux" |
| `TEMP_SENSE_BLE_RESCAN_S` | `2.5` | fallback only: seconds between scan restarts; `0` to disable |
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

### Running as a service

To have the hub start at boot and run without a terminal:

```bash
scripts/install-service.sh
```

It builds the hub, copies the result to `~/.local/share/temp-sense/app`,
installs a systemd user service (`~/.config/systemd/user/temp-sense.service`),
starts it, and turns on lingering so it runs whether or not you are logged in.

| | |
|---|---|
| The running hub | `~/.local/share/temp-sense/app` (a copy; editing or building the source does not touch it) |
| History and settings | `~/.local/share/temp-sense/data/temp-sense.sqlite` |
| Optional settings | `~/.config/temp-sense/temp-sense.env`, one `NAME=value` per line |
| Put a new version live | `scripts/deploy.sh` |
| Logs | `journalctl --user -u temp-sense -f` |
| Stop / start | `systemctl --user stop temp-sense` / `start` |
| Remove the service | `scripts/install-service.sh remove` (leaves the app and history; delete `~/.local/share/temp-sense` to remove those) |

Only one hub can use port 8080 and the USB port at a time, so stop the
service before running `npm start` from the source. The simulators use other
ports and no real sensor, and can run alongside it.

A service cannot keep a sleeping machine awake: the hub records nothing while
the computer is suspended.

For the hub to receive every Bluetooth reading, also run
`scripts/enable-bluetooth-monitoring.sh` once (see "Bluetooth on Linux").

## Locations and modes

Each sensor can be given a **name**, a **location** ("Kitchen, above the
stove"), what it is **watching** ("Gas kettle") and a **mode**. All four are
set on the sensor's page (the Mode menu and the Edit button) and kept by the
hub, so they follow the sensor to every device that opens the page.

A mode is a way of reading the temperature for a purpose. With no mode a
sensor is a thermometer with a history. With a mode the hub also watches the
readings for the moments that matter and runs the timers that follow.

The page has three views of the same thing:

| View | Address | For |
|---|---|---|
| Overview | `#/` | Every sensor as a card: where it is, what its mode is doing, the number that matters. This is home once there are two sensors; with one, home is that sensor's page. |
| Sensor | `#/s/<id>` | One sensor: its mode's panel, current readings, history chart with the mode's events marked on it, past cycles. |
| Full screen | `#/s/<id>/focus` | The mode's panel filling the screen, for a tablet or phone left on the counter. Keeps the screen on where the browser allows it (it does on `localhost`; from another device over plain `http` it does not). |

### Coffee mode

For a kettle on a gas burner, then a French press. From the temperature alone
it works out:

| Step | How it is seen |
|---|---|
| Burner lit | the reading starts a steady climb |
| Time to the boil | the climb's slope and what this kettle read at its last boil; how long it usually takes stands in only where there is no level to go by |
| Coming to the boil | the reading is within 1 degC of where this kettle boiled last time, or its climb has slowed to half; shown in place of the countdown |
| Boiling | the reading reaches the level this kettle boiled at last time; failing that, the climb slows near that level, or stops and the reading sits flat |
| Burner off | a drop of a degree or two within one reading |
| Pouring | a jump of several degrees as the kettle is lifted, on two readings running (a single stray reading is something passing in front of the sensor) |
| Brewing | the pour is over: half the time the kettle is usually away from the stove, between 5 and 20 s after it was lifted |
| Press | the start of the brew plus the brew time (3 min 30 s unless changed under Edit) |

The time to the boil follows this run's own climb, so it can differ a good
deal from one run to the next: a fuller kettle or a lower flame takes longer.
When the estimate is a minute or more away from how long this kettle usually
takes, the panel says so under the countdown, "Quicker than usual (usually
about 7½ min)" or "Slower than usual", so that an unusual estimate can be
told from a wrong one.

When it is time to press, the panel inverts and says "Press now" and the
browser tab's title changes.

Sound is on unless switched off with the "Sound on" button in the Coffee
panel (the label and its green outline show the state it is in, and the
choice is kept from one load of the page to the next). Each thing worth
hearing has a sound of its own. Each comes in three or four
versions: the Edit dialog plays them, and the one tapped last is the one that
device uses. The table describes the first of each:

| Sound | Means |
|---|---|
| Two bell strokes | the kettle is boiling: every 4 s for a minute, then twice over and louder every 3 s for a minute, then every 8 s until the burner is turned off or the kettle lifted |
| Two soft low taps | the pour was seen and the brew timer has started |
| A rising run of four notes, ending high | time to press |
| Three rising notes | still waiting to be pressed: every 5 s for the first minute, then twice over and louder every 4 s until five minutes, then twice every 20 s until the hub closes the cycle by itself at ten minutes |
| Low and high in turn, harsh | heating far faster than usual: probably an empty kettle. Every 5 s while it lasts |

Any of the five can be set to "None" in the same place, for a household
that wants only some of them; a sound that is ringing stops at once. With
all five set to None nothing can be heard whichever way the switch is, so
the panel's button reads "All sounds off" with an amber outline, and a tap
on it opens the Edit dialog at the list of sounds. A click on the dimmed
page outside the Edit dialog closes it, as Cancel does.

The repeating sounds are queued on the browser's audio clock half a minute
ahead and topped up on every message from the hub, so they keep time in a
background tab, where browsers run a page's own timers as seldom as once a
minute. They still need the page open somewhere, and browsers only let a page make
sound once it has been tapped or typed on: after a reload the page tries to
start sound at once, and if the browser refuses, it starts with the first
tap anywhere on the page.

An empty kettle is recognised by how fast the reading climbs: with nothing
to soak up the heat it rose 7 to 11 °C a minute, against 2.4 with water. Once
the usual climb is known from a boil, a climb of two and a half times that or
more, from 80 s after lighting, brings up a warning on the panel and the
alarm. It was recorded once, so treat it as a help and not as a safeguard.

"Pressed" closes the cycle and records that moment as the real press time;
"Dismiss" closes it without one. Either way it joins the list of past cycles
with how long each part took; the Brew column is pour to press where
"Pressed" was tapped, and otherwise the timer's length, marked "(timer)".

**The kettle back on while the coffee brews.** The kettle and the brew are
followed separately, so putting the kettle back on does not disturb a brew
timer. The brew stays the large display, through "Press now" and until
"Pressed" or "Dismiss" is tapped, and the kettle gets a line under it:
heating with its time to the boil, boiling, off the heat. The boil rings as
usual; if "Press now" is ringing at the same time, that keeps the sound.

A kettle lit while a brew is still on the page is taken to be for more hot
water: lifting it is recorded as a pour and starts no timer. If it was a
second pot of coffee, tap "That was a brew: time it" on the line that
appears. The timer then counts from when the kettle was lifted, not from the
tap, so it is right even if tapped late (it can be tapped for ten minutes).
The two brews are then listed together, the one to be pressed soonest large
and the other on a line under it, each with its own buttons. A kettle lit
after the brew has been put away is an ordinary round again and starts its
own timer. In the list of past cycles a kettle boiled for hot water has a
line of its own, marked "hot water".

A kettle relit while still warm (reading 6 °C or more above the sensor's own
temperature when the burner is lit) boils sooner than it usually does, so
that boil teaches nothing about the usual time and is not called quicker
than usual; and a pour of hot water teaches nothing about how long a pour
takes. This came from one recorded morning, with one kettle relit.

If the sensor only comes on after the burner was lit, the first reading
already stands well above the sensor's own temperature (a kettle left alone
reads within a few tenths of a degree of it). The mode then works the lit
time out by following the climb it does see back down to that level, and
shows it as "about". On the two runs seen from the start, with their first
one to three minutes cut off, that came out between 39 s early and 43 s late.

Every automatic step has a manual way round it: "Start brew timer" starts or
restarts the brew from now, "Not heating" and "Cancel" clear a wrong guess
(only the thing they stand beside: the kettle, or one brew).

What to know about how far to trust it:

- It was built from **five recorded runs** of one kettle on one burner
  (2026-12-02 and 03; the recordings are the test fixtures). On the first it
  placed the boil 6 s after the person at the stove called it and the pour
  within a second of their message. Other kettles and burners have not been
  tried, and only three sensor positions.
- The time-to-boil estimate aims at the reading this kettle boiled at last
  time. Seen from one place that reading holds to within a degree however
  full the kettle is, where the time it takes does not: 7 min 30 s one
  afternoon and 9 min 30 s the next, with more and colder water. But the
  reading depends on how much of the sensor's view the kettle fills, so
  **moving the sensor or the kettle changes it**: after the sensor was taken
  down and put back, the same boil read 58 degC instead of 45, and after a
  nudge later the same day, 51. For the one run after such a move the
  estimate is off (three minutes long, on the recorded one where the kettle
  came to read lower); the boil is still found, and the new level is taken
  from it. If the reading climbs past the old level instead, the estimate
  switches to how long this kettle usually takes, and says so.
- The boil is told three ways, quickest first. Once the level is known, it
  is called the moment the reading gets there: 0 to 8 s after the boil began
  on five of the six recorded runs judged by their own level, and 16 s
  before it on a run that read 0.7 degC higher than the run the level came
  from. A boil that reads lower than the level is called when the reading
  is within 2 degC of it and climbing at half its earlier rate or less.
  With no level that fits (a first boil, or the sensor just moved), it is
  called when the climb stops, which takes most of a minute of flat
  readings: 30 to 42 s after the first flat one. The page says "Coming to
  the boil" while it waits.
- Calling the boil on the level has a price on the run after the sensor is
  moved to where the kettle reads higher: the reading passes the old level
  in mid-climb and "Boiling" is shown and rung wrongly, until the reading
  is 3 degC past the old level and it is taken back (46 s, on the recorded
  move). A smaller upward shift is not taken back: the boil is called
  early, about 25 s for each degree. Either way the level is learned again
  from where the climb really stops.
- A boil called on the level is usually ended, by the pour, before the climb
  can be seen to stop. Such a boil moves the learned level up, towards where
  the reading stood when the burner went off or the kettle was lifted, if
  that was higher; it never moves it down, since a lower reading may only
  mean the kettle came off before it boiled. (Recorded: called at 46.4, the
  reading sat at 47.8, the burner was turned down, the kettle was lifted
  35 s after the call. Learned level: 46.45 to 46.97.)
- The time-to-boil estimate needs one earlier boil to learn from, so the first
  boil with a kettle shows elapsed time only. On the recorded run, replayed
  with its own plateau, the estimate was about a minute late at two minutes in
  and within 15 s for the last two minutes.
- The sensor gives one number for everything in its view. **Anything else
  heating up in view looks like the kettle**: a pan on the next burner will
  start a cycle.
- With a reading every 2 s the pour is timed to about a second. On a hub
  that cannot receive every broadcast (see "Bluetooth on Linux") readings
  arrive less evenly and a very quick pour could still be missed; that is
  what "Start brew timer" is for.
- "Heating" appears within about 30 s of lighting, as a guess marked "still
  checking", because half a minute of one number cannot tell a burner from
  someone leaning in. The guess is dropped if the reading falls back or stops
  climbing, and only becomes a recorded "burner lit" after two minutes of
  steady climb. A burner under a kettle only goes up, so two readings well
  below the highest so far, or half a minute with every reading within a few
  tenths of a degree, drop the guess at once. So a warm hand moving into view
  can make "Heating" flash for 10 to 20 s (it did twice in the half-hour
  handling recording), but it never starts a cycle or a timer.

## Using the readings

### HTTP

| | |
|---|---|
| `GET /api/current` | the newest reading, flat: `object_c`, `ambient_c`, `online`, `age_s`, `time`, `rssi`, plus `name`, `location`, `watching`, `mode`, `mode_state` and `seconds_to_press` |
| `GET /api/sensors` | every sensor the hub knows, with its newest reading, link state, settings and its mode's full state. In Coffee mode `mode.state` is the brew to be pressed soonest, or with no brew the kettle; `mode.kettle` is the kettle by itself, `mode.brews` every brew being timed, and `mode.water_pour` a pour of hot water that can still be made a brew |
| `GET /api/sensors/<id>/events?range=24h` | what a sensor's mode has seen (`heating`, `boil`, `burner_off`, `pour`, `press_due`, `cycle`, ...) and what people pressed (`manual: true`) |
| `GET /api/modes` | the modes a sensor can be put in |
| `PUT /api/sensors/<id>/settings` | set any of `name`, `location`, `watching`, `mode` (`"coffee"` or `null`), `steep_seconds`. JSON body. |
| `PUT /api/sensors/<id>/device` | settings kept on the sensor itself: `period_ms`, `power_save`, `device_name`. Answers 409 unless the hub can reach the sensor (`settable` in `/api/sensors` says how: `"usb"` or `null`). JSON body. |
| `POST /api/sensors/<id>/command` | `{"action": "pour"}` starts the brew timer now, `"pressed"` closes the cycle and records the press time, `"done"` closes it without one, `"reset"` clears it, `"brew_pour"` makes the last pour of hot water a brew. With more than one thing going on, add `"brew": <id>` (from `mode.brews[].id`) to name a brew, or `"target": "kettle"`; left out, it is the brew to be pressed soonest, and for `"reset"` everything. JSON body. |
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

### An assistant that can see the stove (MCP)

`dist/mcp/main.js` is a [Model Context Protocol](https://modelcontextprotocol.io)
server: a small program that an assistant such as Claude starts and puts
questions to. With it the assistant can answer "is the stove on?", "how long
until I press the coffee?" or "when did the kettle boil this morning?" from
the hub, without you reading the page out to it.

It only reads. It asks the hub through the HTTP API above (`GET` on
`/api/sensors`, a sensor's events and `/api/history`), opens no port of its
own, and has no tool that starts or stops a timer or changes a setting.

| Tool | Answers |
|---|---|
| `stove_status` | whether the burner under the kettle is lit; the kettle heating, boiling or off the heat, and since when; when the boil is expected; the temperatures; whether the sensor is being heard |
| `coffee_status` | each brew being timed, with the seconds left until it is to be pressed; a pour of hot water that started no timer; the times of the last cycle |
| `recent_events` | what the mode saw and what was tapped on the page, over `range` (default `24h`) or between `from` and `to` |
| `history` | averaged temperatures over a stretch (default `1h`), as rows |

Each answer is JSON that starts with `summary`, a sentence or two saying the
same in words. Times are in the local time of the machine it runs on, with
the offset from UTC. Where the hub knows more than one sensor, each tool takes
`sensor`, an id or a name.

To set it up, build the project (`npm run build`, or `scripts/deploy.sh`,
which puts it beside the hub) and tell the assistant's program how to start
it. For Claude Code that is a `.mcp.json` in the folder you work in:

```json
{
  "mcpServers": {
    "temp-sense": {
      "command": "node",
      "args": ["/home/you/.local/share/temp-sense/app/dist/mcp/main.js"]
    }
  }
}
```

It reads the hub at `http://127.0.0.1:8080`. For a hub somewhere else, set
`TEMP_SENSE_URL` (in the same file: `"env": { "TEMP_SENSE_URL": "http://hub:8080" }`).

What to know about how far to trust it:

- It knows what the page knows and no more. Whether the burner is lit is
  worked out from the temperature of one kettle; it says nothing about the
  other burners, and nothing while the kettle is lifted off the stove.
- While the sensor is not being heard, the answer is how things stood when it
  last was, and says so first.
- An assistant only looks when it is asked. It is not woken by the kettle, so
  this does not replace the sounds on the page, and it is a help, not a
  safeguard.

### Bluetooth, for your own receivers

The sensor takes a reading every 2 s and broadcasts the newest one every
250 ms (so each reading goes out eight times) as a non-connectable,
non-scannable advertisement of exactly 31 bytes. It only ever transmits.

Every broadcast begins with the flags and BTHome v2 service data
(UUID `0xFCD2`):

```
40          not encrypted, BTHome version 2
00 pp       packet id: goes up by one with each new reading
02 ll hh    object temperature, signed 16-bit little-endian, 0.01 °C
02 ll hh    ambient temperature, same encoding
```

From firmware 0.4 the remaining 15 bytes hold one of two things.

Seven readings in eight carry the four readings before them, as
manufacturer data under company id `0xFFFF` (reserved for private use;
BTHome receivers ignore it):

```
pp          the packet id again, so a receiver can check the two belong together
ll hh       the reading interval, in units of 10 ms
ll hh  x4   object temperature of the previous reading, the one before, and so
            on: signed 16-bit, 0.01 °C; 0x8000 where there was no reading
```

Every eighth reading, starting with the first after power-on, carries the
sensor's name instead (complete local name, then zeros to fill the 31 bytes),
so that Home Assistant and phones can show it.

The history is what makes the link dependable: no receiver hears every
broadcast (the next section has the measurements), but any one broadcast
heard in ten seconds delivers the last five readings. `hub/src/sources/fill.ts`
is a reference for using it, including how to work out when each reading was
taken from the ones that happen to be heard.

Readings are not encrypted: anyone in radio range can read the temperature.

## Bluetooth on Linux

Two things decide how many readings the hub gets: how Linux's Bluetooth
service (BlueZ) is asked to listen, covered first, and how much of the time
the machine's radio is free to listen at all, covered after it. The hub knows two ways and uses the better
one it finds; its log says which.

**Advertisement monitor (every reading).** The hub registers a monitor and
BlueZ scans passively in the background with the Bluetooth chip's duplicate
filter off. This needs a one-time change to the machine's Bluetooth settings,
because the interface is off by default:

```bash
scripts/enable-bluetooth-monitoring.sh
```

It needs sudo, edits three lines of `/etc/bluetooth/main.conf` (keeping the
original beside it) and restarts the Bluetooth service, so connected Bluetooth
devices drop for a few seconds. `scripts/enable-bluetooth-monitoring.sh undo`
puts the original back. The script's header says what each line does.

**Scanning, restarted every 2.5 s (fallback).** Used when the monitor
interface is not there. During an ordinary scan the Bluetooth chip reports
each address once and then suppresses its later broadcasts as duplicates, even
when their contents have changed; stopping and restarting the scan clears
that, but a restart itself takes a second or two.

Measured on the development machine (BlueZ 5.85, a Qualcomm chip), sensor
about a metre away at -50 dBm, counting readings by their sequence numbers:

| How the hub listened | Sensor sending every | Readings received |
|---|---|---|
| Plain scan, any filter BlueZ offers | 2 s | about 1 in 5 (one per ~11 s) |
| Scan restarted every 2.5 s | 5 s | 19 of 19 |
| Scan restarted every 2.5 s | 2 s | 19 of 32 |
| Scan restarted every 1 s | 2 s | 20 of 32 |
| Monitor, BlueZ's default scan (listening half the time) | 2 s | 91 of 93 |
| Monitor, listening all the time (what the script sets) | 2 s | 153 of 153 |

With the monitor, the hub also kept every reading while another program was
scanning, and when the Bluetooth service was restarted underneath it the hub
re-registered by itself (11 s without readings; the retry has since been
shortened).

Things found on the way that may save someone time:

- The monitor only reported matches for a pattern on the advertisement's
  flags field (type 0x01 equal to 0x06, which BTHome prescribes). Patterns on
  the BTHome service data or on the device name were accepted, and the kernel
  was passing every advertisement up, but BlueZ 5.85 never reported a match.
  The flags pattern is the one Home Assistant uses too. It also matches other
  devices nearby; the hub ignores anything that is not a temp-sense payload.
- The monitor's `RSSISamplingPeriod` has to be 0 ("all advertisements");
  BlueZ's default of 255 passes on only the first from each device.
- The table above was measured with nothing else using the adapter. That
  turned out to matter a great deal; see below.

### How much gets through, and why

"Readings received" hides how many individual broadcasts are lost, because
each reading is sent eight times. Counting broadcasts one by one (2026-12-03,
sensor one room away, arriving at the tablet at -53 to -58 dBm, which is a
strong signal) gave this:

| Receiver | Wi-Fi band | Music over Bluetooth | Broadcasts heard |
|---|---|---|---|
| nRF52840 dongle beside the tablet, one channel | n/a | n/a | 49 to 86%, depending on the channel |
| Tablet's own radio | 5 GHz | paused | 69% |
| Tablet's own radio | 2.4 GHz | paused | 51 to 58% |
| Tablet's own radio | 5 GHz | playing | 29% |
| Tablet's own radio | 2.4 GHz | playing | 10 to 19% |

Four separate things take their share, and none of them is the sensor (its
eight repeats were all found on the air, on schedule):

1. **Other devices.** Each of the three advertising channels here carried 210
   to 235 packets a second from other devices, and 11 to 18% of those arrived
   damaged. A receiver doing nothing else still lost one broadcast in seven on
   its two good channels. On the third the signal was about 15 dB weaker at
   the dongle's position and half were lost; that is the room's reflections,
   and moves if either end moves.
2. **Wi-Fi on 2.4 GHz sharing the radio.** The tablet's Wi-Fi and Bluetooth
   are one chip (Qualcomm FastConnect 7900) and take turns on the 2.4 GHz
   band. The Wi-Fi driver's `coex_abort_mpdu_cnt` counter (transmissions given
   up to make way for Bluetooth) was climbing by about 70 a second. Linux's
   `ath12k` driver sends the chip no coexistence settings, so the firmware's
   defaults apply.
3. **Bluetooth audio.** A radio cannot listen while it transmits. The
   headphones were on the SBC-XQ codec: one 857-byte packet every 13.3 ms,
   514 kbit/s. That alone more than halves what the radio hears.

4. **Any other Bluetooth connection the machine keeps open.** The tablet's
   stylus holds a connection with the shortest interval Bluetooth allows,
   7.5 ms. Folding the arrival times of all advertising reports on that
   period shows about 1.75 ms of every 7.5 ms in which nothing is ever
   received: the radio is away serving the stylus 133 times a second. That
   costs close to a quarter of what would otherwise be heard, and it is the
   whole difference between the tablet with music paused on 5 GHz (64 to 69%)
   and the dongle's good channels (84 to 86%). Checking for this needs
   nothing but a capture: a connection's interval is in
   `/var/lib/bluetooth/<adapter>/<device>/info` under `[ConnectionParameters]`,
   in units of 1.25 ms.

Scan settings, on the other hand, made no difference in the clean case:
scanning with or without the long-range (Coded) mode, and scan windows of
10 ms, 60 ms and 1 s, all gave 64 to 67%.

What follows from it:

- With firmware 0.4, the hub fills in missed readings from later broadcasts.
  At the worst rate above (one broadcast in eight heard) that still delivers
  every reading; the test suite checks exactly that case. The page shows the
  share of readings delivered over the last ten minutes, and how many of them
  were recovered this way; `/metrics` has the same as
  `temp_sense_delivery_ratio`.
- On a machine like this one, putting Wi-Fi on 5 GHz and using a lighter
  audio codec both help, and neither is required.
- A receiver with nothing else to do (a USB Bluetooth dongle, or another
  machine) hears far more than a tablet that is also playing music.

The method, for repeating it elsewhere: record the host's own Bluetooth
traffic with `btmon -w`, pin a sniffer to one advertising channel beside it,
and label every broadcast the sensor sent as heard or missed by each, using
the packet id and the 2 s rhythm.

Listening continuously takes radio time away from other Bluetooth use on the
same adapter. If that matters on the hub machine, use USB there and set
`TEMP_SENSE_BLE=off`.

## Tests

```bash
npm test
```

```bash
npm run test:firmware
```

`npm test` covers the BTHome decoder, USB line parsing, de-duplication,
history bucketing and retention, the HTTP API including the event stream, the
MQTT bridge against a real in-process broker, the recovery of missed readings
from later broadcasts, Coffee mode, and the MCP server (asked through an MCP
client, against a hub fed a recorded morning). Coffee mode is tested against real
recordings in `test/fixtures`: three kettle runs, where it must find each step
close to when the person at the stove called it (the third after the sensor
had been moved and switched on late); half an hour of the sensor being
handled, and a hand at the kettle, where it must find nothing; and a frying
pan, from which it must learn nothing. `electric-kettle-1.csv` is an electric
kettle at the edge of the sensor's view, kept for a mode that does not exist
yet. `test:firmware` compiles the firmware's checksum, temperature conversion,
broadcast builder and settings parser on the PC and checks them against the
worked examples in the Melexis datasheet and the BTHome format page.

## Sources

- Melexis MLX90614 datasheet, DOC#3901090614 rev 021:
  <https://www.melexis.com/-/media/files/documents/datasheets/mlx90614-datasheet-melexis.pdf>
- Seeed XIAO nRF52840 pinout and Arduino setup: <https://wiki.seeedstudio.com/XIAO_BLE/>
- BTHome v2 format: <https://bthome.io/format/>

## Licence

Copyright © 2026 John Stockdale.

temp-sense is free software: you can redistribute it and modify it under the
terms of the GNU General Public License, version 3, as published by the Free
Software Foundation. It comes with no warranty. The full text is in
[LICENSE](LICENSE).

Everything in this repository was written for this project; no third-party
source is included. The libraries it uses are fetched when you install (the
npm packages, under MIT, ISC, BSD and Apache licences) or when you set up the
firmware tools (the Seeed nRF52 Arduino core and Nordic's SoftDevice, under
their own licences).
