// Listens for temp-sense Bluetooth advertisements through BlueZ, the Linux
// Bluetooth service, over D-Bus. Needs no root and no special capabilities:
// any user who may talk to BlueZ (a desktop login, or a member of the
// `bluetooth` group) can run it.
//
// BlueZ does the listening. For every device it hears it keeps an object such
// as /org/bluez/hci0/dev_DF_97_10_AE_5E_42 and announces changes to the
// object's properties. The BTHome payload is the ServiceData property.
//
// There are two ways to make BlueZ listen, and this picks the better one it
// finds.
//
// 1. Advertisement monitor (preferred). The hub registers a monitor and BlueZ
//    scans passively in the background with the controller's duplicate filter
//    off, so every advertisement comes through. Measured on BlueZ 5.85 with a
//    sensor sending a new reading every 2 s: every reading received. The
//    interface (org.bluez.AdvertisementMonitorManager1) only exists when
//    bluetoothd runs with `Experimental = true` in /etc/bluetooth/main.conf.
//
// 2. Discovery, restarted every few seconds (fallback). During an ordinary
//    scan the controller reports each address once and then filters its later
//    advertisements, even when their contents have changed, and BlueZ runs
//    scans of about 10 s back to back: one advertisement per sensor per
//    ~10.5 s. Stopping and starting the scan clears the filter, but a restart
//    itself takes a second or two, so this tops out near one advertisement
//    per 2.5 s. Measured: every reading of a 5 s sensor, about 60% of a 2 s
//    sensor's. No discovery filter (by signal strength, address or service)
//    made the controller stop filtering.

import dbus from 'dbus-next';
import { BTHOME_UUID, parseTempSenseAdvert, type TempSenseAdvert } from '../bthome.js';
import { HISTORY_COMPANY_ID, parseHistory, type AdvertHistory } from '../history.js';
import { GapFiller } from './fill.js';
import type { ReadingSource, SourceHandlers } from '../types.js';

type Variant = { signature: string; value: unknown };
type Properties = Record<string, Variant>;

const BLUEZ = 'org.bluez';
const DEVICE = 'org.bluez.Device1';
const ADAPTER = 'org.bluez.Adapter1';
const MONITOR_MANAGER = 'org.bluez.AdvertisementMonitorManager1';
const MONITOR = 'org.bluez.AdvertisementMonitor1';
const RETRY_MS = 10_000;
/** After BlueZ itself restarts it is back within a second or two; no need to wait the full retry. */
const QUICK_RETRY_MS = 3_000;
const CHECK_MS = 60_000;
/** How long a registered monitor may take to be activated before the hub gives up on it. */
const ACTIVATE_MS = 10_000;
/** Default time between scan restarts in the fallback. */
export const DEFAULT_RESCAN_MS = 2_500;

// Where the hub's monitor objects live on its own D-Bus connection.
const APP_PATH = '/org/tempsense/hub';
const MONITOR_PATH = `${APP_PATH}/monitor0`;

// What the monitor asks for: (offset, AD type, bytes), any one matching.
//
// - AD type 0x01 (flags) equal to 0x06: "general discoverable, low energy
//   only", which the BTHome format prescribes and the sensor sends. This is
//   the pattern that works: BlueZ 5.85 matched it and nothing else tried.
// - AD type 0x16 (service data) starting with the BTHome UUID. The exact
//   thing we want, but BlueZ 5.85 never reported a match for it (nor for a
//   pattern on the device name), although the kernel was handing it every
//   advertisement. Kept in case another version does.
//
// The flags pattern also matches other devices nearby; onDevice() drops
// everything that is not a temp-sense payload.
const PATTERNS: [number, number, Buffer][] = [
  [0, 0x01, Buffer.from([0x06])],
  [0, 0x16, Buffer.from([0xd2, 0xfc])],
];
/** 0: pass on every advertisement (255, BlueZ's default, passes on only the first from each device). */
const SAMPLING_ALL = 0;

/** "/org/bluez/hci0/dev_DF_97_10_AE_5E_42" -> "DF:97:10:AE:5E:42" */
export function addressFromPath(path: string): string | null {
  const match = /\/dev_((?:[0-9A-F]{2}_){5}[0-9A-F]{2})$/i.exec(path);
  return match ? match[1]!.replaceAll('_', ':').toUpperCase() : null;
}

