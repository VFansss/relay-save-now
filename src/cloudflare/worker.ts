// Cloudflare adapter for Memory Card Sync with hibernating WebSocket rooms.

import { DurableObject } from 'cloudflare:workers';
import raw from '../../config/legacy.json';
import { dailyRelayBytes, mapServerConfig, type RawServerConfig, type RoomKind } from '../core/config';
import { CORS, HEALTH, readJsonBody, readRoomRequest, relayRoute, roomAnswer, roomPath } from '../core/http';
import { Hub } from '../core/hub';
import type { LimitKind } from '../core/limits';
import { Monitor, type Sql } from '../core/monitor';
import { monitorGate, monitorRequest, type ApiAnswer } from '../core/monitor-api';
import { roomId, type RelayScope } from '../core/protocol';
import { RelayBudget, type RelayBudgetLimit } from '../core/relay-budget';
import { ALERT_THRESHOLD, TelegramNotifications } from '../core/telegram';
import { Room, type ConnInfo, type RoomReport, type RoomState, type Socket } from '../core/room';

const cfg = mapServerConfig(raw as RawServerConfig);
const HUB_NAME = 'hub';
const SWEEP_MS = 3_600_000;
const DAY_MS = 86_400_000;
const ALERT_DELAY_MS = 60_000;

interface Env {
  HUB: DurableObjectNamespace<HubObject>;
  ROOMS: DurableObjectNamespace<RoomObject>;
  MONITOR_TOKEN?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string | number;
  LIMITER?: RateLimit;
}

const respond = (a: ApiAnswer): Response =>
  new Response(a.status === 204 ? null : a.body, {
    status: a.status,
    headers: { ...CORS, 'Content-Type': a.type, 'Cache-Control': 'no-store' },
  });

const NO_CONTENT = { status: 204, type: 'text/plain', body: '' };
const error = (status: number, code: string): ApiAnswer => ({ status, type: 'application/json', body: JSON.stringify({ error: code }) });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const relay = relayRoute(url);
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const monitor = url.pathname === '/monitor' || url.pathname.startsWith('/monitor/');

    if (!relay && !monitor) return respond({ status: 404, type: 'application/json', body: '{"error":"not_found"}' });
    if (request.method === 'OPTIONS') return respond({ status: 204, type: 'text/plain', body: '' });

    // Edge rate limiter before waking any Durable Object.
    if (env.LIMITER && !(await env.LIMITER.limit({ key: ip })).success) {
      return respond({ status: 429, type: 'application/json', body: '{"refused":"rate"}' });
    }

    if (monitor) {
      const door = monitorGate(url.pathname, request.headers.get('Authorization'), env.MONITOR_TOKEN);
      if (door) return respond(door);
      return env.HUB.get(env.HUB.idFromName(HUB_NAME)).fetch(request);
    }

    if (!relay) return respond({ status: 404, type: 'application/json', body: '{"error":"not_found"}' });
    const hub = env.HUB.get(env.HUB.idFromName(HUB_NAME));

    if (request.method === 'GET' && relay.path === '/health') {
      return respond(HEALTH);
    }

    const create = request.method === 'POST' && relay.path === '/rooms';
    const code = request.method === 'GET' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
      ? roomPath(relay.path) : null;
    if (create || code) {
      if (!env.LIMITER) {
        return respond({ status: 503, type: 'application/json', body: '{"error":"relay_unavailable"}' });
      }
      const refused = await hub.admit(ip, relay.scope, create ? 'createRoom' : 'joinRoom');
      if (refused) return respond(roomAnswer({ refused }));
    }

    if (create) {
      const body = await readRoomRequest(request);
      if ('status' in body) return respond(body);

      // Symmetric rendezvous for already-paired Memory Card devices.
      if (body.pairCode) {
        const r = await hub.createRoom(ip, 'memory-card', relay.scope, body.pairCode);
        if ('refused' in r) return respond(roomAnswer(r));
        const id = roomId(r.code, relay.scope);
        const ok = await env.ROOMS.get(env.ROOMS.idFromName(id)).init(r);
        if (ok) {
          return respond(roomAnswer({ code: r.code, kind: r.kind, role: 'host', hostKey: r.hostKey }));
        }
        // Peer already opened this paired room -> release creator slot and join as guest.
        await hub.cancelRoom(r.allocation);
        return respond(roomAnswer({ code: r.code, kind: 'memory-card', role: 'guest' }));
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await hub.createRoom(ip, body.kind, relay.scope);
        if ('refused' in r) return respond(roomAnswer(r));
        const id = roomId(r.code, relay.scope);
        if (await env.ROOMS.get(env.ROOMS.idFromName(id)).init(r)) {
          return respond(roomAnswer({ code: r.code, kind: r.kind, role: 'host', hostKey: r.hostKey }));
        }
        await hub.cancelRoom(r.allocation);
      }
      return respond({ status: 503, type: 'application/json', body: '{"refused":"busy"}' });
    }

    if (code) {
      const id = roomId(code, relay.scope);
      if (await hub.hasRoom(id)) return env.ROOMS.get(env.ROOMS.idFromName(id)).fetch(request);
    }

    return respond({ status: 404, type: 'application/json', body: '{"error":"not_found"}' });
  },
} satisfies ExportedHandler<Env>;

