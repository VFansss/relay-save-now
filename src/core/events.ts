// Monitor event & metric shapes. Strictly zero PII: no IPs, player names, or save bytes.

import type { RoomKind } from './config';
import type { RelayScope } from './protocol';

export type MonitorEventKind =
  | 'room_open'
  | 'room_close'
  | 'guest_join'
  | 'guest_leave'
  | 'mc_transfer'
  | 'path_direct'
  | 'path_relay'
  | 'path_fallback'
  | 'match_start'
  | 'match_end'
  | 'late_join'
  | 'limit'
  | 'error';

export interface MonitorEvent {
  readonly at: number;
  readonly kind: MonitorEventKind;
  readonly detail?: string;
}

export interface Counts {
  requests: number;
  relayed: number;
  bytes: number;
}

export interface RoomLive {
  readonly kind: RoomKind;
  readonly guests: number;
  readonly direct: number;
  readonly relay: number;
}

export interface RoomReport {
  readonly room: string;
  readonly allocation?: string;
  readonly scope: RelayScope;
  readonly at: number;
  readonly counts: Counts;
  readonly events: readonly MonitorEvent[];
  readonly live: RoomLive | null;
}

export const noCounts = (): Counts => ({ requests: 0, relayed: 0, bytes: 0 });
