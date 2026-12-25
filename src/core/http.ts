// Shared HTTP formatting helpers for both Bun and Cloudflare adapters.

import type { RoomKind } from './config';
import type { LimitKind } from './limits';
import type { ApiAnswer } from './monitor-api';
import { normalizeRoomCode, RELAY_VERSION } from './protocol';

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

export function relayRoute(url: URL): { path: string; version: number } {
  const prefix = `/v${RELAY_VERSION}`;
  const versioned = url.pathname.startsWith(`${prefix}/`);
  const queryVersion = url.searchParams.get('v');
  return {
    path: versioned ? url.pathname.slice(prefix.length) : url.pathname,
    version: versioned && queryVersion === null ? RELAY_VERSION : Number(queryVersion),
  };
}

/** Extracts and validates room code from `/rooms/<code>`, or returns null. */
export function roomPath(pathname: string): string | null {
  const m = pathname.match(/^\/rooms\/([^/]+)$/);
  if (!m?.[1]) return null;
  return normalizeRoomCode(m[1]);
}