/**
 * A signal strength in dBm, or null if the value is not one. Bluetooth defines
 * the range as -127 to +20 and uses 127 for "not available", which BlueZ passes
 * straight through (seen here as "127 dBm" right after a scan restart).
 */
export function usableRssi(value: unknown): number | null {
  return typeof value === 'number' && value >= -127 && value <= 20 ? value : null;
}

/** The properties BlueZ reads from the hub's monitor object. */
export function monitorProperties(): Properties {
  return {
    Type: new dbus.Variant('s', 'or_patterns'),
    Patterns: new dbus.Variant('a(yyay)', PATTERNS),
    RSSISamplingPeriod: new dbus.Variant('q', SAMPLING_ALL),
  };
}

interface MonitorCallbacks {
  activated(): void;
  released(): void;
}

/** The monitor object BlueZ talks to. BlueZ calls its methods; it never calls BlueZ. */
class MonitorObject extends dbus.interface.Interface {
  constructor(private readonly callbacks: MonitorCallbacks) {
    super(MONITOR);
  }
  get Type(): string {
    return 'or_patterns';
  }
  get Patterns(): [number, number, Buffer][] {
    return PATTERNS;
  }
  get RSSISamplingPeriod(): number {
    return SAMPLING_ALL;
  }
  Activate(): void {
    this.callbacks.activated();
  }
  Release(): void {
    this.callbacks.released();
  }
  // BlueZ says which device objects to watch. The hub already listens to
  // property changes on all of them, so there is nothing more to do.
  DeviceFound(_device: string): void {}
  DeviceLost(_device: string): void {}
}
MonitorObject.configureMembers({
  properties: {
    Type: { signature: 's', access: 'read' },
    Patterns: { signature: 'a(yyay)', access: 'read' },
    RSSISamplingPeriod: { signature: 'q', access: 'read' },
  },
  methods: {
    Activate: { inSignature: '', outSignature: '', noReply: true },
    Release: { inSignature: '', outSignature: '', noReply: true },
    DeviceFound: { inSignature: 'o', outSignature: '', noReply: true },
    DeviceLost: { inSignature: 'o', outSignature: '', noReply: true },
  },
});

/** BlueZ finds the monitor by asking the registered root path what objects it manages. */
class MonitorRoot extends dbus.interface.Interface {
  constructor() {
    super('org.freedesktop.DBus.ObjectManager');
  }
  GetManagedObjects(): Record<string, Record<string, Properties>> {
    return { [MONITOR_PATH]: { [MONITOR]: monitorProperties() } };
  }
}
MonitorRoot.configureMembers({
  methods: { GetManagedObjects: { inSignature: '', outSignature: 'a{oa{sa{sv}}}' } },
});

export interface BleOptions {
  /** Adapter name such as "hci0", or null for the first one BlueZ lists. */
  adapter: string | null;
  /** Fallback only: milliseconds between scan restarts; 0 leaves the scan alone. */
  rescanMs: number;
  /** False to use the fallback even where advertisement monitoring is available. */
  monitor: boolean;
}

interface Device {
  name: string | null;
  rssi: number | null;
  /** The name last passed to handlers.info, so it is only reported when it changes. */
  reportedName: string | null;
  /** The newest "recent readings" element heard (firmware 0.4 and later). */
  history: AdvertHistory | null;
  /** The newest reading broadcast heard, for a history element that arrives after it. */
  advert: TempSenseAdvert | null;
  filler: GapFiller;
  /** The reading interval last passed to handlers.info. */
  reportedPeriodMs: number | null;
}

/** The history element out of a device's ManufacturerData property, if it is there. */
export function historyFrom(manufacturerData: unknown): AdvertHistory | null {
  if (typeof manufacturerData !== 'object' || manufacturerData === null) return null;
  // The property is a dictionary keyed by company id; dbus-next gives the keys as text.
  const entry = (manufacturerData as Record<string, Variant | undefined>)[String(HISTORY_COMPANY_ID)];
  const bytes = entry?.value;
  return bytes instanceof Uint8Array ? parseHistory(bytes) : null;
}

export class BleSource implements ReadingSource {
  private bus: dbus.MessageBus | null = null;
  private adapterPath: string | null = null;
  private readonly devices = new Map<string, Device>();
  private retry: NodeJS.Timeout | null = null;
  private check: NodeJS.Timeout | null = null;
  private rescan: NodeJS.Timeout | null = null;
  private activation: NodeJS.Timeout | null = null;
  private rescanning = false;
  private stopped = false;
  /** How the current connection is listening. */
  private mode: 'monitor' | 'scan' | null = null;
  private monitorActive = false;
  /** Set when BlueZ would not activate our monitor, so later connections do not keep trying. */
  private monitorRefused = false;
  private fallbackExplained = false;

