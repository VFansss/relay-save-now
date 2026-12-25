import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startServer } from '../src/bun/server';
import { mapServerConfig, type RawServerConfig } from '../src/core/config';
import { monitorGate, monitorRequest } from '../src/core/monitor-api';
import { Monitor } from '../src/core/monitor';
import { RelayBudget } from '../src/core/relay-budget';
import { TelegramNotifications } from '../src/core/telegram';
import {
  normalizeRoomCode,
  pairCodeFromId,
  parseCreateRoomBody,
  parseHostFrame,
  RELAY_VERSION,
} from '../src/core/protocol';
import { Room, type ConnInfo, type RoomPort, type RoomReport, type RoomState, type Socket } from '../src/core/room';

const rawCfg = JSON.parse(readFileSync(resolve(import.meta.dir, '../config/legacy.json'), 'utf8')) as RawServerConfig;
const baseCfg = mapServerConfig(rawCfg);

class FakeSocket implements Socket {
  readonly sent: unknown[] = [];
  closed: { code: number; reason: string } | null = null;
  send(text: string): void {
    this.sent.push(JSON.parse(text));
  }
  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }
}

function makeRoomState(kind: 'memory-card' | 'adhoc', now = 1_000_000): RoomState {
  return {
    code: 'K7M4QP',
    scope: { apiVersion: 'v1', gameId: 'hell2k' },
    kind,
    hostKey: 'hostsecret',
    createdAt: now,
    nextLink: 1,
    sessionBytes: 0,
    joinAttempts: 0,
  };
}

const encryptedFrame = (ct = 'AAAAAAAAAAAAAAAAAAAAAA==') => ({ t: 'enc', iv: 'AAAAAAAAAAAAAAAA', ct });

describe('protocol and room code validation', () => {
  test('normalizes 6-char Crockford codes and rejects ambiguous letters', () => {
    expect(normalizeRoomCode('k7m-4qp')).toBe('K7M4QP');
    expect(normalizeRoomCode('000000')).toBeNull();
    expect(normalizeRoomCode('IIIIII')).toBeNull();
    expect(normalizeRoomCode('ABC')).toBeNull();
  });

  test('accepts 32-hex pairId and formats P-prefixed rendezvous code', () => {
    const id = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    expect(pairCodeFromId(id)).toBe(`P${id}`);
    expect(normalizeRoomCode(`P${id}`)).toBe(`P${id}`);
    expect(parseCreateRoomBody({ kind: 'memory-card', pairId: id })).toEqual({
      kind: 'memory-card',
      pairCode: `P${id}`,
    });
    // pairId is only valid for memory-card rooms
    expect(parseCreateRoomBody({ kind: 'adhoc', pairId: id })).toBeNull();
  });

  test('parses mc_transfer note frame', () => {
    expect(parseHostFrame(JSON.stringify({ r: 'note', kind: 'mc_transfer' }))).toEqual({
      r: 'note',
      kind: 'mc_transfer',
    });
  });
});

