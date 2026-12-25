// Bun adapter for Memory Card Sync and its SQLite-backed monitor.

import { Database } from 'bun:sqlite';
import type { Server, ServerWebSocket } from 'bun';
import type { ServerConfig } from '../core/config';
import { CORS, HEALTH, readRoomRequest, relayRoute, roomAnswer, roomPath } from '../core/http';
import { Hub } from '../core/hub';
import { Monitor, type Sql } from '../core/monitor';
import { monitorRequest, type ApiAnswer } from '../core/monitor-api';
import { roomId, type CloseReason } from '../core/protocol';
import { RelayBudget } from '../core/relay-budget';
import { Room, type RoomPort, type Socket } from '../core/room';

export interface BunServerOptions {
  readonly config: ServerConfig;
  readonly port?: number;
  readonly host?: string;
  readonly dbPath?: string;
  readonly monitorToken?: string;
  readonly trustProxy?: boolean;
  readonly tickMs?: number;
  readonly now?: () => number;
}

export interface RunningServer {
  readonly url: string;
  readonly hub: Hub;
  close(): Promise<void>;
}

interface Conn {
  readonly code: string;
  readonly key: string | null;
  readonly version: number;
  readonly networkKey: string;
  socket?: Socket;
}

const SWEEP_MS = 60_000;

export function startServer(o: BunServerOptions): RunningServer {
  const cfg = o.config;
  const now = o.now ?? Date.now;
  const db = new Database(o.dbPath ?? ':memory:');
  const sql: Sql = {
    exec: (text, ...params) => db.query(text).all(...params) as Record<string, unknown>[],
  };
  const monitor = new Monitor(sql, cfg.monitor, now);
  const budget = new RelayBudget(sql, now);
  const hub = new Hub(
    cfg,
    monitor,
    n => crypto.getRandomValues(new Uint8Array(n)),
    now,
  );
  const rooms = new Map<string, Room>();

  const port = (code: string): RoomPort => ({
    now,
    reserveBytes: (networkKey, bytes) => budget.reserve(networkKey, bytes),
    report: r => hub.report(r),
    save: () => {},
    tag: () => {},
    ended: () => rooms.delete(code),
  });

  const ipOf = (req: Request, server: Server<Conn>): string => {
    if (o.trustProxy) {
      const cf = req.headers.get('cf-connecting-ip');
      const fwd = req.headers.get('x-forwarded-for');
      if (cf) return cf;
      if (fwd) return fwd.split(',')[0]?.trim() || 'unknown';
    }
    return server.requestIP(req)?.address ?? 'unknown';
  };

  const socketOf = (ws: ServerWebSocket<Conn>): Socket => {
    ws.data.socket ??= {
      send: text => {
        ws.send(text);
      },
      close: (code, reason) => ws.close(code, reason),
    };
    return ws.data.socket;
  };

  const refuse = (ws: ServerWebSocket<Conn>, reason: CloseReason): void => {
    ws.send(JSON.stringify({ r: 'closed', reason }));
    ws.close(1008, reason);
  };

  const server = Bun.serve<Conn>({
    port: o.port ?? 8787,
    hostname: o.host ?? '127.0.0.1',
    async fetch(req, srv) {
      const url = new URL(req.url);
      const relay = relayRoute(url);
      if (!relay) {
        const answer = req.method === 'GET'
          ? monitorRequest(url.pathname, n => url.searchParams.get(n), req.headers.get('authorization'), () => monitor, o.monitorToken)
          : null;
        return respond(answer ?? { status: 404, type: 'application/json', body: '{"error":"not_found"}' });
      }
      if (req.method === 'OPTIONS') return respond({ status: 204, type: 'text/plain', body: '' });

      const create = req.method === 'POST' && relay.path === '/rooms';
      const code = req.method === 'GET' && req.headers.get('upgrade')?.toLowerCase() === 'websocket'
        ? roomPath(relay.path) : null;
      if (create || code) {
        const refused = hub.admit(ipOf(req, srv), relay.scope, create ? 'createRoom' : 'joinRoom');
        if (refused) return respond(roomAnswer({ refused }));
      }

      if (create) {
        const body = await readRoomRequest(req);
        if ('status' in body) return respond(body);

        // Atomic symmetric rendezvous for already-paired Memory Card devices:
        // if the peer's room is already open, join as guest instead of failing.
        if (body.pairCode && rooms.has(roomId(body.pairCode, relay.scope))) {
          return respond(roomAnswer({ code: body.pairCode, kind: 'memory-card', role: 'guest' }));
        }

        const r = hub.createRoom(ipOf(req, srv), body.kind, {
          pairCode: body.pairCode,
          scope: relay.scope,
          taken: code => rooms.has(roomId(code, relay.scope)),
        });
        if ('refused' in r) return respond(roomAnswer(r));
        const id = roomId(r.code, relay.scope);
        rooms.set(id, Room.open(r, cfg, port(id)));
        return respond(roomAnswer({ code: r.code, kind: r.kind, role: 'host', hostKey: r.hostKey }));
      }

      if (req.method === 'GET' && relay.path === '/health') {
        return respond(HEALTH);
      }

      if (code) {
        const id = roomId(code, relay.scope);
        if (!rooms.has(id)) return respond({ status: 404, type: 'application/json', body: '{"error":"not_found"}' });
        const data: Conn = {
          code: id,
          key: url.searchParams.get('key'),
          version: relay.version,
          networkKey: await budget.networkKey(ipOf(req, srv)),
        };
        return srv.upgrade(req, { data })
          ? undefined
          : respond({ status: 400, type: 'text/plain', body: 'upgrade' });
      }

      return respond({ status: 404, type: 'application/json', body: '{"error":"not_found"}' });
    },
    websocket: {
      maxPayloadLength: cfg.limits.memoryCard.messageMaxBytes + 2048,
      open(ws) {
        const room = rooms.get(ws.data.code);
        if (!room) return refuse(ws, 'not_found');
        room.connect(socketOf(ws), ws.data.key, ws.data.version, ws.data.networkKey);
      },
      async message(ws, message) {
        await rooms.get(ws.data.code)?.message(socketOf(ws), typeof message === 'string' ? message : null);
      },
      close(ws) {
        rooms.get(ws.data.code)?.disconnect(socketOf(ws));
      },
    },
  });

  let lastSweep = now();
  const timer = setInterval(() => {
    for (const room of [...rooms.values()]) room.tick();
    if (now() - lastSweep >= SWEEP_MS) {
      hub.sweep();
      budget.prune();
      lastSweep = now();
    }
  }, o.tickMs ?? 5000);

  const host = server.hostname ?? '127.0.0.1';
  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${server.port}`,
    hub,
    async close() {
      clearInterval(timer);
      await server.stop(true);
      db.close();
    },
  };
}

function respond(a: ApiAnswer): Response {
  return new Response(a.status === 204 ? null : a.body, {
    status: a.status,
    headers: { ...CORS, 'Content-Type': a.type, 'Cache-Control': 'no-store' },
  });
}
