import { jwtVerify } from 'jose';
import type { RelayScope } from './protocol';

export const RELAY_SUBPROTOCOL = 'relay-v1';
const MAX_TICKET_LENGTH = 2048;
const MAX_TICKET_SECONDS = 120;

type Operation = { op: 'create' } | { op: 'join'; room: string; role: 'host' | 'guest' };

export interface RelayTicket {
  readonly id: string;
  readonly expiresAt: number;
}

export function relayReady(secret: string | undefined): secret is string {
  return Boolean(secret && new TextEncoder().encode(secret).byteLength >= 32);
}

export async function verifyRelayTicket(request: Request, secret: string, scope: RelayScope, operation: Operation): Promise<RelayTicket | null> {
  const headers = request.headers;
  const protocols = headers.get('Sec-WebSocket-Protocol')?.split(',').map(p => p.trim());
  const token = operation.op === 'create'
    ? headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    : protocols?.length === 2 && protocols[0] === RELAY_SUBPROTOCOL && protocols[1]?.startsWith('ticket.')
      ? protocols[1].slice('ticket.'.length)
      : undefined;
  if (!token || token.length > MAX_TICKET_LENGTH) return null;

  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ['HS256'],
      issuer: 'relay-save-now',
      audience: `relay-save-now/${scope.apiVersion}`,
      maxTokenAge: MAX_TICKET_SECONDS,
      requiredClaims: ['iat', 'exp', 'jti'],
    });
    if (typeof payload.jti !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(payload.jti) ||
        typeof payload.exp !== 'number' || typeof payload.iat !== 'number' ||
        payload.exp <= payload.iat || payload.exp - payload.iat > MAX_TICKET_SECONDS ||
        payload.gameId !== scope.gameId || payload.op !== operation.op) return null;
    if (operation.op === 'join' && (payload.room !== operation.room || payload.role !== operation.role)) return null;
    return { id: payload.jti, expiresAt: payload.exp * 1000 };
  } catch {
    return null;
  }
}
