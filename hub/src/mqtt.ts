// Optional: republishes readings to an MQTT broker, with Home Assistant
// discovery, so that anything that speaks MQTT can use the sensor without
// knowing about this hub's HTTP API.
//
// Topics, with the default prefix "temp-sense" and a sensor DF:97:10:AE:5E:42:
//
//   temp-sense/hub/status                  "online" / "offline" (retained, last will)
//   temp-sense/df9710ae5e42/state          {"object_c":24.3,"ambient_c":25.8,...}
//   temp-sense/df9710ae5e42/availability   "online" / "offline" (retained)
//   homeassistant/sensor/temp_sense_df9710ae5e42/<measurement>/config   (retained)

import mqtt, { type MqttClient } from 'mqtt';
import type { Ingest, SensorState } from './ingest.js';
import type { Reading } from './types.js';

export interface MqttOptions {
  url: string;
  prefix: string;
  discoveryPrefix: string;
  log: (message: string) => void;
  /** How often to re-check whether sensors have gone quiet. */
  availabilityCheckMs?: number;
}

const slug = (sensorId: string): string => sensorId.replaceAll(':', '').toLowerCase();

interface Measurement {
  key: string;
  name: string;
  field: string;
  deviceClass: string;
  unit: string;
  diagnostic?: boolean;
}

const MEASUREMENTS: Measurement[] = [
  { key: 'object', name: 'Object temperature', field: 'object_c', deviceClass: 'temperature', unit: '°C' },
  { key: 'ambient', name: 'Ambient temperature', field: 'ambient_c', deviceClass: 'temperature', unit: '°C' },
  { key: 'rssi', name: 'Signal strength', field: 'rssi', deviceClass: 'signal_strength', unit: 'dBm', diagnostic: true },
];

export class MqttBridge {
  private client: MqttClient | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Sensors whose discovery config has been sent on this connection. */
  private readonly announced = new Set<string>();
  private readonly availability = new Map<string, boolean>();
  private readonly onReading = (reading: Reading): void => {
    // A reading recovered from a later broadcast is already seconds old, and
    // MQTT carries the present state, so only readings heard in their own time go out.
    if (!reading.filled) this.publishReading(reading);
  };

  constructor(
    private readonly ingest: Ingest,
    private readonly options: MqttOptions,
  ) {}

  start(): void {
    const statusTopic = `${this.options.prefix}/hub/status`;
    const client = mqtt.connect(this.options.url, {
      will: { topic: statusTopic, payload: 'offline', retain: true, qos: 1 },
      reconnectPeriod: 5000,
    });
    this.client = client;
    client.on('connect', () => {
      this.options.log('mqtt: connected');
      this.announced.clear();
      this.availability.clear();
      client.publish(statusTopic, 'online', { retain: true, qos: 1 });
      for (const sensor of this.ingest.sensors()) this.announce(sensor);
      this.checkAvailability();
    });
    client.on('error', (error) => this.options.log(`mqtt: ${error.message}`));
    client.on('close', () => this.options.log('mqtt: disconnected; will retry'));
    this.ingest.on('reading', this.onReading);
    this.timer = setInterval(() => this.checkAvailability(), this.options.availabilityCheckMs ?? 10_000);
  }

  async stop(): Promise<void> {
    this.ingest.off('reading', this.onReading);
    if (this.timer) clearInterval(this.timer);
    const client = this.client;
    this.client = null;
    if (!client) return;
    if (client.connected) {
      for (const [sensorId] of this.availability) {
        client.publish(`${this.options.prefix}/${slug(sensorId)}/availability`, 'offline', { retain: true });
      }
      client.publish(`${this.options.prefix}/hub/status`, 'offline', { retain: true, qos: 1 });
    }
    await client.endAsync();
  }

  private announce(sensor: SensorState): void {
    const client = this.client;
    if (!client?.connected || this.announced.has(sensor.id)) return;
    this.announced.add(sensor.id);
    const id = slug(sensor.id);
    const base = `${this.options.prefix}/${id}`;
    for (const m of MEASUREMENTS) {
      const config = {
        name: m.name,
        unique_id: `temp_sense_${id}_${m.key}`,
        state_topic: `${base}/state`,
        value_template: `{{ value_json.${m.field} }}`,
        device_class: m.deviceClass,
        state_class: 'measurement',
        unit_of_measurement: m.unit,
        ...(m.diagnostic ? { entity_category: 'diagnostic' } : {}),
        // Unavailable if either the sensor has gone quiet or the hub has died.
        availability: [{ topic: `${base}/availability` }, { topic: `${this.options.prefix}/hub/status` }],
        availability_mode: 'all',
        device: {
          identifiers: [`temp_sense_${id}`],
          name: sensor.name ?? `temp-sense ${id}`,
          manufacturer: 'temp-sense',
          model: 'XIAO nRF52840 + MLX90614',
          ...(sensor.firmware ? { sw_version: sensor.firmware } : {}),
        },
      };
      client.publish(`${this.options.discoveryPrefix}/sensor/temp_sense_${id}/${m.key}/config`, JSON.stringify(config), {
        retain: true,
        qos: 1,
      });
    }
  }

  private publishReading(reading: Reading): void {
    const client = this.client;
    if (!client?.connected) return;
    const sensor = this.ingest.sensor(reading.sensorId);
    if (sensor) this.announce(sensor);
    this.setAvailability(reading.sensorId, true);
    client.publish(
      `${this.options.prefix}/${slug(reading.sensorId)}/state`,
      JSON.stringify({
        object_c: reading.objectC,
        ambient_c: reading.ambientC,
        rssi: sensor?.rssi ?? null,
        seq: reading.seq,
        source: reading.source,
        time: new Date(reading.time).toISOString(),
      }),
    );
  }

  private setAvailability(sensorId: string, online: boolean): void {
    if (this.availability.get(sensorId) === online) return;
    this.availability.set(sensorId, online);
    this.client?.publish(`${this.options.prefix}/${slug(sensorId)}/availability`, online ? 'online' : 'offline', {
      retain: true,
      qos: 1,
    });
  }

  private checkAvailability(): void {
    if (!this.client?.connected) return;
    for (const sensor of this.ingest.sensors()) {
      this.announce(sensor);
      this.setAvailability(sensor.id, this.ingest.isOnline(sensor));
    }
  }
}
