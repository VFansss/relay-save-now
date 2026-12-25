// Per-network sliding windows and per-link token buckets.
// Request and room limits use ephemeral in-memory keys.

import type { NetworkLimits } from './config';
import type { RelayBudgetLimit } from './relay-budget';

export type LimitKind =
  | 'rooms_per_hour'
  | 'open_rooms'
  | 'connections'
  | 'rate'
  | 'size'
  | 'session_bytes'
  | RelayBudgetLimit
  | 'join_attempts'
  | 'guests'
  | 'daily';

const HOUR = 3_600_000;
const MINUTE = 60_000;

class SlidingWindow {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly ms: number) {}

  count(key: string, now: number): number {
    const list = (this.hits.get(key) ?? []).filter(t => t > now - this.ms);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list.length;
  }

  add(key: string, now: number): void {
    const list = this.hits.get(key) ?? [];
    list.push(now);
    this.hits.set(key, list);
  }

  sweep(now: number): void {
    for (const key of [...this.hits.keys()]) this.count(key, now);
  }
}

export class Gate {
  private readonly rooms = new SlidingWindow(HOUR);
  private readonly connections = new SlidingWindow(MINUTE);
  private readonly open = new Map<string, number>();
  private readonly owners = new Map<string, { ip: string; expiresAt: number }>();

  constructor(private readonly limits: NetworkLimits) {}

  room(ip: string, code: string, now: number): LimitKind | null {
    if (this.rooms.count(ip, now) >= this.limits.roomsPerIpPerHour) return 'rooms_per_hour';
    if ((this.open.get(ip) ?? 0) >= this.limits.openRoomsPerIp) {
      for (const [id, owner] of this.owners) {
        if (owner.ip === ip && owner.expiresAt <= now) this.roomClosed(id);
      }
    }
    if ((this.open.get(ip) ?? 0) >= this.limits.openRoomsPerIp) return 'open_rooms';
    this.rooms.add(ip, now);
    this.open.set(ip, (this.open.get(ip) ?? 0) + 1);
    this.owners.set(code, { ip, expiresAt: now + this.limits.memoryCard.roomMaxMs });
    return null;
  }

  roomClosed(code: string): void {
    const owner = this.owners.get(code);
    if (!owner) return;
    const { ip } = owner;
    this.owners.delete(code);
    const n = (this.open.get(ip) ?? 0) - 1;
    if (n > 0) this.open.set(ip, n);
    else this.open.delete(ip);
  }

  connect(ip: string, now: number): LimitKind | null {
    if (this.connections.count(ip, now) >= this.limits.connectionsPerIpPerMinute) return 'connections';
    this.connections.add(ip, now);
    return null;
  }

  sweep(now: number): void {
    this.rooms.sweep(now);
    this.connections.sweep(now);
    for (const [id, owner] of this.owners) if (owner.expiresAt <= now) this.roomClosed(id);
  }
}

export class Bucket {
  private tokens: number;
  private at: number;

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
    now: number,
  ) {
    this.tokens = burst;
    this.at = now;
  }

  take(now: number): boolean {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