describe('Room state machine security limits', () => {
  test('applies the registered game cap before reserving global bytes', async () => {
    const now = 1_000_000;
    const state: RoomState = { ...makeRoomState('memory-card', now), scope: { apiVersion: 'v1', gameId: 'bomb2k5' } };
    let reserved = 0;
    const room = Room.open(state, baseCfg, {
      now: () => now,
      reserveBytes: (_networkKey, bytes) => { reserved += bytes; return null; },
      report: () => {}, save: () => {}, tag: () => {}, ended: () => {},
    });
    const host = new FakeSocket();
    const guest = new FakeSocket();
    room.connect(host, state.hostKey, RELAY_VERSION, 'host-ip');
    room.connect(guest, null, RELAY_VERSION, 'guest-ip');
    await room.message(host, JSON.stringify({ r: 'm', link: 'g1', m: 'x'.repeat(16_384) }));
    expect(guest.sent).toHaveLength(2);
    expect(guest.closed?.reason).toBe('limit');
    expect(reserved).toBe(0);
  });

  test('reports unflushed UTF-8 bytes once after restoring a room', async () => {
    const now = 1_000_000;
    const scope = { apiVersion: 'v1', gameId: 'hell2k' } as const;
    let state: RoomState = { ...makeRoomState('memory-card', now), scope, reportedBytes: 0 };
    const reports: RoomReport[] = [];
    const connections = new Map<Socket, ConnInfo>();
    const senders: string[] = [];
    const port: RoomPort = {
      now: () => now,
      reserveBytes: networkKey => { senders.push(networkKey); return null; },
      report: report => reports.push(report),
      save: saved => { state = saved; },
      tag: (socket, info) => { connections.set(socket, info); },
      ended: () => {},
    };
    const room = Room.open(state, baseCfg, port);
    const host = new FakeSocket();
    const guest = new FakeSocket();
    room.connect(host, state.hostKey, RELAY_VERSION, 'host-ip');
    room.connect(guest, null, RELAY_VERSION, 'guest-ip');
    const handshake = { t: 'pair_hello', pub: Buffer.alloc(65, 4).toString('base64'), nonce: 'AAAAAAAAAAAAAAAAAAAAAA==', device: '測定' };
    await room.message(host, JSON.stringify({ r: 'm', link: 'g1', m: handshake }));

    const restored = new Room(state, baseCfg, port, [...connections]);
    expect(restored.pending).toBe(true);
    restored.flush();
    expect(reports.at(-1)).toMatchObject({ scope, counts: { bytes: Buffer.byteLength(JSON.stringify(guest.sent.at(-1))) } });
    restored.flush();
    expect(reports.at(-1)?.counts.bytes).toBe(0);
    await restored.message(guest, JSON.stringify({ r: 'm', m: encryptedFrame() }));
    expect(senders).toEqual(['host-ip', 'guest-ip']);
  });

  test('memory-card enforces 1 guest max and rejects public lobby listings', async () => {
    let now = 1_000_000;
    const reports: RoomReport[] = [];
    let ended = false;
    const room = Room.open(makeRoomState('memory-card', now), baseCfg, {
      now: () => now,
      reserveBytes: () => null,
      report: r => reports.push(r),
      save: () => {},
      tag: () => {},
      ended: () => {
        ended = true;
      },
    });

    const host = new FakeSocket();
    const g1 = new FakeSocket();
    const g2 = new FakeSocket();

    room.connect(host, 'hostsecret', RELAY_VERSION, 'host-ip');
    room.connect(g1, null, RELAY_VERSION, 'guest-ip');
    room.connect(g2, null, RELAY_VERSION, 'other-ip');

    expect(g1.sent[0]).toMatchObject({ r: 'hello', kind: 'memory-card', role: 'guest', link: 'g1' });
    expect(g2.closed?.reason).toBe('full');

    // Attempting to list a memory-card room publicly closes the room as bad_frame.
    await room.message(
      host,
      JSON.stringify({
        r: 'list',
        listing: { host: 'P1', mode: 'trinket', title: 'Bad', free: 1, players: 1, inMatch: false },
      }),
    );
    expect(ended).toBe(true);
    expect(host.closed?.reason).toBe('bad_frame');
  });

  test('memory-card enforces session byte cap to block bulk tunneling', async () => {
    const tightCfg = mapServerConfig({
      ...rawCfg,
      limits: {
        ...rawCfg.limits,
        memory_card: { ...rawCfg.limits.memory_card, message_max_kb: 8, session_max_kb: 4 },
      },
    });
    const now = 1_000_000;
    let ended = false;
    const room = Room.open(makeRoomState('memory-card', now), tightCfg, {
      now: () => now,
      reserveBytes: () => null,
      report: () => {},
      save: () => {},
      tag: () => {},
      ended: () => {
        ended = true;
      },
    });

    const host = new FakeSocket();
    const guest = new FakeSocket();
    room.connect(host, 'hostsecret', RELAY_VERSION, 'host-ip');
    room.connect(guest, null, RELAY_VERSION, 'guest-ip');

    const chunk = 'A'.repeat(2500);
    await room.message(host, JSON.stringify({ r: 'm', link: 'g1', m: encryptedFrame(chunk) }));
    expect(ended).toBe(false);
    // Second 2.5 KB chunk pushes relayed total past 4 KB session cap.
    await room.message(host, JSON.stringify({ r: 'm', link: 'g1', m: encryptedFrame(chunk) }));
    expect(ended).toBe(true);
    expect(host.closed?.reason).toBe('limit');
  });

  test('memory-card kills room after max join attempts (brute-force protection)', () => {
    const now = 1_000_000;
    let ended = false;
    const room = Room.open(makeRoomState('memory-card', now), baseCfg, {
      now: () => now,
      reserveBytes: () => null,
      report: () => {},
      save: () => {},
      tag: () => {},
      ended: () => {
        ended = true;
      },
    });

    const host = new FakeSocket();
    room.connect(host, 'hostsecret', RELAY_VERSION, 'host-ip');
    for (let i = 0; i < 4; i++) {
      const attacker = new FakeSocket();
      room.connect(attacker, 'wrong-key', RELAY_VERSION, 'other-ip');
    }
    expect(ended).toBe(true);
  });

  test('monitorGate enforces token secrecy', () => {
    expect(monitorGate('/monitor', null, undefined)?.status).toBe(404);
    expect(monitorGate('/monitor', null, 'secret')?.status).toBe(200);
    expect(monitorGate('/monitor/api/live', null, 'secret')?.status).toBe(401);
    expect(monitorGate('/monitor/api/live', 'Bearer wrong', 'secret')?.status).toBe(401);
    expect(monitorGate('/monitor/api/live', 'Bearer secret', 'secret')).toBeNull();
  });
});