  constructor(
    private readonly handlers: SourceHandlers,
    private readonly options: BleOptions,
    private readonly now: () => number = Date.now,
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    await this.disconnect(true);
  }

  private async connect(): Promise<void> {
    try {
      await this.open();
    } catch (error) {
      this.handlers.log(`bluetooth: ${(error as Error).message}; retrying in ${RETRY_MS / 1000} s`);
      await this.disconnect(false);
      if (!this.stopped) {
        this.retry = setTimeout(() => {
          this.retry = null;
          void this.connect();
        }, RETRY_MS);
      }
    }
  }

  private async open(): Promise<void> {
    const bus = dbus.systemBus();
    this.bus = bus;
    // A closed connection shows up either here or as a failed call in
    // stillListening(), at most CHECK_MS later.
    bus.on('error', (error: Error) => this.lost(`bus error: ${error.message}`));

    const root = await bus.getProxyObject(BLUEZ, '/');
    const manager = root.getInterface('org.freedesktop.DBus.ObjectManager');
    const objects = (await manager.GetManagedObjects!()) as Record<string, Record<string, Properties>>;

    const adapters = Object.keys(objects).filter((path) => objects[path]![ADAPTER]).sort();
    const adapterPath = this.options.adapter
      ? adapters.find((path) => path.endsWith(`/${this.options.adapter}`))
      : adapters[0];
    if (!adapterPath) {
      throw new Error(
        this.options.adapter ? `no Bluetooth adapter named ${this.options.adapter}` : 'no Bluetooth adapter found',
      );
    }
    this.adapterPath = adapterPath;
    if (objects[adapterPath]![ADAPTER]!.Powered?.value !== true) {
      throw new Error(`adapter ${adapterPath.split('/').pop()} is switched off`);
    }

    // Subscribe before listening starts so nothing is missed.
    bus.on('message', (message: dbus.Message) => this.onMessage(message));
    await this.addMatch(
      `type='signal',sender='${BLUEZ}',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',path_namespace='${adapterPath}'`,
    );
    await this.addMatch(
      `type='signal',sender='${BLUEZ}',interface='org.freedesktop.DBus.ObjectManager',member='InterfacesAdded'`,
    );
    // If the Bluetooth service restarts it forgets our monitor or scan.
    await this.addMatch(
      `type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${BLUEZ}'`,
    );

    // Devices BlueZ already knows about still need their names.
    for (const [path, interfaces] of Object.entries(objects)) {
      if (path.startsWith(`${adapterPath}/`) && interfaces[DEVICE]) this.noteName(path, interfaces[DEVICE]);
    }

    const types = objects[adapterPath]![MONITOR_MANAGER]?.SupportedMonitorTypes?.value;
    const canMonitor = Array.isArray(types) && types.includes('or_patterns');
    const name = adapterPath.split('/').pop();
    if (this.options.monitor && canMonitor && !this.monitorRefused) {
      await this.startMonitor(bus);
      this.handlers.log(`bluetooth: registered an advertisement monitor on ${name}`);
    } else {
      this.mode = 'scan';
      await this.startDiscovery();
      if (this.options.rescanMs > 0) this.rescan = setInterval(() => void this.restartScan(), this.options.rescanMs);
      this.handlers.log(
        `bluetooth: listening on ${name} by scanning` +
          (this.options.rescanMs > 0 ? `, restarted every ${this.options.rescanMs / 1000} s` : ''),
      );
      if (!this.fallbackExplained && this.options.monitor) {
        this.fallbackExplained = true;
        this.handlers.log(
          canMonitor
            ? 'bluetooth: the advertisement monitor was not accepted, so readings sent more often than every few seconds will be missed'
            : 'bluetooth: advertisement monitoring is not available (set "Experimental = true" in /etc/bluetooth/main.conf and restart bluetooth to get it); readings sent more often than every few seconds will be missed',
        );
      }
    }
    this.check = setInterval(() => void this.stillListening(), CHECK_MS);
  }

