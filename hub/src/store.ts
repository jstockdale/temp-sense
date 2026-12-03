// History on disk, in one SQLite file.
//
// Every accepted reading goes into `readings`, and is also folded into a
// one-row-per-minute summary in `minutes`. Individual readings are dropped
// after a while (30 days by default); the per-minute summaries are kept for
// good, at about half a million small rows per sensor per year.

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Reading } from './types.js';

export interface StoredSensor {
  id: string;
  name: string | null;
  firstSeen: number;
  lastSeen: number;
}

/** What the user has told the hub about a sensor, and what its mode has learned. */
export interface SensorSettings {
  /** A name chosen on the page; overrides the name the sensor broadcasts. */
  name: string | null;
  /** Where it is, in the user's words: "Kitchen, above the stove". */
  location: string | null;
  /** What it is pointed at: "Gas kettle". */
  watching: string | null;
  /** Id of the active mode, or null for plain temperature. */
  mode: string | null;
  /** Per-mode options, keyed by mode id. */
  modeConfig: Record<string, unknown>;
  /** Per-mode learned values, keyed by mode id. */
  calibration: Record<string, unknown>;
}

export const DEFAULT_SETTINGS: SensorSettings = {
  name: null, location: null, watching: null, mode: null, modeConfig: {}, calibration: {},
};

/** Something that happened at a sensor: detected by a mode, or done by a person on the page. */
export interface StoredEvent {
  sensorId: string;
  time: number;
  type: string;
  /** True when a person caused it (a button on the page), false when a mode detected it. */
  manual: boolean;
  detail: Record<string, unknown>;
}

/** Columns of equal length: one entry per time bucket that holds data. */
export interface History {
  /** Width of each bucket in milliseconds. */
  bucketMs: number;
  /** 'readings' when built from individual readings, 'minutes' from summaries. */
  resolution: 'readings' | 'minutes';
  /** Start of each bucket, milliseconds since the Unix epoch. */
  time: number[];
  /** Number of readings in each bucket. */
  count: number[];
  object: { mean: number[]; min: number[]; max: number[] };
  ambient: { mean: number[]; min: number[]; max: number[] };
}

const MINUTE = 60_000;

// Bucket widths the history endpoint may pick, so that bucket edges fall on
// round clock times.
const BUCKET_STEPS = [
  1_000, 2_000, 5_000, 10_000, 15_000, 30_000,
  MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE,
  60 * MINUTE, 2 * 60 * MINUTE, 3 * 60 * MINUTE, 6 * 60 * MINUTE, 12 * 60 * MINUTE, 24 * 60 * MINUTE,
];

/** The smallest allowed bucket that covers the span in at most `maxPoints` buckets. */
export function chooseBucket(spanMs: number, maxPoints: number): number {
  const wanted = spanMs / Math.max(1, maxPoints);
  return BUCKET_STEPS.find((step) => step >= wanted) ?? BUCKET_STEPS[BUCKET_STEPS.length - 1]!;
}

interface BucketRow {
  t: number;
  n: number;
  o_mean: number;
  o_min: number;
  o_max: number;
  a_mean: number;
  a_min: number;
  a_max: number;
}

export class Store {
  private readonly db: Database.Database;
  private readonly rawRetentionMs: number;