test('builds the chart from game traffic and keeps monitor reads out of request totals', () => {
  const db = new Database(':memory:');
  try {
    const sql = { exec: (text: string, ...params: (number | string | null)[]) =>
      db.query(text).all(...params) as Record<string, unknown>[] };
    let now = Date.UTC(2026, 11, 25, 12);
    const monitor = new Monitor(sql, baseCfg.monitor, () => now);
    monitor.add({ requests: 37 });
    monitor.addRelayUsage({ apiVersion: 'v1', gameId: 'bomb2k5' }, 2, 100, now - 3_600_000);
    monitor.addRelayUsage({ apiVersion: 'v1', gameId: 'hell2k' }, 1, 200);
    monitor.countRequest('relay.createRoom');
    for (const [path, source] of [['live', 'poll'], ['events', 'refresh'], ['summary', 'refresh'], ['live', 'poll'], ['summary', 'navigation']]) {
      expect(monitorRequest(`/monitor/api/${path}`, key => key === 'source' ? source ?? null : '7d', 'Bearer test', () => monitor, 'test')?.status).toBe(200);
    }
    expect(monitor.live().requestsToday).toBe(3);
    expect(monitor.summary('7d').totals.requests).toBe(3);
    expect(monitor.summary('7d').requestActivity).toEqual([
      { operation: 'monitor.events.refresh', requests: 1 },
      { operation: 'monitor.live.poll', requests: 2 },
      { operation: 'monitor.summary.navigation', requests: 1 },
      { operation: 'monitor.summary.refresh', requests: 1 },
      { operation: 'relay.createRoom', requests: 1 },
      { operation: 'relay.historical', requests: 2 },
    ]);
    expect(monitor.summary('7d').series.at(-1)?.games).toEqual([
      { gameId: 'bomb2k5', requests: 2, bytes: 100 },
      { gameId: 'hell2k', requests: 1, bytes: 200 },
    ]);
    expect(monitor.summary('day').series.at(-2)?.games).toEqual([{ gameId: 'bomb2k5', requests: 2, bytes: 100 }]);
    expect(sql.exec("SELECT value FROM hourly WHERE metric = 'requests' AND hour >= 0")).toEqual([{ value: 37 }]);
    // Simulate upgrading a database created before lifetime totals existed.
    sql.exec('DELETE FROM monitor_state');
    sql.exec('DELETE FROM hourly WHERE hour < 0');
    sql.exec('DELETE FROM relay_usage WHERE hour < 0');
    const upgraded = new Monitor(sql, baseCfg.monitor, () => now);
    const totals = upgraded.summary('all');
    expect(totals.totals.requests).toBe(3);
    expect(totals.requestActivity.reduce((sum, row) => sum + row.requests, 0)).toBe(8);
    expect(totals.series).toEqual([]);
    now += 31 * 86_400_000;
    upgraded.prune();
    expect(upgraded.summary('30d').totals.requests).toBe(0);
    expect(new Monitor(sql, baseCfg.monitor, () => now).summary('all').relayUsage).toEqual(totals.relayUsage);
  } finally {
    db.close();
  }
});

