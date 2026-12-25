// Unified relay protocol v1 for hell2k:
//   - kind = 'memory-card': ephemeral 2-peer E2EE savegame sync (short code or paired rendezvous)
//   - kind = 'adhoc':       2..4-peer PSP Ad-Hoc multiplayer (trinket trading, GameMode, Job Share)
// The relay validates the peer envelope. Encrypted contents remain opaque and ephemeral.

import type { RoomKind } from './config';

export const RELAY_VERSION = 1;

export interface RelayScope {
  readonly apiVersion: `v${number}`;
  readonly gameId: string;
}

export function roomId(code: string, scope: RelayScope): string {
  return `${scope.apiVersion}/${scope.gameId}/${code}`;
}

export type CloseReason =
  | 'host_left'
  | 'expired'
  | 'idle'
  | 'full'
  | 'not_found'
  | 'limit'
  | 'busy'
  | 'version'
  | 'bad_frame';

export type LinkPath = 'relay' | 'direct';

export type NoteKind = 'mc_transfer' | 'match_start' | 'match_end' | 'late_join';

export interface Listing {
  readonly host: string;
  /** Ad-Hoc activity mode, e.g. 'trinket-trade', 'gamemode', 'job-share'. */
  readonly mode: string;
  readonly title: string;
  readonly free: number;
  readonly players: number;
  readonly inMatch: boolean;
}

export interface LobbyRoom extends Listing {
  readonly code: string;
  readonly at: number;
}

export interface LobbiesAnswer {
  readonly rooms: readonly LobbyRoom[];
  readonly playing: { readonly rooms: number; readonly players: number };
}

export type HostFrame =
  | { r: 'm'; link: string; m: unknown }
  | { r: 'sig'; link: string; s: unknown }
  | { r: 'direct'; link: string }
  | { r: 'drop'; link: string }
  | { r: 'path'; link: string; path: LinkPath }
  | { r: 'note'; kind: NoteKind; players?: number }
  | { r: 'list'; listing: Listing | null };

export type GuestFrame =
  | { r: 'm'; m: unknown }
  | { r: 'sig'; s: unknown }
  | { r: 'direct' };

export type ServerFrame =
  | { r: 'hello'; v: number; kind: RoomKind; role: 'host' | 'guest'; link?: string }
  | { r: 'closed'; reason: CloseReason }
  | { r: 'join'; link: string }
  | { r: 'gone'; link: string }
  | { r: 'm'; link?: string; m: unknown }
  | { r: 'sig'; link?: string; s: unknown }
  | { r: 'direct'; link?: string };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const LINK = /^g[1-9][0-9]{0,5}$/;
const isLink = (v: unknown): v is string => typeof v === 'string' && LINK.test(v);
const NOTES: readonly NoteKind[] = ['mc_transfer', 'match_start', 'match_end', 'late_join'];

function base64ByteLength(value: unknown): number {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return -1;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return value.length / 4 * 3 - padding;
}

export function validPeerEnvelope(value: unknown): boolean {
  if (!isObject(value)) return false;
  const keys = Object.keys(value).length;
  if (value.t === 'enc') {
    return keys === 3 && base64ByteLength(value.iv) === 12 && base64ByteLength(value.ct) >= 16;
  }
  if (base64ByteLength(value.nonce) !== 16 || typeof value.device !== 'string' || value.device.length > 128) return false;
  if (value.t === 'pair_resume') return keys === 3;
  return value.t === 'pair_hello' && keys === 4 && base64ByteLength(value.pub) === 65;
}

export function parseHostFrame(text: string): HostFrame | null {
  const f = parseJson(text);
  if (!f) return null;
  switch (f.r) {
    case 'm':
      return isLink(f.link) && 'm' in f ? { r: 'm', link: f.link, m: f.m } : null;
    case 'sig':
      return isLink(f.link) && 's' in f ? { r: 'sig', link: f.link, s: f.s } : null;
    case 'direct':
      return isLink(f.link) ? { r: 'direct', link: f.link } : null;
    case 'drop':
      return isLink(f.link) ? { r: 'drop', link: f.link } : null;
    case 'path':
      return isLink(f.link) && (f.path === 'relay' || f.path === 'direct')
        ? { r: 'path', link: f.link, path: f.path }
        : null;
    case 'note': {
      if (!NOTES.includes(f.kind as NoteKind)) return null;
      if (f.players === undefined) return { r: 'note', kind: f.kind as NoteKind };
      return Number.isInteger(f.players) && (f.players as number) >= 0 && (f.players as number) <= 16
        ? { r: 'note', kind: f.kind as NoteKind, players: f.players as number }
        : null;
    }
    case 'list': {
      if (f.listing === null) return { r: 'list', listing: null };
      const listing = parseListing(f.listing);
      return listing ? { r: 'list', listing } : null;
    }
    default:
      return null;
  }
}

