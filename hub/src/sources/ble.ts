// Listens for temp-sense Bluetooth advertisements through BlueZ, the Linux
// Bluetooth service, over D-Bus. Needs no root and no special capabilities:
// any user who may talk to BlueZ (a desktop login, or a member of the
// `bluetooth` group) can run it.
//
// BlueZ does the scanning. For every device it hears it keeps an object such
// as /org/bluez/hci0/dev_DF_97_10_AE_5E_42 and announces changes to the
// object's properties. The BTHome payload is the ServiceData property.
//
// Why the scan is restarted every few seconds: during a scan the Bluetooth
// controller reports each address once and then filters its later
// advertisements, even when their contents have changed. BlueZ runs scans of
// about 10 s back to back, so left alone it delivers one advertisement per
// sensor per ~10.5 s (measured on BlueZ 5.85: with a sensor sampling every 5 s
// the hub stored exactly every second sample). Stopping and starting the scan
// clears the controller's filter, so restarting more often than the sensor
// samples catches every sample. BlueZ's advertisement-monitor interface would
// do this without the restarts, but it only exists when bluetoothd runs with
// experimental features on.

import dbus from 'dbus-next';
import { BTHOME_UUID, parseTempSenseAdvert } from '../bthome.js';
import type { ReadingSource, SourceHandlers } from '../types.js';

type Variant = { signature: string; value: unknown };
type Properties = Record<string, Variant>;

const BLUEZ = 'org.bluez';
const DEVICE = 'org.bluez.Device1';
const ADAPTER = 'org.bluez.Adapter1';
const RETRY_MS = 10_000;
const CHECK_MS = 60_000;
/** Default time between scan restarts. Must be shorter than the sensor's sample period. */
export const DEFAULT_RESCAN_MS = 2_500;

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

interface Device {
  name: string | null;
  rssi: number | null;
  /** The name last passed to handlers.info, so it is only reported when it changes. */
  reportedName: string | null;
}

export class BleSource implements ReadingSource {
  private bus: dbus.MessageBus | null = null;
  private adapterPath: string | null = null;
  private readonly devices = new Map<string, Device>();
  private retry: NodeJS.Timeout | null = null;
  private check: NodeJS.Timeout | null = null;
  private rescan: NodeJS.Timeout | null = null;
  private rescanning = false;
  private stopped = false;