  constructor(file: string, rawRetentionDays: number) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.rawRetentionMs = rawRetentionDays * 24 * 60 * MINUTE;
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sensors (
        id         TEXT PRIMARY KEY,
        name       TEXT,
        first_seen INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS readings (
        sensor_id TEXT    NOT NULL,
        time      INTEGER NOT NULL,
        object_c  REAL    NOT NULL,
        ambient_c REAL    NOT NULL,
        seq       INTEGER NOT NULL,
        source    TEXT    NOT NULL,
        rssi      INTEGER
      );
      CREATE INDEX IF NOT EXISTS readings_by_sensor_time ON readings (sensor_id, time);
      CREATE TABLE IF NOT EXISTS minutes (
        sensor_id   TEXT    NOT NULL,
        time        INTEGER NOT NULL,
        n           INTEGER NOT NULL,
        object_sum  REAL    NOT NULL,
        object_min  REAL    NOT NULL,
        object_max  REAL    NOT NULL,
        ambient_sum REAL    NOT NULL,
        ambient_min REAL    NOT NULL,
        ambient_max REAL    NOT NULL,
        PRIMARY KEY (sensor_id, time)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sensor_settings (
        sensor_id TEXT PRIMARY KEY,
        settings  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        sensor_id TEXT    NOT NULL,
        time      INTEGER NOT NULL,
        type      TEXT    NOT NULL,
        manual    INTEGER NOT NULL,
        detail    TEXT    NOT NULL,
        PRIMARY KEY (sensor_id, time, type)
      ) WITHOUT ROWID;
    `);
  }

  close(): void {
    this.db.close();
  }

  /** Records a reading and updates its minute summary and the sensor's last-seen time. */
  insert(reading: Reading): void {
    this.insertAll([reading]);
  }

  insertAll(readings: Reading[]): void {
    const sensor = this.db.prepare(`
      INSERT INTO sensors (id, first_seen, last_seen) VALUES (@sensorId, @time, @time)
      ON CONFLICT (id) DO UPDATE SET last_seen = max(last_seen, excluded.last_seen),
                                     first_seen = min(first_seen, excluded.first_seen)`);
    const raw = this.db.prepare(`
      INSERT INTO readings (sensor_id, time, object_c, ambient_c, seq, source, rssi)
      VALUES (@sensorId, @time, @objectC, @ambientC, @seq, @source, @rssi)`);
    const minute = this.db.prepare(`
      INSERT INTO minutes (sensor_id, time, n, object_sum, object_min, object_max,
                           ambient_sum, ambient_min, ambient_max)
      VALUES (@sensorId, @minute, 1, @objectC, @objectC, @objectC, @ambientC, @ambientC, @ambientC)
      ON CONFLICT (sensor_id, time) DO UPDATE SET
        n = n + 1,
        object_sum  = object_sum + excluded.object_sum,
        object_min  = min(object_min, excluded.object_min),
        object_max  = max(object_max, excluded.object_max),
        ambient_sum = ambient_sum + excluded.ambient_sum,
        ambient_min = min(ambient_min, excluded.ambient_min),
        ambient_max = max(ambient_max, excluded.ambient_max)`);
    this.db.transaction((rows: Reading[]) => {
      for (const r of rows) {
        sensor.run(r);
        raw.run(r);
        minute.run({ ...r, minute: Math.floor(r.time / MINUTE) * MINUTE });
      }
    })(readings);
  }

  setSensorName(id: string, name: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO sensors (id, name, first_seen, last_seen) VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name`,
      )
      .run(id, name, now, now);
  }

  sensors(): StoredSensor[] {
    return this.db
      .prepare(`SELECT id, name, first_seen AS firstSeen, last_seen AS lastSeen FROM sensors ORDER BY first_seen`)
      .all() as StoredSensor[];
  }

  latest(sensorId: string): Reading | null {
    const row = this.db
      .prepare(
        `SELECT sensor_id AS sensorId, time, object_c AS objectC, ambient_c AS ambientC, seq, source, rssi
         FROM readings WHERE sensor_id = ? ORDER BY time DESC LIMIT 1`,
      )
      .get(sensorId) as Reading | undefined;
    return row ?? null;
  }

  /** The individual readings taken at or after `from`, oldest first. */
  since(sensorId: string, from: number): Reading[] {
    return this.db
      .prepare(
        `SELECT sensor_id AS sensorId, time, object_c AS objectC, ambient_c AS ambientC, seq, source, rssi
         FROM readings WHERE sensor_id = ? AND time >= ? ORDER BY time`,
      )
      .all(sensorId, from) as Reading[];
  }

  /**
   * Readings from `from` (inclusive) to `to` (exclusive), averaged into at most
   * about `maxPoints` buckets. Buckets with no readings are left out, so a gap
   * in `time` wider than `bucketMs` is a real gap in the data.
   */
  history(sensorId: string, from: number, to: number, maxPoints: number, now = Date.now()): History {
    let bucketMs = chooseBucket(to - from, maxPoints);
    // Individual readings only exist back to the retention limit. A request
    // reaching past it has to be answered from the minute summaries.
    const rawAvailable = from >= now - this.rawRetentionMs;
    const useRaw = bucketMs < MINUTE && rawAvailable;
    if (!useRaw && bucketMs < MINUTE) bucketMs = MINUTE;

    // The CASTs matter: better-sqlite3 hands every JavaScript number to SQLite
    // as a float, and float division would not round down to the bucket start.
    const sql = useRaw
      ? `SELECT (time / CAST(@bucket AS INTEGER)) * CAST(@bucket AS INTEGER) AS t, count(*) AS n,
                avg(object_c) AS o_mean, min(object_c) AS o_min, max(object_c) AS o_max,
                avg(ambient_c) AS a_mean, min(ambient_c) AS a_min, max(ambient_c) AS a_max
         FROM readings WHERE sensor_id = @id AND time >= @from AND time < @to
         GROUP BY t ORDER BY t`
      : `SELECT (time / CAST(@bucket AS INTEGER)) * CAST(@bucket AS INTEGER) AS t, sum(n) AS n,
                sum(object_sum) / sum(n) AS o_mean, min(object_min) AS o_min, max(object_max) AS o_max,
                sum(ambient_sum) / sum(n) AS a_mean, min(ambient_min) AS a_min, max(ambient_max) AS a_max
         FROM minutes WHERE sensor_id = @id AND time >= @from AND time < @to
         GROUP BY t ORDER BY t`;
    // The minutes table is keyed by the start of each minute, so widen `from`
    // down to a minute edge or the first partial minute would be missed.
    const rows = this.db.prepare(sql).all({
      id: sensorId,
      bucket: bucketMs,
      from: useRaw ? from : Math.floor(from / MINUTE) * MINUTE,
      to,
    }) as BucketRow[];

    const history: History = {
      bucketMs,
      resolution: useRaw ? 'readings' : 'minutes',
      time: [],
      count: [],
      object: { mean: [], min: [], max: [] },
      ambient: { mean: [], min: [], max: [] },
    };
    for (const row of rows) {
      history.time.push(row.t);
      history.count.push(row.n);
      history.object.mean.push(row.o_mean);
      history.object.min.push(row.o_min);
      history.object.max.push(row.o_max);
      history.ambient.mean.push(row.a_mean);
      history.ambient.min.push(row.a_min);
      history.ambient.max.push(row.a_max);
    }
    return history;
  }

