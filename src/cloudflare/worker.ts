// Cloudflare adapter for Memory Card Sync with hibernating WebSocket rooms.

import { DurableObject } from 'cloudflare:workers';
import raw from '../../config/legacy.json';
import { relayReady, RELAY_SUBPROTOCOL, verifyRelayTicket, type RelayTicket } from '../core/access';
import { mapServerConfig, type RawServerConfig, type RoomKind } from '../core/config';
import { CORS, HEALTH, readRoomRequest, relayRoute, roomAnswer, roomPath } from '../core/http';
import { Hub } from '../core/hub';
import type { LimitKind } from '../core/limits';
import { Monitor } from '../core/monitor';
import { monitorGate, monitorRequest, type ApiAnswer } from '../core/monitor-api';
import { roomId, type RelayScope } from '../core/protocol';
import { Room, type ConnInfo, type RoomReport, type RoomState, type Socket } from '../core/room';

const cfg = mapServerConfig(raw as RawServerConfig);
const HUB_NAME = 'hub';
const SWEEP_MS = 3_600_000;

interface Env {
  HUB: DurableObjectNamespace<HubObject>;
  ROOMS: DurableObjectNamespace<RoomObject>;
  MONITOR_TOKEN?: string;
  RELAY_TICKET_SECRET?: string;
  LIMITER?: RateLimit;
}

const respond = (a: ApiAnswer): Response =>
  new Response(a.status === 204 ? null : a.body, {
    status: a.status,
    headers: { ...CORS, 'Content-Type': a.type, 'Cache-Control': 'no-store' },
  });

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
      if (!env.LIMITER || !relayReady(env.RELAY_TICKET_SECRET)) {
        return respond({ status: 503, type: 'application/json', body: '{"error":"relay_unavailable"}' });
      }
      const ticket = await verifyRelayTicket(request, env.RELAY_TICKET_SECRET, relay.scope,
        code ? { op: 'join', room: code, role: url.searchParams.has('key') ? 'host' : 'guest' } : { op: 'create' });
      if (!ticket || !await hub.consumeTicket(ticket, relay.scope)) {
        return respond({ status: 401, type: 'application/json', body: '{"error":"ticket"}' });
      }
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
      if (await hub.admit(ip)) return respond({ status: 429, type: 'application/json', body: '{"refused":"limit"}' });
      return env.ROOMS.get(env.ROOMS.idFromName(roomId(code, relay.scope))).fetch(request);
    }

    return respond({ status: 404, type: 'application/json', body: '{"error":"not_found"}' });
  },
} satisfies ExportedHandler<Env>;

export class HubObject extends DurableObject<Env> {
  private readonly hub: Hub;
  private lastSweep = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = {
      exec: (text: string, ...params: (string | number | null)[]) =>
        ctx.storage.sql.exec(text, ...params).toArray() as Record<string, unknown>[],
    };
    const monitor = new Monitor(sql, cfg.monitor, Date.now);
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
      this.lastSweep = Date.now();
    }
    return this.hub.createRoom(ip, kind, { pairCode, scope });
  }

  consumeTicket(ticket: RelayTicket, scope: RelayScope): boolean {
    if (!this.hub.monitor.consumeTicket(ticket)) return false;
    this.hub.monitor.addRelayUsage(scope, 1, 0);
    return true;
  }

  reserveBytes(bytes: number): boolean {
    return this.hub.monitor.reserveRelayBytes(bytes);
  }

  cancelRoom(code: string): void {
    this.hub.cancelRoom(code);
  }

  admit(ip: string): LimitKind | null {
    return this.hub.connect(ip);
  }

  report(r: RoomReport): void {
    this.hub.monitor.add({ requests: 1 });
    this.hub.report(r);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const a = monitorRequest(
      url.pathname,
      n => url.searchParams.get(n),
      request.headers.get('Authorization'),
      () => this.hub.monitor,
      this.env.MONITOR_TOKEN,
    );
    return respond(a ?? { status: 404, type: 'application/json', body: '{"error":"not_found"}' });
  }
}

export class RoomObject extends DurableObject<Env> {
  private room: Room | null = null;
  private state: RoomState | null = null;
  private readonly sockets = new WeakMap<WebSocket, Socket>();
  private readonly wsOf = new WeakMap<Socket, WebSocket>();
  private reports: RoomReport[] = [];
  private alarmAt: number | null | undefined = undefined;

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

  async init(state: RoomState): Promise<boolean> {
    if (this.state) return false;
    this.state = state;
    this.room = Room.open(state, cfg, this.port());
    await this.settle();
    return true;
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    const room = this.current();
    if (!room) {
      server.send(JSON.stringify({ r: 'closed', reason: 'not_found' }));
      server.close(1008, 'not_found');
    } else {
      room.connect(this.socket(server), url.searchParams.get('key'), relayRoute(url)?.version ?? 0);
      await this.settle();
    }
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': RELAY_SUBPROTOCOL } });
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
    const open = this.ctx
      .getWebSockets()
      .map(ws => [this.socket(ws), ws.deserializeAttachment() as ConnInfo] as [Socket, ConnInfo]);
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
      reserveBytes: (bytes: number) => this.env.HUB.get(this.env.HUB.idFromName(HUB_NAME)).reserveBytes(bytes),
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