  private async addMatch(rule: string): Promise<void> {
    await this.bus!.call(
      new dbus.Message({
        destination: 'org.freedesktop.DBus',
        path: '/org/freedesktop/DBus',
        interface: 'org.freedesktop.DBus',
        member: 'AddMatch',
        signature: 's',
        body: [rule],
      }),
    );
  }

  private async adapterCall(iface: string, member: string, signature = '', body: unknown[] = []): Promise<dbus.Message | null> {
    return this.bus!.call(
      new dbus.Message({ destination: BLUEZ, path: this.adapterPath!, interface: iface, member, signature, body }),
    );
  }

  // --------------------------------------------------------------- monitor

  private async startMonitor(bus: dbus.MessageBus): Promise<void> {
    this.mode = 'monitor';
    this.monitorActive = false;
    bus.export(APP_PATH, new MonitorRoot());
    bus.export(
      MONITOR_PATH,
      new MonitorObject({
        activated: () => {
          this.monitorActive = true;
          if (this.activation) clearTimeout(this.activation);
          this.activation = null;
          this.handlers.log('bluetooth: monitor active; every broadcast is passed on');
        },
        released: () => {
          if (this.monitorActive) {
            // It was working and BlueZ withdrew it (the service is stopping, say).
            this.lost('the advertisement monitor was released', QUICK_RETRY_MS);
          } else {
            this.refuseMonitor('BlueZ released the advertisement monitor without activating it');
          }
        },
      }),
    );
    await this.adapterCall(MONITOR_MANAGER, 'RegisterMonitor', 'o', [APP_PATH]);
    this.activation = setTimeout(() => {
      this.activation = null;
      if (!this.monitorActive) this.refuseMonitor('BlueZ did not activate the advertisement monitor');
    }, ACTIVATE_MS);
  }

  /** Gives up on monitoring for the life of this process and reconnects by scanning. */
  private refuseMonitor(reason: string): void {
    this.monitorRefused = true;
    this.lost(`${reason}; falling back to scanning`);
  }

  // ------------------------------------------------------------------ scan

  private async startDiscovery(): Promise<void> {
    // Low-energy devices only, and report every advertisement the controller
    // lets through rather than only the first from each device.
    await this.adapterCall(ADAPTER, 'SetDiscoveryFilter', 'a{sv}', [
      { Transport: new dbus.Variant('s', 'le'), DuplicateData: new dbus.Variant('b', true) },
    ]);
    try {
      await this.adapterCall(ADAPTER, 'StartDiscovery');
    } catch (error) {
      // Our own earlier request is still in force: nothing to do.
      if (!/InProgress/.test(String((error as { type?: string }).type ?? error))) throw error;
    }
  }

  /** Stops and starts the scan, which makes the controller forget which addresses it has reported. */
  private async restartScan(): Promise<void> {
    if (this.rescanning || !this.bus || !this.adapterPath) return;
    this.rescanning = true;
    try {
      try {
        await this.adapterCall(ADAPTER, 'StopDiscovery');
      } catch {
        // Not scanning (adapter was switched off and on, say): starting is what matters.
      }
      await this.startDiscovery();
    } catch {
      // Left for stillListening(), which reports and reconnects if it persists.
    } finally {
      this.rescanning = false;
    }
  }

  /** Once a minute: is BlueZ still there and still doing what we asked? */
  private async stillListening(): Promise<void> {
    if (!this.bus || !this.adapterPath || this.rescanning) return;
    try {
      const get = async (iface: string, property: string): Promise<unknown> => {
        const reply = await this.adapterCall('org.freedesktop.DBus.Properties', 'Get', 'ss', [iface, property]);
        return (reply?.body[0] as Variant | undefined)?.value;
      };
      if (this.mode === 'monitor') {
        // Fails if the adapter or the monitor interface has gone.
        await get(MONITOR_MANAGER, 'SupportedMonitorTypes');
      } else if ((await get(ADAPTER, 'Discovering')) !== true) {
        // BlueZ ends a scan when the adapter is switched off and on.
        await this.startDiscovery();
        this.handlers.log('bluetooth: scan had stopped; started it again');
      }
    } catch (error) {
      this.lost(`adapter check failed: ${(error as Error).message}`);
    }
  }

  // --------------------------------------------------------------- readings