test('limits Telegram tests, deduplicates openings and sends quota threshold and recovery once', async () => {
  const db = new Database(':memory:');
  try {
    const sql = { exec: (text: string, ...params: (number | string | null)[]) =>
      db.query(text).all(...params) as Record<string, unknown>[] };
    let now = Date.UTC(2026, 11, 25);
    const delivered: string[] = [];
    const fakeFetch = async (_url: string, init: RequestInit) => {
      expect(init.redirect).toBe('manual');
      const { chat_id, text } = JSON.parse(String(init?.body)) as { chat_id: string; text: string };
      expect(chat_id).toBe('42');
      delivered.push(text);
      return Response.json({ ok: true });
    };
    expect(new TelegramNotifications(sql, undefined, '42').configurationError).toBe('telegram_bot_token_missing');
    expect(new TelegramNotifications(sql, 'bot123:fake_test_key', '42').configurationError).toBe('telegram_bot_token_format');
    expect(new TelegramNotifications(sql, '123:fake_test_key', undefined).configurationError).toBe('telegram_chat_id_missing');
    expect(new TelegramNotifications(sql, '123:fake_test_key', 'invalid').configurationError).toBe('telegram_chat_id_format');
    const rejection = new TelegramNotifications(sql, '123:fake_test_key', '42', () => now, async () =>
      Response.json({ ok: false, description: 'Unauthorized' }, { status: 401 }));
    expect(await rejection.send('test')).toBe('telegram_token_rejected');
    const missingChat = new TelegramNotifications(sql, '123:fake_test_key', '42', () => now, async () =>
      Response.json({ ok: false, description: 'Bad Request: chat not found' }, { status: 400 }));
    expect(await missingChat.send('test')).toBe('telegram_chat_unreachable');
    const invalidResponse = new TelegramNotifications(sql, '123:fake_test_key', '42', () => now, async () =>
      new Response('Forbidden', { status: 403 }));
    expect(await invalidResponse.send('test')).toBe('telegram_invalid_response');
    const redirect = new TelegramNotifications(sql, '123:fake_test_key', '42', () => now, async () =>
      new Response(null, { status: 302, headers: { Location: 'https://example.com' } }));
    expect(await redirect.send('test')).toBe('telegram_invalid_response');
    const telegram = new TelegramNotifications(sql, ' 123:fake_test_key\r\n', 42, () => now, fakeFetch);
    expect(telegram.claimOpening('id')).toBe(true);
    expect(telegram.claimOpening('id')).toBe(false);
    expect(Array.from({ length: 4 }, () => telegram.claimTest())).toEqual([true, true, true, false]);
    now += 60_000;
    expect(telegram.claimTest()).toBe(true);
    const day = Date.UTC(2026, 11, 25);
    await telegram.checkQuota(day, 69, 100, '');
    await telegram.checkQuota(day, 70, 100, 'hell2k: 70 bytes');
    await telegram.checkQuota(day, 90, 100, '');
    await telegram.checkQuota(day + 86_400_000, 0, 100, '');
    await telegram.checkQuota(day + 86_400_000, 0, 100, '');
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toContain('70%');
    expect(delivered[1]).toContain('reset');
  } finally {
    db.close();
  }
});

