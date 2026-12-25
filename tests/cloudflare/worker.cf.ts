import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SERVER_DIR = resolve(import.meta.dirname, '../..');
const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;
const TOKEN = 'cf-test-monitor-token';

let proc: ChildProcess | null = null;
let stateDir: string | null = null;
let wranglerOutput = '';

async function waitForReady(timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc?.exitCode !== null || proc?.signalCode !== null) break;
    try {
      const r = await fetch(`${BASE}/v1/games/hell2k/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch {
      // still booting
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`wrangler dev did not become ready\n${wranglerOutput}`);
}

async function openWs(url: string): Promise<{ ws: WebSocket; next: () => Promise<Record<string, unknown>> }> {
  const queue: Record<string, unknown>[] = [];
  const waiters: ((msg: Record<string, unknown>) => void)[] = [];
  const ws = new WebSocket(url);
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
      ],
      { cwd: SERVER_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    for (const stream of [proc.stdout, proc.stderr]) {
      stream?.setEncoding('utf8').on('data', chunk => { wranglerOutput = (wranglerOutput + chunk).slice(-6000); });
    }
    await waitForReady();
  }, 50_000);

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
        body: JSON.stringify({ pairId }),
      });
      expect(response.status).toBe(200);
      return await response.json() as { code: string; role: string; hostKey?: string };
    };
    expect((await fetch(`${BASE}/health`)).status).toBe(404);
    expect((await fetch(`${BASE}/v1/rooms`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${BASE}/v1/games/unregistered/health`)).status).toBe(404);
    await expect(openWs(`${WS_BASE}${root}/rooms/K7M4QP`)).rejects.toThrow('ws open failed');
    expect((await fetch(`${BASE}/monitor/api/live`)).status).toBe(401);
    expect((await fetch(`${BASE}/monitor/api/notifications/test`, { method: 'POST' })).status).toBe(401);
    const testWithoutTelegram = await fetch(`${BASE}/monitor/api/notifications/test`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(testWithoutTelegram.status).toBe(503);
    expect(await testWithoutTelegram.json()).toEqual({ error: 'telegram_bot_token_missing' });
    const paired = await Promise.all([create('hell2k'), create('hell2k')]);
    expect(paired.map(room => room.role).sort()).toEqual(['guest', 'host']);
    const created = paired.find(room => room.role === 'host')!;
    expect(paired.every(room => room.code === created.code)).toBe(true);
    expect(await create('bomb2k5')).toMatchObject({ role: 'host', code: created.code });

    const host = await openWs(`${WS_BASE}${root}/rooms/${created.code}?key=${created.hostKey}`);
    const guest = await openWs(`${WS_BASE}${root}/rooms/${created.code}`);
    try {
      expect(await host.next()).toMatchObject({ r: 'hello', role: 'host' });
      expect(await guest.next()).toMatchObject({ r: 'hello', role: 'guest' });
      expect(await host.next()).toMatchObject({ r: 'join', link: 'g1' });
      const payload = { t: 'pair_resume', nonce: 'AAAAAAAAAAAAAAAAAAAAAA==', device: '測定' };
      host.ws.send(JSON.stringify({ r: 'm', link: 'g1', m: payload }));
      const forwarded = await guest.next();
      expect(forwarded).toEqual({ r: 'm', m: payload });
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const clear = new TextEncoder().encode('synthetic save');
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, clear);
      const envelope = { t: 'enc', iv: Buffer.from(iv).toString('base64'), ct: Buffer.from(ct).toString('base64') };
      host.ws.send(JSON.stringify({ r: 'm', link: 'g1', m: envelope }));
      const encrypted = await guest.next();
      expect(encrypted).toEqual({ r: 'm', m: envelope });
      const received = encrypted.m as typeof envelope;
      const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: Uint8Array.from(Buffer.from(received.iv, 'base64')) },
        key, Uint8Array.from(Buffer.from(received.ct, 'base64')),
      );
      expect(new TextDecoder().decode(decrypted)).toBe('synthetic save');
      const bytes = Buffer.byteLength(JSON.stringify(forwarded)) + Buffer.byteLength(JSON.stringify(encrypted));
      guest.ws.send(JSON.stringify({ r: 'm', m: { t: 'upload', data: 'plaintext' } }));
      expect(await guest.next()).toEqual({ r: 'closed', reason: 'bad_frame' });
      host.ws.close();

      const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
      await expect.poll(async () => {
        const response = await fetch(`${BASE}/monitor/api/summary?range=7d`, auth);
        const summary = await response.json() as { relayUsage: unknown[] };
        return summary.relayUsage;
      }).toEqual(expect.arrayContaining([
        { apiVersion: 'v1', gameId: 'hell2k', requests: 5, bytes },
        { apiVersion: 'v1', gameId: 'bomb2k5', requests: 1, bytes: 0 },
      ]));
    } finally {
      host.ws.close();
      guest.ws.close();
    }
  });
});