  constructor(
    private readonly handlers: SourceHandlers,
    /** Adapter name such as "hci0", or null for the first one BlueZ lists. */
    private readonly adapter: string | null,
    /** Milliseconds between scan restarts; 0 leaves the scan alone. */
    private readonly rescanMs: number = DEFAULT_RESCAN_MS,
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
      if (!this.stopped) this.retry = setTimeout(() => void this.connect(), RETRY_MS);
    }
  }

  private async open(): Promise<void> {
    const bus = dbus.systemBus();
    this.bus = bus;
    // A closed connection shows up either here or as a failed call in
    // ensureDiscovering(), at most CHECK_MS later.
    bus.on('error', (error: Error) => this.lost(`bus error: ${error.message}`));

    const root = await bus.getProxyObject(BLUEZ, '/');
    const manager = root.getInterface('org.freedesktop.DBus.ObjectManager');
    const objects = (await manager.GetManagedObjects!()) as Record<string, Record<string, Properties>>;

    const adapters = Object.keys(objects).filter((path) => objects[path]![ADAPTER]).sort();
    const adapterPath = this.adapter ? adapters.find((path) => path.endsWith(`/${this.adapter}`)) : adapters[0];
    if (!adapterPath) {
      throw new Error(this.adapter ? `no Bluetooth adapter named ${this.adapter}` : 'no Bluetooth adapter found');
    }
    this.adapterPath = adapterPath;
    if (objects[adapterPath]![ADAPTER]!.Powered?.value !== true) {
      throw new Error(`adapter ${adapterPath.split('/').pop()} is switched off`);
    }

    // Subscribe before starting the scan so nothing is missed.
    bus.on('message', (message: dbus.Message) => this.onMessage(message));
    await this.addMatch(
      `type='signal',sender='${BLUEZ}',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',path_namespace='${adapterPath}'`,
    );
    await this.addMatch(
      `type='signal',sender='${BLUEZ}',interface='org.freedesktop.DBus.ObjectManager',member='InterfacesAdded'`,
    );

    // Devices BlueZ already knows about (from an earlier scan) still need their names.
    for (const [path, interfaces] of Object.entries(objects)) {
      if (path.startsWith(`${adapterPath}/`) && interfaces[DEVICE]) this.noteName(path, interfaces[DEVICE]);
    }

    await this.startDiscovery();
    this.check = setInterval(() => void this.ensureDiscovering(), CHECK_MS);
    if (this.rescanMs > 0) this.rescan = setInterval(() => void this.restartScan(), this.rescanMs);
    this.handlers.log(`bluetooth: listening on ${adapterPath.split('/').pop()}`);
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

  private async adapterCall(member: string, signature = '', body: unknown[] = []): Promise<void> {
    await this.bus!.call(
      new dbus.Message({ destination: BLUEZ, path: this.adapterPath!, interface: ADAPTER, member, signature, body }),
    );
  }

  private async startDiscovery(): Promise<void> {
    // Low-energy devices only, and report every advertisement rather than
    // only the first from each device.
    await this.adapterCall('SetDiscoveryFilter', 'a{sv}', [
      { Transport: new dbus.Variant('s', 'le'), DuplicateData: new dbus.Variant('b', true) },
    ]);
    try {
      await this.adapterCall('StartDiscovery');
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
        await this.adapterCall('StopDiscovery');
      } catch {
        // Not scanning (adapter was switched off and on, say): starting is what matters.
      }
      await this.startDiscovery();
    } catch {
      // Left for ensureDiscovering(), which reports and reconnects if it persists.
    } finally {
      this.rescanning = false;
    }
  }

  /** BlueZ ends a scan when the adapter is switched off and on. Start it again. */
  private async ensureDiscovering(): Promise<void> {
    if (!this.bus || !this.adapterPath || this.rescanning) return;
    try {
      const reply = await this.bus.call(
        new dbus.Message({
          destination: BLUEZ,
          path: this.adapterPath,
          interface: 'org.freedesktop.DBus.Properties',
          member: 'Get',
          signature: 'ss',
          body: [ADAPTER, 'Discovering'],
        }),
      );
      const discovering = (reply?.body[0] as Variant | undefined)?.value === true;
      if (!discovering) {
        await this.startDiscovery();
        this.handlers.log('bluetooth: scan had stopped; started it again');
      }
    } catch (error) {
      this.lost(`adapter check failed: ${(error as Error).message}`);
    }
  }

  private onMessage(message: dbus.Message): void {
    if (message.type !== dbus.MessageType.SIGNAL || !message.path) return;
    if (message.member === 'PropertiesChanged' && message.body[0] === DEVICE) {
      this.onDevice(message.path, message.body[1] as Properties);
    } else if (message.member === 'InterfacesAdded') {
      const [path, interfaces] = message.body as [string, Record<string, Properties>];
      if (this.adapterPath && path.startsWith(`${this.adapterPath}/`) && interfaces[DEVICE]) {
        this.onDevice(path, interfaces[DEVICE]);
      }
    }
  }

  private noteName(path: string, properties: Properties): Device {
    let device = this.devices.get(path);
    if (!device) {
      device = { name: null, rssi: null, reportedName: null };
      this.devices.set(path, device);
    }
    if (typeof properties.Name?.value === 'string') device.name = properties.Name.value;
    const rssi = usableRssi(properties.RSSI?.value);
    if (rssi !== null) device.rssi = rssi;
    return device;
  }

  private onDevice(path: string, properties: Properties): void {
    const device = this.noteName(path, properties);
    const serviceData = properties.ServiceData?.value as Record<string, Variant> | undefined;
    const bytes = serviceData?.[BTHOME_UUID]?.value;
    if (!(bytes instanceof Uint8Array)) return;
    const advert = parseTempSenseAdvert(bytes);
    const sensorId = addressFromPath(path);
    if (!advert || !sensorId) return;

    if (device.name && device.name !== device.reportedName) {
      device.reportedName = device.name;
      this.handlers.info({ sensorId, name: device.name });
    }
    this.handlers.reading({
      sensorId,
      seq: advert.packetId,
      objectC: advert.objectC,
      ambientC: advert.ambientC,
      source: 'ble',
      rssi: device.rssi,
      time: this.now(),
    });
  }

  private lost(reason: string): void {
    if (this.stopped || this.retry) return;
    this.handlers.log(`bluetooth: ${reason}; reconnecting in ${RETRY_MS / 1000} s`);
    void this.disconnect(false).then(() => {
      if (!this.stopped) {
        this.retry = setTimeout(() => {
          this.retry = null;
          void this.connect();
        }, RETRY_MS);
      }
    });
  }

  private async disconnect(stopScan: boolean): Promise<void> {
    if (this.check) clearInterval(this.check);
    if (this.rescan) clearInterval(this.rescan);
    this.check = null;
    this.rescan = null;
    const bus = this.bus;
    this.bus = null;
    this.devices.clear();
    if (!bus) return;
    bus.removeAllListeners('message');
    if (stopScan && this.adapterPath) {
      try {
        await bus.call(
          new dbus.Message({ destination: BLUEZ, path: this.adapterPath, interface: ADAPTER, member: 'StopDiscovery' }),
        );
      } catch {
        // BlueZ ends our scan anyway when we leave the bus.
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