test('enforces per-IP and global daily quotas across restarts', async () => {
  const db = new Database(':memory:');
  try {
    let now = Date.UTC(2026, 11, 25, 12);
    const sql = { exec: (text: string, ...params: (number | string | null)[]) =>
      db.query(text).all(...params) as Record<string, unknown>[] };
    const budget = new RelayBudget(sql, () => now);
    const perIp = 5 * 1024 * 1024;
    const globalCap = 512 * 1024 * 1024;
    const ip = '192.0.2.1';
    const key = await budget.networkKey(ip);
    expect(budget.reserve(key, perIp)).toBeNull();
    expect(budget.reserve(key, 1)).toBe('ip_bytes');
    const fullQuotas = Math.floor(globalCap / perIp);
    for (let i = 2; i <= fullQuotas; i++) {
      expect(budget.reserve(await budget.networkKey(`192.0.2.${i}`), perIp)).toBeNull();
    }
    const restarted = new RelayBudget(sql, () => now);
    expect(await restarted.networkKey(ip)).toBe(key);
    expect(restarted.reserve(key, 1)).toBe('ip_bytes');
    const lastKey = await restarted.networkKey(`192.0.2.${fullQuotas + 1}`);
    expect(restarted.reserve(lastKey, globalCap % perIp)).toBeNull();
    expect(restarted.reserve(lastKey, 1)).toBe('global_bytes');
    expect(sql.exec('SELECT quota_key FROM relay_daily_usage WHERE quota_key = ?', ip)).toEqual([]);
    now = Date.UTC(2026, 11, 26);
    restarted.prune();
    expect(sql.exec('SELECT quota_key FROM relay_daily_usage')).toEqual([]);
    expect(restarted.reserve(key, perIp)).toBeNull();

    const tomorrow = Date.UTC(2026, 11, 27);
    db.run('CREATE TABLE relay_daily_budget (day INTEGER PRIMARY KEY, bytes INTEGER NOT NULL)');
    db.run('INSERT INTO relay_daily_budget (day, bytes) VALUES (?, ?)', [tomorrow, 512 * 1024 * 1024]);
    now = tomorrow;
    const migrated = new RelayBudget(sql, () => now);
    expect(migrated.reserve(key, 1)).toBe('global_bytes');
  } finally {
    db.close();
  }
});

async function openWs(url: string): Promise<{ ws: WebSocket; next: () => Promise<Record<string, unknown>> }> {
  const queue: Record<string, unknown>[] = [];
  const waiters: ((msg: Record<string, unknown>) => void)[] = [];
  const ws = new WebSocket(url);
  ws.onmessage = ev => {
    const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  };
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error('ws open failed'));
  });
  return {
    ws,
    next: () =>
      queue.length
        ? Promise.resolve(queue.shift()!)
        : new Promise<Record<string, unknown>>((res, rej) => {
            const t = setTimeout(() => rej(new Error('ws message timeout')), 4000);
            waiters.push(m => {
              clearTimeout(t);
              res(m);
            });
          }),
  };
}