  /** Individual readings in a time range, oldest first, for export. */
  *readings(sensorId: string, from: number, to: number): IterableIterator<Reading> {
    const statement = this.db.prepare(
      `SELECT sensor_id AS sensorId, time, object_c AS objectC, ambient_c AS ambientC, seq, source, rssi
       FROM readings WHERE sensor_id = ? AND time >= ? AND time < ? ORDER BY time`,
    );
    yield* statement.iterate(sensorId, from, to) as IterableIterator<Reading>;
  }

  settings(sensorId: string): SensorSettings {
    const row = this.db.prepare(`SELECT settings FROM sensor_settings WHERE sensor_id = ?`).get(sensorId) as
      | { settings: string }
      | undefined;
    if (!row) return structuredClone(DEFAULT_SETTINGS);
    return { ...structuredClone(DEFAULT_SETTINGS), ...(JSON.parse(row.settings) as Partial<SensorSettings>) };
  }

  saveSettings(sensorId: string, settings: SensorSettings): void {
    this.db
      .prepare(
        `INSERT INTO sensor_settings (sensor_id, settings) VALUES (?, ?)
         ON CONFLICT (sensor_id) DO UPDATE SET settings = excluded.settings`,
      )
      .run(sensorId, JSON.stringify(settings));
  }

  /** Records events. One already stored with the same sensor, time and type is left as it is. */
  addEvents(events: StoredEvent[]): void {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO events (sensor_id, time, type, manual, detail) VALUES (?, ?, ?, ?, ?)`,
    );
    this.db.transaction((rows: StoredEvent[]) => {
      for (const e of rows) insert.run(e.sensorId, Math.round(e.time), e.type, e.manual ? 1 : 0, JSON.stringify(e.detail));
    })(events);
  }

  /** Events from `from` (inclusive) to `to` (exclusive), oldest first. */
  events(sensorId: string, from: number, to: number, only?: 'manual' | 'detected'): StoredEvent[] {
    const filter = only === 'manual' ? 'AND manual = 1' : only === 'detected' ? 'AND manual = 0' : '';
    const rows = this.db
      .prepare(
        `SELECT sensor_id AS sensorId, time, type, manual, detail FROM events
         WHERE sensor_id = ? AND time >= ? AND time < ? ${filter} ORDER BY time, type`,
      )
      .all(sensorId, from, to) as { sensorId: string; time: number; type: string; manual: number; detail: string }[];
    return rows.map((row) => ({
      sensorId: row.sensorId,
      time: row.time,
      type: row.type,
      manual: row.manual === 1,
      detail: JSON.parse(row.detail) as Record<string, unknown>,
    }));
  }

  /** Removes detected (not manual) events in a time range, before a mode re-reads that stretch of history. */
  deleteDetectedEvents(sensorId: string, from: number, to: number): void {
    this.db.prepare(`DELETE FROM events WHERE sensor_id = ? AND manual = 0 AND time >= ? AND time < ?`).run(sensorId, from, to);
  }

  /** Drops individual readings past the retention limit. Returns how many went. */
  prune(now = Date.now()): number {
    if (this.rawRetentionMs <= 0) return 0;
    return this.db.prepare(`DELETE FROM readings WHERE time < ?`).run(now - this.rawRetentionMs).changes;
  }
}