export class HubObject extends DurableObject<Env> {
  private readonly hub: Hub;
  private readonly sql: Sql;
  private readonly budget: RelayBudget;
  private readonly telegram: TelegramNotifications;
  private nextAlarmAt = 0;
  private lastSweep = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = {
      exec: (text: string, ...params: (string | number | null)[]) =>
        ctx.storage.sql.exec(text, ...params).toArray() as Record<string, unknown>[],
    };
    this.sql.exec('CREATE TABLE IF NOT EXISTS active_rooms (id TEXT PRIMARY KEY, allocation TEXT NOT NULL, expires_at INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS active_rooms_expiry ON active_rooms (expires_at)');
    this.budget = new RelayBudget(this.sql, Date.now);
    this.telegram = new TelegramNotifications(this.sql, env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID);
    const monitor = new Monitor(this.sql, cfg.monitor, Date.now);
    this.hub = new Hub(
      cfg,
      monitor,
      n => crypto.getRandomValues(new Uint8Array(n)),
      Date.now,
    );
  }

  createRoom(ip: string, kind: RoomKind, scope: RelayScope, pairCode?: string): (RoomState & { allocation: string }) | { refused: LimitKind } {
    if (Date.now() - this.lastSweep >= SWEEP_MS) {
      this.hub.sweep();
      this.sql.exec('DELETE FROM active_rooms WHERE expires_at <= ?', Date.now());
      this.lastSweep = Date.now();
    }
    return this.hub.createRoom(ip, kind, { pairCode, scope });
  }

  registerRoom(id: string, allocation: string, expiresAt: number): void {
    this.sql.exec(
      'INSERT INTO active_rooms (id, allocation, expires_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT (id) DO UPDATE SET allocation = excluded.allocation, expires_at = excluded.expires_at',
      id, allocation, expiresAt,
    );
  }

  hasRoom(id: string): boolean {
    return this.sql.exec('SELECT 1 FROM active_rooms WHERE id = ? AND expires_at > ?', id, Date.now()).length === 1;
  }

  networkKey(ip: string): Promise<string> {
    return this.budget.networkKey(ip);
  }

  async reserveBytes(networkKey: string, bytes: number): Promise<RelayBudgetLimit | null> {
    const refused = this.budget.reserve(networkKey, bytes);
    if (!refused) {
      const next = this.telegram.enabled ? Date.now() + ALERT_DELAY_MS : this.budget.nextReset;
      this.ctx.waitUntil(this.scheduleAlarm(next).catch(() => undefined));
    }
    return refused;
  }

  private async scheduleAlarm(time: number): Promise<void> {
    const at = Math.min(time, this.budget.nextReset);
    if (this.nextAlarmAt && this.nextAlarmAt <= at) return;
    this.nextAlarmAt = at;
    try {
      await this.ctx.storage.setAlarm(at);
    } catch (err) {
      if (this.nextAlarmAt === at) this.nextAlarmAt = 0;
      throw err;
    }
  }

  override async alarm(): Promise<void> {
    this.nextAlarmAt = 0;
    this.budget.prune();
    const bytes = this.budget.usageToday;
    const nextReset = this.budget.nextReset;
    const limit = dailyRelayBytes.total;
    const games = this.telegram.enabled && bytes >= limit * ALERT_THRESHOLD
      ? this.hub.monitor.live().relayUsage.filter(row => row.gameId && row.bytes > 0)
        .map(row => `${row.gameId} (${row.apiVersion}): ${row.bytes} bytes`).join(', ')
      : '';
    const sent = await this.telegram.checkQuota(nextReset - DAY_MS, bytes, limit, games);
    if (!sent) await this.scheduleAlarm(Date.now() + 5 * ALERT_DELAY_MS);
    else if (bytes > 0) await this.scheduleAlarm(nextReset);
  }

  cancelRoom(code: string): void {
    this.hub.cancelRoom(code);
  }

  admit(ip: string, scope: RelayScope, operation: 'createRoom' | 'joinRoom'): LimitKind | null {
    return this.hub.admit(ip, scope, operation);
  }

  report(r: RoomReport): void {
    if (r.live === null && r.allocation) {
      this.sql.exec('DELETE FROM active_rooms WHERE id = ? AND allocation = ?', r.room, r.allocation);
    }
    this.hub.monitor.add({ requests: 1 });
    this.hub.report(r);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/monitor/api/notifications/open' || url.pathname === '/monitor/api/notifications/test') {
      const door = monitorGate(url.pathname, request.headers.get('Authorization'), this.env.MONITOR_TOKEN);
      if (door) return respond(door);
      if (request.method !== 'POST') return respond(error(405, 'method'));
      const opening = url.pathname.endsWith('/open');
      this.hub.monitor.countRequest(opening ? 'monitor.notification_open.navigation' : 'monitor.notification_test.manual_test');
      return respond(await this.notificationRequest(request, opening));
    }
    const a = monitorRequest(
      url.pathname,
      n => url.searchParams.get(n),
      request.headers.get('Authorization'),
      () => this.hub.monitor,
      this.env.MONITOR_TOKEN,
    );
    return respond(a ?? { status: 404, type: 'application/json', body: '{"error":"not_found"}' });
  }

  private async notificationRequest(request: Request, opening: boolean): Promise<ApiAnswer> {
    const configError = this.telegram.configurationError;
    if (configError) return opening ? NO_CONTENT : error(503, configError);
    const parsed = await readJsonBody(request, 8192);
    if ('status' in parsed) return parsed;
    const body = parsed.value;
    if (opening) {
      if (!isRecord(body) || typeof body.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.id)) {
        return error(400, 'opening_id');
      }
      if (this.telegram.claimOpening(body.id)) {
        this.ctx.waitUntil(this.telegram.send('relay-save-now · Monitor opened with a valid token.'));
      }
      return NO_CONTENT;
    }
    if (body !== undefined && (!isRecord(body) || Object.keys(body).some(key => key !== 'text') ||
        (body.text !== undefined && (typeof body.text !== 'string' || Array.from(body.text).length > 500)))) {
      return error(400, 'test_text');
    }
    if (!this.telegram.claimTest()) return error(429, 'telegram_rate');
    const text = isRecord(body) && typeof body.text === 'string' ? body.text.trim() : '';
    const deliveryError = await this.telegram.send(text || 'relay-save-now · Test notification.');
    return deliveryError ? error(502, deliveryError) : NO_CONTENT;
  }
}