describe('Bun server end-to-end', () => {
  test('shares an API budget between room creation and WebSocket admission', async () => {
    const srv = startServer({ config: baseCfg, port: 0 });
    try {
      expect((await fetch(`${srv.url}/v1/games/hell2k/health`)).status).toBe(200);
      for (let i = 0; i < baseCfg.limits.connectionsPerIpPerMinute - 1; i++) {
        expect((await fetch(`${srv.url}/v1/games/hell2k/rooms`, { method: 'POST', body: 'invalid' })).status).toBe(400);
      }
      await expect(openWs(`${srv.url.replace(/^http/, 'ws')}/v1/games/hell2k/rooms/K7M4QP`)).rejects.toThrow('ws open failed');
      expect((await fetch(`${srv.url}/v1/games/bomb2k5/rooms`, { method: 'POST' })).status).toBe(429);
    } finally {
      await srv.close();
    }
  });

  test('Memory Card relay, paired rendezvous, and monitor', async () => {
    const srv = startServer({ config: baseCfg, port: 0, monitorToken: 'test-token-123', tickMs: 100 });
    const base = `${srv.url}/v1/games/hell2k`;
    const wsBase = base.replace(/^http/, 'ws');
    const post = (body: string) => fetch(`${base}/rooms`, {
      method: 'POST',
      body,
    });
    try {
      // 1. Health and route scope
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true, service: 'hell2k-server', relayVersion: 1 });
      expect((await fetch(`${srv.url}/v1/health`)).status).toBe(404);
      expect((await fetch(`${srv.url}/v2/health`)).status).toBe(404);

      expect((await fetch(`${srv.url}/api/health`)).status).toBe(404);

      // 2. Short-code Memory Card room
      const created = await (await post('{"kind":"memory-card"}')).json() as { code: string; kind: string; role: string; hostKey: string };
      expect(created.code.length).toBe(6);
      expect(created.kind).toBe('memory-card');
      expect(created.role).toBe('host');
      expect((await post(' '.repeat(1025))).status).toBe(413);

      const host = await openWs(`${wsBase}/rooms/${created.code}?v=1&key=${created.hostKey}`);
      expect(await host.next()).toMatchObject({ r: 'hello', kind: 'memory-card', role: 'host' });

      const guest = await openWs(`${wsBase}/rooms/${created.code}`);
      expect(await guest.next()).toMatchObject({ r: 'hello', kind: 'memory-card', role: 'guest', link: 'g1' });
      expect(await host.next()).toEqual({ r: 'join', link: 'g1' });

      // Relay opaque E2EE payload both ways + record mc_transfer metric
      host.ws.send(JSON.stringify({ r: 'm', link: 'g1', m: encryptedFrame() }));
      expect(await guest.next()).toEqual({ r: 'm', m: encryptedFrame() });
      guest.ws.send(JSON.stringify({ r: 'm', m: encryptedFrame() }));
      expect(await host.next()).toEqual({ r: 'm', link: 'g1', m: encryptedFrame() });
      host.ws.send(JSON.stringify({ r: 'note', kind: 'mc_transfer' }));

      // 3. Paired symmetric rendezvous (first device gets host, second gets guest)
      const pairId = '0123456789abcdef0123456789abcdef';
      const p1 = await (await post(JSON.stringify({ kind: 'memory-card', pairId }))).json() as { code: string; role: string; hostKey?: string };
      expect(p1.role).toBe('host');
      expect(p1.code).toBe(`P${pairId}`);

      const p2 = await (await post(JSON.stringify({ kind: 'memory-card', pairId }))).json() as { code: string; role: string; hostKey?: string };
      expect(p2.role).toBe('guest');
      expect(p2.hostKey).toBeUndefined();

      // Ad-Hoc and lobby routes are outside the save relay.
      const adhoc = await post('{"kind":"adhoc"}');
      expect(adhoc.status).toBe(400);
      expect((await fetch(`${srv.url}/lobbies`)).status).toBe(404);

      // 5. Monitor dashboard & APIs
      expect((await fetch(`${srv.url}/monitor/api/live`)).status).toBe(401);
      const auth = { Authorization: 'Bearer test-token-123' };
      await fetch(`${srv.url}/v1/games/bomb2k5/rooms`, { method: 'POST' });
      const live = (await (await fetch(`${srv.url}/monitor/api/live`, { headers: auth })).json()) as {
        memoryCardRooms: number;
        requestsToday: number;
        relayUsage: { apiVersion: string; gameId: string | null; requests: number; bytes: number }[];
      };
      expect(live.memoryCardRooms).toBeGreaterThanOrEqual(1);
      expect(live.requestsToday).toBeGreaterThan(0);
      expect(live.relayUsage).toContainEqual({ apiVersion: 'v1', gameId: 'bomb2k5', requests: 1, bytes: 0 });

      host.ws.close();
      guest.ws.close();
      await new Promise(r => setTimeout(r, 50));

      const summary = (await (await fetch(`${srv.url}/monitor/api/summary?range=day`, { headers: auth })).json()) as {
        totals: Record<string, number>;
      };
      expect(summary.totals.mc_transfer).toBe(1);
      expect(summary.totals.relayed).toBeGreaterThanOrEqual(1);
    } finally {
      await srv.close();
    }
  });
});
