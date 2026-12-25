// Live & rolling metrics monitor backed by a minimal SQLite port (shared by Bun and Cloudflare DO).
// Zero PII: tracks only counts, room kinds, timings, and short reason tags.

import { relayByteBudgets, type MonitorSettings } from './config';
import type { RelayTicket } from './access';
import type { Counts, MonitorEvent, MonitorEventKind, RoomReport } from './events';
import type { RelayScope } from './protocol';

export interface Sql {
  exec(sql: string, ...params: (string | number | null)[]): Record<string, unknown>[];
}

export type Range = 'day' | '7d' | '30d';

export type Totals = Record<string, number>;

export interface RelayUsage {
  readonly apiVersion: RelayScope['apiVersion'] | 'legacy';
  readonly gameId: string | null;
  readonly requests: number;
  readonly bytes: number;
}

export interface Summary {
  readonly range: Range;
  readonly from: number;
  readonly to: number;
  readonly totals: Totals;
  readonly relayUsage: readonly RelayUsage[];
  readonly series: readonly { readonly at: number; readonly totals: Totals }[];
}

export interface Live {
  readonly at: number;
  readonly rooms: number;
  readonly memoryCardRooms: number;
  readonly adhocRooms: number;
  readonly guests: number;
  readonly memoryCardGuests: number;
  readonly adhocGuests: number;
  readonly direct: number;
  readonly relay: number;
  readonly requestsToday: number;
  readonly providerLimit: number;
  readonly softLimit: number;
  readonly relayUsage: readonly RelayUsage[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const dayStart = (t: number): number => Math.floor(t / DAY) * DAY;
const hourOf = (t: number): number => Math.floor(t / HOUR);

const DETAILED_EVENTS = new Set<MonitorEventKind>(['room_open', 'room_close', 'limit', 'error']);

export class Monitor {
  constructor(
    private readonly sql: Sql,
    private readonly cfg: MonitorSettings,
    private readonly now: () => number,
  ) {
    sql.exec(
      'CREATE TABLE IF NOT EXISTS live (' +
        'room TEXT PRIMARY KEY, ' +
        'kind TEXT NOT NULL, ' +
        'guests INTEGER NOT NULL, ' +
        'direct INTEGER NOT NULL, ' +
        'relay INTEGER NOT NULL, ' +
        'at INTEGER NOT NULL)',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS hourly (' +
        'hour INTEGER NOT NULL, ' +
        'metric TEXT NOT NULL, ' +
        'value INTEGER NOT NULL, ' +
        'PRIMARY KEY (hour, metric))',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS events (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'at INTEGER NOT NULL, ' +
        'kind TEXT NOT NULL, ' +
        'detail TEXT)',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS relay_usage (' +
        'hour INTEGER NOT NULL, api_version TEXT NOT NULL, game_id TEXT NOT NULL, ' +
        'requests INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (hour, api_version, game_id))',
    );
    sql.exec('CREATE TABLE IF NOT EXISTS used_tickets (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)');
    sql.exec('CREATE INDEX IF NOT EXISTS used_tickets_expiry ON used_tickets (expires_at)');
    sql.exec('CREATE TABLE IF NOT EXISTS relay_budget (second INTEGER PRIMARY KEY, bytes INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS relay_daily_budget (day INTEGER PRIMARY KEY, bytes INTEGER NOT NULL)');
  }

  ingest(r: RoomReport): void {
    this.add(r.counts, r.at);
    if (r.counts.bytes) this.addRelayUsage(r.scope, 0, r.counts.bytes, r.at);
    for (const e of r.events) this.record(e);
    if (r.live) {
      this.sql.exec(
        'INSERT INTO live (room, kind, guests, direct, relay, at) VALUES (?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT (room) DO UPDATE SET kind = excluded.kind, guests = excluded.guests, direct = excluded.direct, relay = excluded.relay, at = excluded.at',
        r.room,
        r.live.kind,
        r.live.guests,
        r.live.direct,
        r.live.relay,
        r.at,
      );
    } else {
      this.sql.exec('DELETE FROM live WHERE room = ?', r.room);
    }
  }

  addRelayUsage(scope: RelayScope, requests: number, bytes: number, at = this.now()): void {
    this.sql.exec(
      'INSERT INTO relay_usage (hour, api_version, game_id, requests, bytes) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT (hour, api_version, game_id) DO UPDATE SET requests = requests + excluded.requests, bytes = bytes + excluded.bytes',
      hourOf(at), scope.apiVersion, scope.gameId, requests, bytes,
    );
  }

  consumeTicket(ticket: RelayTicket): boolean {
    const now = this.now();
    if (ticket.expiresAt <= now) return false;
    this.sql.exec('DELETE FROM used_tickets WHERE expires_at <= ?', now);
    return this.sql.exec(
      'INSERT INTO used_tickets (id, expires_at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING id',
      ticket.id, ticket.expiresAt,
    ).length === 1;
  }

  reserveRelayBytes(bytes: number): boolean {
    const now = this.now();
    const second = Math.floor(now / 1000);
    const day = dayStart(now);
    const dailyBudget = relayByteBudgets.find(budget => budget.windowSeconds === 86400);
    const windows = relayByteBudgets.filter(budget => budget.windowSeconds !== 86400).map(budget => ({
      start: second - budget.windowSeconds,
      maxBytes: budget.maxBytes,
    }));
    if (dailyBudget) {
      const daily = this.sql.exec('SELECT bytes FROM relay_daily_budget WHERE day = ?', day)[0];
      if (Number(daily?.bytes ?? 0) + bytes > dailyBudget.maxBytes) return false;
    }
    if (windows.length) this.sql.exec('DELETE FROM relay_budget WHERE second < ?', Math.min(...windows.map(w => w.start)));
    const exhausted = windows.some(({ start, maxBytes }) => {
      const row = this.sql.exec('SELECT COALESCE(SUM(bytes), 0) AS n FROM relay_budget WHERE second >= ?', start)[0];
      return Number(row?.n ?? 0) + bytes > maxBytes;
    });
    if (exhausted) return false;
    if (windows.length) {
      this.sql.exec(
        'INSERT INTO relay_budget (second, bytes) VALUES (?, ?) ON CONFLICT (second) DO UPDATE SET bytes = bytes + excluded.bytes',
        second, bytes,
      );
    }
    if (dailyBudget) {
      this.sql.exec('DELETE FROM relay_daily_budget WHERE day < ?', day);
      this.sql.exec(
        'INSERT INTO relay_daily_budget (day, bytes) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET bytes = bytes + excluded.bytes',
        day, bytes,
      );
    }
    return true;
  }

  add(counts: Partial<Counts> | Totals, at = this.now()): void {
    for (const [metric, n] of Object.entries(counts)) {
      if (typeof n === 'number' && n) this.bump(metric, n, at);
    }
  }

  record(e: MonitorEvent): void {
    this.bump(e.kind, 1, e.at);
    if (e.detail !== undefined && DETAILED_EVENTS.has(e.kind)) {
      this.bump(`${e.kind}.${e.detail}`, 1, e.at);
    }
    this.sql.exec('INSERT INTO events (at, kind, detail) VALUES (?, ?, ?)', e.at, e.kind, e.detail ?? null);
    this.sql.exec('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?', this.cfg.recentEvents);
  }

  requestsToday(): number {
    const from = hourOf(dayStart(this.now()));
    const row = this.sql.exec(
      "SELECT COALESCE(SUM(value), 0) AS n FROM hourly WHERE metric = 'requests' AND hour >= ?",
      from,
    )[0];
    return Number(row?.n ?? 0);
  }

  busy(): boolean {
    return this.requestsToday() >= this.cfg.dailySoftLimit;
  }

  live(): Live {
    const now = this.now();
    this.sql.exec('DELETE FROM live WHERE at < ?', now - this.cfg.liveMs);
    const rows = this.sql.exec(
      'SELECT kind, COUNT(*) AS rooms, COALESCE(SUM(guests), 0) AS guests, COALESCE(SUM(direct), 0) AS direct, COALESCE(SUM(relay), 0) AS relay FROM live GROUP BY kind',
    );
    let memoryCardRooms = 0;
    let adhocRooms = 0;
    let memoryCardGuests = 0;
    let adhocGuests = 0;
    let direct = 0;
    let relay = 0;
    for (const row of rows) {
      const k = String(row.kind);
      const r = Number(row.rooms ?? 0);
      const g = Number(row.guests ?? 0);
      direct += Number(row.direct ?? 0);
      relay += Number(row.relay ?? 0);
      if (k === 'adhoc') {
        adhocRooms += r;
        adhocGuests += g;
      } else {
        memoryCardRooms += r;
        memoryCardGuests += g;
      }
    }
    return {
      at: now,
      rooms: memoryCardRooms + adhocRooms,
      memoryCardRooms,
      adhocRooms,
      guests: memoryCardGuests + adhocGuests,
      memoryCardGuests,
      adhocGuests,
      direct,
      relay,
      requestsToday: this.requestsToday(),
      providerLimit: this.cfg.providerDailyRequests,
      softLimit: this.cfg.dailySoftLimit,
      relayUsage: this.relayUsage(dayStart(now)),
    };
  }

  summary(range: Range): Summary {
    const now = this.now();
    const days = range === 'day' ? 1 : range === '7d' ? 7 : 30;
    const from = dayStart(now) - (days - 1) * DAY;
    const step = range === 'day' ? HOUR : DAY;
    const rows = this.sql.exec('SELECT hour, metric, value FROM hourly WHERE hour >= ? ORDER BY hour', hourOf(from));
    const totals: Totals = {};
    const buckets = new Map<number, Totals>();
    for (let at = from; at <= now; at += step) buckets.set(at, {});
    for (const row of rows) {
      const metric = String(row.metric);
      const value = Number(row.value);
      const at = from + Math.floor((Number(row.hour) * HOUR - from) / step) * step;
      totals[metric] = (totals[metric] ?? 0) + value;
      const b = buckets.get(at);
      if (b) b[metric] = (b[metric] ?? 0) + value;
    }
    return {
      range,
      from,
      to: now,
      totals,
      relayUsage: this.relayUsage(from),
      series: [...buckets].map(([at, t]) => ({ at, totals: t })),
    };
  }

  recent(limit = 100): MonitorEvent[] {
    return this.sql
      .exec('SELECT at, kind, detail FROM events ORDER BY id DESC LIMIT ?', limit)
      .map(r => ({
        at: Number(r.at),
        kind: String(r.kind) as MonitorEventKind,
        ...(r.detail === null ? {} : { detail: String(r.detail) }),
      }));
  }

  prune(): void {
    const cutoff = hourOf(dayStart(this.now()) - (this.cfg.days - 1) * DAY);
    this.sql.exec('DELETE FROM hourly WHERE hour < ?', cutoff);
    this.sql.exec('DELETE FROM relay_usage WHERE hour < ?', cutoff);
  }

  private relayUsage(from: number): RelayUsage[] {
    return this.sql.exec(
      'SELECT api_version, game_id, SUM(requests) AS requests, SUM(bytes) AS bytes ' +
        'FROM relay_usage WHERE hour >= ? GROUP BY api_version, game_id ORDER BY api_version, game_id',
      hourOf(from),
    ).map(row => ({
      apiVersion: String(row.api_version) as RelayUsage['apiVersion'],
      gameId: String(row.game_id) || null,
      requests: Number(row.requests),
      bytes: Number(row.bytes),
    }));
  }

  private bump(metric: string, value: number, at: number): void {
    this.sql.exec(
      'INSERT INTO hourly (hour, metric, value) VALUES (?, ?, ?) ' +
        'ON CONFLICT (hour, metric) DO UPDATE SET value = value + excluded.value',
      hourOf(at),
      metric,
      value,
    );
  }
}