export class RoomObject extends DurableObject<Env> {
  private room: Room | null = null;
  private state: RoomState | null = null;
  private readonly sockets = new WeakMap<WebSocket, Socket>();
  private readonly wsOf = new WeakMap<Socket, WebSocket>();
  private reports: RoomReport[] = [];
  private alarmAt: number | null | undefined = undefined;
  private registration?: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const state = await ctx.storage.get<RoomState>('state');
      if (state?.scope?.gameId) this.state = state;
      else if (state) {
        for (const ws of ctx.getWebSockets()) ws.close(1008, 'version');
        await ctx.storage.deleteAll();
      }
    });
  }

  async init(state: RoomState & { allocation: string }): Promise<boolean> {
    if (this.state) {
      await this.registration;
      return false;
    }
    this.state = state;
    this.room = Room.open(state, cfg, this.port());
    this.registration = this.env.HUB.get(this.env.HUB.idFromName(HUB_NAME)).registerRoom(
      roomId(state.code, state.scope), state.allocation, state.createdAt + cfg.limits.memoryCard.roomMaxMs,
    );
    try {
      await this.registration;
    } catch (error) {
      this.room = null;
      this.state = null;
      await this.ctx.storage.deleteAll();
      throw error;
    } finally {
      this.registration = undefined;
    }
    await this.settle();
    return true;
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const room = this.current();
    const networkKey = room
      ? await this.env.HUB.get(this.env.HUB.idFromName(HUB_NAME)).networkKey(request.headers.get('CF-Connecting-IP') ?? 'unknown')
      : null;
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    if (!room || !networkKey) {
      server.send(JSON.stringify({ r: 'closed', reason: 'not_found' }));
      server.close(1008, 'not_found');
    } else {
      room.connect(this.socket(server), url.searchParams.get('key'), relayRoute(url)?.version ?? 0, networkKey);
      await this.settle();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const room = this.current();
    if (!room) return;
    await room.message(this.socket(ws), typeof message === 'string' ? message : null);
    await this.settle();
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.current()?.disconnect(this.socket(ws));
    await this.settle();
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  override async alarm(): Promise<void> {
    this.alarmAt = null;
    this.current()?.tick();
    await this.settle();
  }

  private current(): Room | null {
    if (this.room) return this.room;
    if (!this.state) return null;
    const open: [Socket, ConnInfo][] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const info = ws.deserializeAttachment() as ConnInfo | null;
      if (info?.networkKey) open.push([this.socket(ws), info]);
      else ws.close(1008, 'version');
    }
    this.room = new Room(this.state, cfg, this.port(), open);
    return this.room;
  }

  private socket(ws: WebSocket): Socket {
    let s = this.sockets.get(ws);
    if (!s) {
      s = {
        send: text => {
          try {
            ws.send(text);
          } catch {
            // already closed
          }
        },
        close: (code, reason) => {
          try {
            ws.close(code, reason);
          } catch {
            // already closed
          }
        },
      };
      this.sockets.set(ws, s);
      this.wsOf.set(s, ws);
    }
    return s;
  }

  private port() {
    return {
      now: Date.now,
      reserveBytes: (networkKey: string, bytes: number) =>
        this.env.HUB.get(this.env.HUB.idFromName(HUB_NAME)).reserveBytes(networkKey, bytes),
      report: (r: RoomReport) => {
        this.reports.push(r);
      },
      save: (s: RoomState) => {
        this.state = s;
        void this.ctx.storage.put('state', s);
      },
      tag: (s: Socket, info: ConnInfo) => {
        this.wsOf.get(s)?.serializeAttachment(info);
      },
      ended: () => {
        this.state = null;
        void this.ctx.storage.deleteAll();
      },
    };
  }

  private async settle(): Promise<void> {
    const reports = this.reports.splice(0);
    if (reports.length) {
      const hub = this.env.HUB.get(this.env.HUB.idFromName(HUB_NAME));
      for (const r of reports) await hub.report(r);
    }
    const room = this.room;
    if (!room || room.ended) {
      await this.ctx.storage.deleteAlarm();
      this.alarmAt = null;
      this.room = null;
      return;
    }
    if (this.alarmAt === undefined) this.alarmAt = await this.ctx.storage.getAlarm();
    const next = room.nextTick();
    if (this.alarmAt === null || next < this.alarmAt) {
      await this.ctx.storage.setAlarm(next);
      this.alarmAt = next;
    }
  }
}
