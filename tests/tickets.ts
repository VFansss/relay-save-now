import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';

export const TEST_TICKET_SECRET = 'local-test-relay-ticket-signing-key-only';

export function testTicket(gameId: string, claims: { op: 'create' } | { op: 'join'; room: string; role: 'host' | 'guest' }): Promise<string> {
  return new SignJWT({ gameId, ...claims })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('relay-save-now')
    .setAudience('relay-save-now/v1')
    .setIssuedAt()
    .setExpirationTime('60s')
    .setJti(randomUUID())
    .sign(new TextEncoder().encode(TEST_TICKET_SECRET));
}

export async function testProtocols(address: string): Promise<string[]> {
  const url = new URL(address);
  const [, , , gameId, , room] = url.pathname.split('/');
  if (!gameId || !room) throw new Error('Expected a game-scoped room URL');
  const ticket = await testTicket(gameId, { op: 'join', room, role: url.searchParams.has('key') ? 'host' : 'guest' });
  return ['relay-v1', `ticket.${ticket}`];
}
