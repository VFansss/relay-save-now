// Room allocation, network limits, and monitor reporting.

import type { RoomKind, ServerConfig } from './config';
import { Gate, type LimitKind } from './limits';
import type { Monitor } from './monitor';
import { newRoomCode, roomId, type RelayScope } from './protocol';
import type { RoomReport, RoomState } from './room';

export type RandomBytes = (n: number) => Uint8Array;

const KEY_BYTES = 16;
const hex = (b: Uint8Array): string => [...b].map(x => x.toString(16).padStart(2, '0')).join('');

export class Hub {
  private readonly gate: Gate;

  constructor(
    private readonly cfg: ServerConfig,
    readonly monitor: Monitor,
    private readonly random: RandomBytes,
    private readonly now: () => number,
  ) {
    this.gate = new Gate(cfg.limits);
  }

  createRoom(
    ip: string,
    kind: RoomKind,
    opts: { pairCode?: string; taken?: (code: string) => boolean; scope: RelayScope },
  ): (RoomState & { allocation: string }) | { refused: LimitKind } {
    const now = this.now();
    const taken = opts.taken ?? (() => false);
    let code: string;
    if (opts.pairCode) {
      code = opts.pairCode;
    } else {
      code = newRoomCode(this.random(this.cfg.codeLength));
      while (taken(code)) code = newRoomCode(this.random(this.cfg.codeLength));
    }

    const hostKey = hex(this.random(KEY_BYTES));
    const allocation = `${roomId(code, opts.scope)}/${hex(this.random(KEY_BYTES))}`;
    const limit = this.gate.room(ip, allocation, now);
    if (limit) return this.refuse(limit, now);

    return {
      code,
      scope: opts.scope,
      allocation,
      kind,
      hostKey,
      createdAt: now,
      nextLink: 1,
      sessionBytes: 0,
      reportedBytes: 0,
      joinAttempts: 0,
    };
  }

  /** Releases a creator's open-room slot when a room failed to initialize (e.g., paired rendezvous already open). */
  cancelRoom(allocation: string): void {
    this.gate.roomClosed(allocation);
  }

  admit(ip: string, scope: RelayScope, operation: 'createRoom' | 'joinRoom'): LimitKind | null {
    const now = this.now();
    if (this.monitor.busy()) {
      this.refuse('daily', now);
      return 'daily';
    }
    const limit = this.gate.connect(ip, now);
    if (limit) this.monitor.record({ at: now, kind: 'limit', detail: limit });
    else {
      this.monitor.add({ requests: 1 }, now);
      this.monitor.addRelayUsage(scope, 1, 0, now);
      this.monitor.countRequest(`relay.${operation}`, now);
    }
    return limit;
  }

  report(r: RoomReport): void {
    this.monitor.ingest(r);
    if (r.live === null && r.allocation) {
      this.gate.roomClosed(r.allocation);
    }
  }

  sweep(): void {
    this.monitor.prune();
    this.gate.sweep(this.now());
  }

  private refuse(limit: LimitKind, at: number): { refused: LimitKind } {
    this.monitor.record({ at, kind: 'limit', detail: limit });
    return { refused: limit };
  }
}