  private onMessage(message: dbus.Message): void {
    if (message.type !== dbus.MessageType.SIGNAL || !message.path) return;
    if (message.member === 'PropertiesChanged' && message.body[0] === DEVICE) {
      this.onDevice(message.path, message.body[1] as Properties);
    } else if (message.member === 'InterfacesAdded') {
      const [path, interfaces] = message.body as [string, Record<string, Properties>];
      if (this.adapterPath && path.startsWith(`${this.adapterPath}/`) && interfaces[DEVICE]) {
        this.onDevice(path, interfaces[DEVICE]);
      }
    } else if (message.member === 'NameOwnerChanged' && message.body[0] === BLUEZ) {
      this.lost('the Bluetooth service restarted', QUICK_RETRY_MS);
    }
  }

  private noteName(path: string, properties: Properties): Device {
    let device = this.devices.get(path);
    if (!device) {
      device = { name: null, rssi: null, reportedName: null, history: null, advert: null, filler: new GapFiller(), reportedPeriodMs: null };
      this.devices.set(path, device);
    }
    if (typeof properties.Name?.value === 'string') device.name = properties.Name.value;
    const rssi = usableRssi(properties.RSSI?.value);
    if (rssi !== null) device.rssi = rssi;
    return device;
  }

  private onDevice(path: string, properties: Properties): void {
    const device = this.noteName(path, properties);
    // BlueZ reports the properties that changed. The two that matter usually
    // change together, but either can arrive without the other.
    const history = properties.ManufacturerData ? historyFrom(properties.ManufacturerData.value) : undefined;
    if (history !== undefined) device.history = history;
    const serviceData = properties.ServiceData?.value as Record<string, Variant> | undefined;
    const bytes = serviceData?.[BTHOME_UUID]?.value;
    const heard = bytes instanceof Uint8Array ? parseTempSenseAdvert(bytes) : null;
    if (heard) device.advert = heard;
    // A history element on its own is only of use if it belongs to the reading heard last.
    else if (!history || history.seq !== device.advert?.packetId) return;
    const advert = device.advert;
    const sensorId = addressFromPath(path);
    if (!advert || !sensorId) return;

    if (device.name && device.name !== device.reportedName) {
      device.reportedName = device.name;
      this.handlers.info({ sensorId, name: device.name });
    }
    for (const reading of device.filler.advert(advert, device.history, this.now())) {
      this.handlers.reading({
        sensorId,
        seq: reading.seq,
        objectC: reading.objectC,
        ambientC: reading.ambientC,
        source: 'ble',
        rssi: reading.filled ? null : device.rssi,
        time: reading.time,
        ...(reading.filled ? { filled: true } : {}),
      });
    }
    const periodMs = device.filler.periodMs;
    if (periodMs !== null && periodMs !== device.reportedPeriodMs) {
      device.reportedPeriodMs = periodMs;
      this.handlers.info({ sensorId, periodMs });
    }
  }

  // ------------------------------------------------------------ connection

  private lost(reason: string, retryMs = RETRY_MS): void {
    if (this.stopped || this.retry) return;
    this.handlers.log(`bluetooth: ${reason}; reconnecting in ${retryMs / 1000} s`);
    // Hold the retry slot at once, so a second report while disconnecting is ignored.
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.connect();
    }, retryMs);
    void this.disconnect(false);
  }

  private async disconnect(tidy: boolean): Promise<void> {
    if (this.check) clearInterval(this.check);
    if (this.rescan) clearInterval(this.rescan);
    if (this.activation) clearTimeout(this.activation);
    this.check = null;
    this.rescan = null;
    this.activation = null;
    const bus = this.bus;
    const mode = this.mode;
    this.bus = null;
    this.mode = null;
    this.monitorActive = false;
    this.devices.clear();
    if (!bus) return;
    bus.removeAllListeners('message');
    if (tidy && this.adapterPath) {
      // BlueZ drops our monitor or scan anyway when we leave the bus; asking
      // first just makes it immediate.
      try {
        const call = (iface: string, member: string, signature = '', body: unknown[] = []): Promise<unknown> =>
          bus.call(new dbus.Message({ destination: BLUEZ, path: this.adapterPath!, interface: iface, member, signature, body }));
        if (mode === 'monitor') await call(MONITOR_MANAGER, 'UnregisterMonitor', 'o', [APP_PATH]);
        else if (mode === 'scan') await call(ADAPTER, 'StopDiscovery');
      } catch {
        // Nothing to tidy.
      }
    }
    // Leave an error listener in place: a late socket error must not crash the hub.
    bus.removeAllListeners('error');
    bus.on('error', () => {});
    try {
      bus.disconnect();
    } catch {
      // Already closed.
    }
  }
}
