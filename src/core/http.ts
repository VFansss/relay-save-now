// Shared HTTP formatting helpers for both Bun and Cloudflare adapters.

import { gamePolicy, type RoomKind } from './config';
import type { LimitKind } from './limits';
import type { ApiAnswer } from './monitor-api';
import { normalizeRoomCode, parseCreateRoomBody, RELAY_VERSION, type RelayScope } from './protocol';

export const CORS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
};

export const HEALTH: ApiAnswer = {
  status: 200,
  type: 'application/json; charset=utf-8',
  body: JSON.stringify({ ok: true, service: 'hell2k-server', relayVersion: 1 }),
};

const json = (status: number, value: unknown): ApiAnswer => ({
  status,
  type: 'application/json; charset=utf-8',
  body: JSON.stringify(value),
});

export interface RoomCreatedPayload {
  readonly code: string;
  readonly kind: RoomKind;
  readonly role: 'host' | 'guest';
  readonly hostKey?: string;
}

export function roomAnswer(r: RoomCreatedPayload | { refused: LimitKind }): ApiAnswer {
  if ('refused' in r) {
    return json(r.refused === 'daily' ? 503 : 429, { refused: r.refused });
  }
  const body =
    r.role === 'host'
      ? { code: r.code, kind: r.kind, role: 'host', hostKey: r.hostKey }
      : { code: r.code, kind: r.kind, role: 'guest' };
  return json(200, body);
}

export function relayRoute(url: URL): { path: string; version: number; scope: RelayScope } | null {
  const scoped = /^\/v1\/games\/([a-z0-9][a-z0-9-]*)(\/.*)$/.exec(url.pathname);
  const gameId = scoped?.[1];
  const path = scoped?.[2];
  if (!gameId || !path || !gamePolicy(gameId)) return null;
  const queryVersion = url.searchParams.get('v');
  if (queryVersion !== null && queryVersion !== String(RELAY_VERSION)) return null;
  return {
    path,
    version: RELAY_VERSION,
    scope: { apiVersion: 'v1', gameId },
  };
}

const MAX_CREATE_BODY_BYTES = 1024;

export async function readRoomRequest(request: Request): Promise<NonNullable<ReturnType<typeof parseCreateRoomBody>> | ApiAnswer> {
  const parsed = await readJsonBody(request, MAX_CREATE_BODY_BYTES);
  if ('status' in parsed) return parsed;
  return parseCreateRoomBody(parsed.value) ?? json(400, { error: 'bad_request' });
}

export async function readJsonBody(request: Request, maxBytes: number): Promise<{ value: unknown } | ApiAnswer> {
  const body = request.body;
  if (!body) return { value: undefined };
  const reader = body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > bytes.byteLength) {
        void reader.cancel().catch(() => undefined);
        return json(413, { error: 'body_too_large' });
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
    return { value: text.trim() ? JSON.parse(text) : undefined };
  } catch {
    return json(400, { error: 'bad_json' });
  } finally {
    reader.releaseLock();
  }
}

/** Extracts and validates room code from `/rooms/<code>`, or returns null. */
export function roomPath(pathname: string): string | null {
  const m = pathname.match(/^\/rooms\/([^/]+)$/);
  if (!m?.[1]) return null;
  return normalizeRoomCode(m[1]);
}
