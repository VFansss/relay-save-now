// Shared HTTP formatting helpers for both Bun and Cloudflare adapters.

import type { RoomKind } from './config';
import type { LimitKind } from './limits';
import type { ApiAnswer } from './monitor-api';
import relayConfig from '../../config/relay.json';
import { LEGACY_SCOPE, normalizeRoomCode, RELAY_VERSION, type RelayScope } from './protocol';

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
  const apiVersion = 'v1';
  const prefix = `/${apiVersion}`;
  const versioned = url.pathname.startsWith(`${prefix}/`);
  const queryVersion = url.searchParams.get('v');
  let path = versioned ? url.pathname.slice(prefix.length) : url.pathname;
  let scope: RelayScope = versioned ? { apiVersion, gameId: null } : LEGACY_SCOPE;
  if (versioned && path.startsWith('/games/')) {
    const scoped = /^\/games\/([a-z0-9][a-z0-9-]*)(\/.*)$/.exec(path);
    const gameId = scoped?.[1];
    const gamePath = scoped?.[2];
    const games: Readonly<Record<string, { enabled: boolean }>> = relayConfig.games;
    if (!gameId || !gamePath || !Object.hasOwn(games, gameId) || !games[gameId]?.enabled) return null;
    path = gamePath;
    scope = { apiVersion, gameId };
  }
  return {
    path,
    version: versioned && queryVersion === null ? RELAY_VERSION : Number(queryVersion),
    scope,
  };
}

/** Extracts and validates room code from `/rooms/<code>`, or returns null. */
export function roomPath(pathname: string): string | null {
  const m = pathname.match(/^\/rooms\/([^/]+)$/);
  if (!m?.[1]) return null;
  return normalizeRoomCode(m[1]);
}
