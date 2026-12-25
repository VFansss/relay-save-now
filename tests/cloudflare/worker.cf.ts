import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testProtocols, testTicket, TEST_TICKET_SECRET } from '../tickets';

const SERVER_DIR = resolve(import.meta.dirname, '../..');
const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;
const TOKEN = 'cf-test-monitor-token';

let proc: ChildProcess | null = null;
let stateDir: string | null = null;

async function waitForReady(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/v1/games/hell2k/health`);
      if (r.ok) return;
    } catch {
      // still booting
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('wrangler dev did not become ready in time');
}

async function openWs(url: string): Promise<{ ws: WebSocket; next: () => Promise<Record<string, unknown>> }> {
  const queue: Record<string, unknown>[] = [];
  const waiters: ((msg: Record<string, unknown>) => void)[] = [];
  const ws = new WebSocket(url, await testProtocols(url));
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  await new Promise<void>((res, rej) => {
    ws.addEventListener('open', () => res(), { once: true });
    ws.addEventListener('error', () => rej(new Error('ws open failed')), { once: true });
  });
  return {
    ws,
    next: () =>
      queue.length
        ? Promise.resolve(queue.shift()!)
        : new Promise<Record<string, unknown>>((res, rej) => {
            const t = setTimeout(() => rej(new Error('ws timeout')), 5000);
            waiters.push(m => {
              clearTimeout(t);
              res(m);
            });
          }),
  };
}

describe('Cloudflare Worker + Durable Objects integration (wrangler dev)', () => {
  beforeAll(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'relay-save-now-test-'));
    proc = spawn(
      process.execPath,
      [
        resolve(SERVER_DIR, 'node_modules/wrangler/bin/wrangler.js'),
        'dev', '--port', String(PORT), '--persist-to', stateDir, '--var', `MONITOR_TOKEN:${TOKEN}`,
        '--var', `RELAY_TICKET_SECRET:${TEST_TICKET_SECRET}`,
      ],
      { cwd: SERVER_DIR, stdio: 'ignore' },
    );
    await waitForReady();
  });

  afterAll(async () => {
    if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit');
      proc.kill();
      await exited;
    }
    if (stateDir) await rm(stateDir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('attributes game-scoped traffic and isolates paired rooms between games', async () => {
    const root = '/v1/games/hell2k';
    const pairId = 'c0dec0dec0dec0dec0dec0dec0dec0de';
    const create = async (gameId: string) => {
      const response = await fetch(`${BASE}/v1/games/${gameId}/rooms`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await testTicket(gameId, { op: 'create' })}` },
        body: JSON.stringify({ pairId }),
      });
      expect(response.status).toBe(200);
      return await response.json() as { code: string; role: string; hostKey?: string };
    };
    expect((await fetch(`${BASE}/health`)).status).toBe(404);
    expect((await fetch(`${BASE}/v1/rooms`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${BASE}/v1/games/unregistered/health`)).status).toBe(404);
    expect((await fetch(`${BASE}${root}/rooms`, { method: 'POST' })).status).toBe(401);
    const wrongGame = await testTicket('bdu2k5', { op: 'create' });
    expect((await fetch(`${BASE}${root}/rooms`, { method: 'POST', headers: { Authorization: `Bearer ${wrongGame}` } })).status).toBe(401);
    expect((await fetch(`${BASE}/monitor/api/live`)).status).toBe(401);
    const created = await create('hell2k');
    expect(created.role).toBe('host');
    expect(await create('bdu2k5')).toMatchObject({ role: 'host', code: created.code });
    expect(await create('hell2k')).toMatchObject({ role: 'guest', code: created.code });

    const host = await openWs(`${WS_BASE}${root}/rooms/${created.code}?key=${created.hostKey}`);
    const guest = await openWs(`${WS_BASE}${root}/rooms/${created.code}`);
    try {
      expect(await host.next()).toMatchObject({ r: 'hello', role: 'host' });
      expect(await guest.next()).toMatchObject({ r: 'hello', role: 'guest' });
      expect(await host.next()).toMatchObject({ r: 'join', link: 'g1' });
      const payload = { summary: '測定' };
      host.ws.send(JSON.stringify({ r: 'm', link: 'g1', m: payload }));
      const forwarded = await guest.next();
      expect(forwarded).toEqual({ r: 'm', m: payload });
      const bytes = Buffer.byteLength(JSON.stringify(forwarded));
      host.ws.close();

      const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
      await expect.poll(async () => {
        const response = await fetch(`${BASE}/monitor/api/summary?range=7d`, auth);
        const summary = await response.json() as { relayUsage: unknown[] };
        return summary.relayUsage;
      }).toEqual(expect.arrayContaining([
        { apiVersion: 'v1', gameId: 'hell2k', requests: 4, bytes },
        { apiVersion: 'v1', gameId: 'bdu2k5', requests: 1, bytes: 0 },
      ]));
    } finally {
      host.ws.close();
      guest.ws.close();
    }
  });
});