const SEATS_MAX = 4;
const LISTING_KEYS = ['host', 'mode', 'title', 'free', 'players', 'inMatch'];
const nonEmptyText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= max;
const validSeats = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= 0 && (v as number) <= SEATS_MAX;

export function parseListing(v: unknown): Listing | null {
  if (!isObject(v) || Object.keys(v).some(k => !LISTING_KEYS.includes(k))) return null;
  if (
    !nonEmptyText(v.host, 24) ||
    !nonEmptyText(v.mode, 32) ||
    !nonEmptyText(v.title, 80) ||
    !validSeats(v.free) ||
    !validSeats(v.players) ||
    typeof v.inMatch !== 'boolean'
  ) {
    return null;
  }
  return {
    host: v.host,
    mode: v.mode,
    title: v.title,
    free: v.free,
    players: v.players,
    inMatch: v.inMatch,
  };
}

export function parseGuestFrame(text: string): GuestFrame | null {
  const f = parseJson(text);
  if (!f) return null;
  switch (f.r) {
    case 'm':
      return 'm' in f ? { r: 'm', m: f.m } : null;
    case 'sig':
      return 's' in f ? { r: 'sig', s: f.s } : null;
    case 'direct':
      return { r: 'direct' };
    default:
      return null;
  }
}

export function parseServerFrame(text: string): ServerFrame | null {
  const f = parseJson(text);
  if (!f) return null;
  const link = f.link === undefined ? undefined : isLink(f.link) ? f.link : null;
  if (link === null) return null;
  switch (f.r) {
    case 'hello':
      return typeof f.v === 'number' &&
        (f.kind === 'memory-card' || f.kind === 'adhoc') &&
        (f.role === 'host' || f.role === 'guest')
        ? { r: 'hello', v: f.v, kind: f.kind, role: f.role, link }
        : null;
    case 'closed':
      return typeof f.reason === 'string' ? { r: 'closed', reason: f.reason as CloseReason } : null;
    case 'join':
    case 'gone':
      return link ? { r: f.r, link } : null;
    case 'm':
      return 'm' in f ? { r: 'm', link, m: f.m } : null;
    case 'sig':
      return 's' in f ? { r: 'sig', link, s: f.s } : null;
    case 'direct':
      return { r: 'direct', link };
    default:
      return null;
  }
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return isObject(v) && typeof v.r === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** Crockford-like Base32 without ambiguous 0/O or 1/I/L characters (32^6 ≈ 1.07 billion codes). */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SHORT_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
const PAIR_ID_RE = /^[0-9a-f]{32}$/;
const PAIR_CODE_RE = /^P[0-9a-f]{32}$/;

export function newRoomCode(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

export function pairCodeFromId(pairId: string): string | null {
  const clean = pairId.trim().toLowerCase();
  return PAIR_ID_RE.test(clean) ? `P${clean}` : null;
}

export function normalizeRoomCode(raw: string): string | null {
  const trimmed = raw.trim();
  if (PAIR_CODE_RE.test(trimmed)) return trimmed;
  const upper = trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (SHORT_CODE_RE.test(upper)) return upper;
  return null;
}

export interface CreateRoomRequest {
  readonly kind: RoomKind;
  readonly pairCode?: string;
}

export function parseCreateRoomBody(body: unknown): CreateRoomRequest | null {
  if (body === undefined || body === null) return { kind: 'memory-card' };
  if (!isObject(body)) return null;
  if (Object.keys(body).some(key => key !== 'kind' && key !== 'pairId')) return null;
  const kindRaw = body.kind ?? 'memory-card';
  if (kindRaw !== 'memory-card') return null;
  if (body.pairId !== undefined) {
    if (typeof body.pairId !== 'string') return null;
    const pairCode = pairCodeFromId(body.pairId);
    if (!pairCode) return null;
    return { kind: 'memory-card', pairCode };
  }
  return { kind: kindRaw };
}
