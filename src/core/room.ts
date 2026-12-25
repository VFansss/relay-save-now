// Ephemeral two-device Memory Card Sync room.

import { gamePolicy, type KindLimits, type RoomKind, type ServerConfig } from './config';
import { noCounts, type Counts, type MonitorEvent, type MonitorEventKind, type RoomLive, type RoomReport } from './events';
import { Bucket, type LimitKind } from './limits';
import { parseGuestFrame, parseHostFrame, roomId, validPeerEnvelope, type CloseReason, type LinkPath, type RelayScope, type ServerFrame } from './protocol';
import type { RelayBudgetLimit } from './relay-budget';

export type { RoomReport } from './events';

export interface Socket {
  send(text: string): void;
  close(code: number, reason: string): void;
}

export interface RoomState {
  readonly code: string;
  readonly scope: RelayScope;
  readonly allocation?: string;
  readonly kind: RoomKind;
  readonly hostKey: string;
  readonly createdAt: number;
  readonly nextLink: number;
  readonly sessionBytes: number;
  readonly reportedBytes?: number;
  readonly lastActivity?: number;
  readonly joinAttempts: number;
}

export interface ConnInfo {
  readonly role: 'host' | 'guest';
  readonly link: string | null;
  readonly path: LinkPath | null;
  readonly networkKey: string;
}

export interface RoomPort {
  now(): number;
  report(r: RoomReport): void;
  reserveBytes(networkKey: string, bytes: number, gameId: string): RelayBudgetLimit | null | Promise<RelayBudgetLimit | null>;
  save(state: RoomState): void;
  tag(socket: Socket, info: ConnInfo): void;
  ended(): void;
}

const POLICY = 1008;
const STRIKES = 20;
const encoder = new TextEncoder();

interface Conn extends ConnInfo {
  bucket: Bucket;
  strikes: number;
}

export class Room {
  private readonly conns = new Map<Socket, Conn>();
  private readonly kindLimits: KindLimits;
  private state: RoomState;
  private lastActivity: number;
  private lastReport: number;
  private counts: Counts = noCounts();
  private events: MonitorEvent[] = [];
  private over = false;
  private forwarding = Promise.resolve();
  private queuedBytes = 0;
  private queuedFrames = 0;

  constructor(
    state: RoomState,
    private readonly cfg: ServerConfig,
    private readonly port: RoomPort,
    sockets: readonly [Socket, ConnInfo][] = [],
  ) {
    const now = port.now();
    this.state = state;
    const limits = cfg.limits.memoryCard;
    const game = gamePolicy(state.scope.gameId);
    this.kindLimits = {
      ...limits,
      messageMaxBytes: Math.min(limits.messageMaxBytes, game?.maxMessageBytes ?? 0),
      sessionMaxBytes: Math.min(limits.sessionMaxBytes, game?.maxSessionBytes ?? 0),
    };
    this.lastActivity = state.lastActivity ?? state.createdAt;
    this.lastReport = now;
    for (const [s, info] of sockets) this.conns.set(s, this.conn(info, now));
  }

  static open(state: RoomState, cfg: ServerConfig, port: RoomPort): Room {
    const room = new Room(state, cfg, port);
    port.save(state);
    room.event('room_open', state.kind);
    return room;
  }

  get code(): string {
    return this.state.code;
  }

  get kind(): RoomKind {
    return this.state.kind;
  }

  get ended(): boolean {
    return this.over;
  }

  get host(): Socket | null {
    return [...this.conns].find(([, c]) => c.role === 'host')?.[0] ?? null;
  }

  connect(socket: Socket, key: string | null, version: number, networkKey: string): void {
    const now = this.port.now();
    this.counts.requests++;
    if (this.checkLifetime(now)) return this.refuse(socket, 'not_found');
    if (version !== this.cfg.relayVersion) return this.refuse(socket, 'version');
    const host = this.host;

    if (key !== null) {
      if (key !== this.state.hostKey || host) {
        if (this.bumpJoinAttempts()) return this.refuse(socket, 'limit');
        return this.refuse(socket, 'not_found');
      }
      this.add(socket, { role: 'host', link: null, path: null, networkKey }, now);
      this.send(socket, { r: 'hello', v: this.cfg.relayVersion, kind: this.state.kind, role: 'host' });
      this.flush();
      return;
    }

    if (!host) {
      if (this.bumpJoinAttempts()) return this.refuse(socket, 'limit');
      return this.refuse(socket, 'not_found');
    }

    if (this.guestCount() >= this.kindLimits.guestsPerRoom) {
      this.limit('guests');
      if (this.bumpJoinAttempts()) return this.refuse(socket, 'limit');
      return this.refuse(socket, 'full');
    }

    if (this.state.joinAttempts >= this.kindLimits.maxJoinAttempts) {
      this.limit('join_attempts');
      this.refuse(socket, 'limit');
      this.end('limit');
      return;
    }

    const link = `g${this.state.nextLink}`;
    this.state = {
      ...this.state,
      nextLink: this.state.nextLink + 1,
      joinAttempts: this.state.joinAttempts + 1,
    };
    this.port.save(this.state);
    this.add(socket, { role: 'guest', link, path: null, networkKey }, now);
    this.send(socket, { r: 'hello', v: this.cfg.relayVersion, kind: this.state.kind, role: 'guest', link });
    this.send(host, { r: 'join', link });
    this.event('guest_join', this.state.kind);
  }

  async message(socket: Socket, text: string | null): Promise<void> {
    const now = this.port.now();
    const c = this.conns.get(socket);
    this.counts.requests++;
    if (!c || this.checkLifetime(now)) return;
    if (text === null) return this.drop(socket, 'bad_frame');

    if (encoder.encode(text).byteLength > this.kindLimits.messageMaxBytes) {
      this.limit('size');
      return this.drop(socket, 'limit');
    }
    if (!c.bucket.take(now)) {
      this.limit('rate');
      if (++c.strikes >= STRIKES) this.drop(socket, 'limit');
      return;
    }

    this.touch(now);
    if (c.role === 'host') await this.fromHost(socket, c, text);
    else await this.fromGuest(socket, c, text);

    if (!this.over && now - this.lastReport >= this.cfg.monitor.reportMs) this.flush();
  }

  disconnect(socket: Socket): void {
    const c = this.conns.get(socket);
    if (!c) return;
    this.conns.delete(socket);
    if (c.role === 'host') return this.end('host_left');
    const host = this.host;
    if (host) this.send(host, { r: 'gone', link: c.link! });
    this.event('guest_leave', this.state.kind);
  }

  tick(): void {
    const now = this.port.now();
    if (this.checkLifetime(now)) return;
    if (now - this.lastReport >= this.cfg.monitor.reportMs) this.flush();
  }

  private checkLifetime(now: number): boolean {
    if (!gamePolicy(this.state.scope.gameId)) this.end('not_found');
    else if (now - this.state.createdAt >= this.kindLimits.roomMaxMs) this.end('expired');
    else if (now - this.lastActivity >= this.kindLimits.roomIdleMs) this.end('idle');
    return this.over;
  }

  private touch(now: number): void {
    if (now === this.lastActivity) return;
    this.lastActivity = now;
    this.state = { ...this.state, lastActivity: now };
    this.port.save(this.state);
  }

  nextTick(): number {
    let next = Math.min(this.state.createdAt + this.kindLimits.roomMaxMs, this.lastActivity + this.kindLimits.roomIdleMs);
    if (this.pending) next = Math.min(next, this.lastReport + this.cfg.monitor.reportMs);
    return next;
  }

  get pending(): boolean {
    return this.events.length > 0 || this.counts.requests > 0 || this.unreportedBytes > 0;
  }

  private get unreportedBytes(): number {
    return this.state.sessionBytes - (this.state.reportedBytes ?? this.state.sessionBytes);
  }

  flush(): void {
    const now = this.port.now();
    this.port.report({
      room: roomId(this.state.code, this.state.scope),
      allocation: this.state.allocation,
      scope: this.state.scope,
      at: now,
      counts: { ...this.counts, bytes: this.unreportedBytes },
      events: this.events,
      live: this.over ? null : this.live(),
    });
    if (!this.over && this.unreportedBytes) {
      this.state = { ...this.state, reportedBytes: this.state.sessionBytes };
      this.port.save(this.state);
    }
    this.counts = noCounts();
    this.events = [];
    this.lastReport = now;
  }

  private bumpJoinAttempts(): boolean {
    const next = this.state.joinAttempts + 1;
    this.state = { ...this.state, joinAttempts: next };
    this.port.save(this.state);
    if (next >= this.kindLimits.maxJoinAttempts) {
      this.limit('join_attempts');
      this.end('limit');
      return true;
    }
    return false;
  }

  private async fromHost(socket: Socket, c: Conn, text: string): Promise<void> {
    const f = parseHostFrame(text);
    if (f?.r === 'note' && f.kind === 'mc_transfer' && f.players === undefined) return this.event(f.kind, this.state.kind);
    if (f?.r !== 'm' || !validPeerEnvelope(f.m)) return this.badFrame(socket);
    const target = this.guest(f.link);
    if (!target) return;
    return this.relay(socket, c, target[0], { r: 'm', m: f.m });
  }

  private async fromGuest(socket: Socket, c: Conn, text: string): Promise<void> {
    const f = parseGuestFrame(text);
    if (f?.r !== 'm' || !validPeerEnvelope(f.m)) return this.badFrame(socket);
    const host = this.host;
    if (!host) return;
    const link = c.link!;
    return this.relay(socket, c, host, { r: 'm', link, m: f.m });
  }

  private badFrame(socket: Socket): void {
    this.event('error', 'bad_frame');
    this.drop(socket, 'bad_frame');
  }

  private async relay(from: Socket, sender: Conn, to: Socket, frame: ServerFrame): Promise<void> {
    const text = JSON.stringify(frame);
    const bytes = encoder.encode(text).byteLength;
    if (bytes > this.kindLimits.messageMaxBytes) {
      this.limit('size');
      return this.end('limit');
    }
    if (this.state.sessionBytes + this.queuedBytes + bytes > this.kindLimits.sessionMaxBytes) {
      this.limit('session_bytes');
      this.end('limit');
      return;
    }
    if (this.queuedFrames >= this.kindLimits.burst * 2) {
      this.limit('rate');
      return this.end('limit');
    }
    this.queuedBytes += bytes;
    this.queuedFrames++;
    this.forwarding = this.forwarding.then(async () => {
      try {
        if (this.checkLifetime(this.port.now()) || !this.conns.has(from) || !this.conns.has(to)) return;
        const refused = await this.port.reserveBytes(sender.networkKey, bytes, this.state.scope.gameId);
        if (refused) {
          this.limit(refused);
          if (refused === 'ip_bytes') return this.drop(from, 'limit');
          return this.end('limit');
        }
        if (this.checkLifetime(this.port.now()) || !this.conns.has(from) || !this.conns.has(to)) return;
        this.state = {
          ...this.state,
          reportedBytes: this.state.reportedBytes ?? this.state.sessionBytes,
          sessionBytes: this.state.sessionBytes + bytes,
        };
        this.port.save(this.state);
        this.counts.relayed++;
        to.send(text);
      } catch {
        this.event('error', 'budget_unavailable');
        this.end('busy');
      } finally {
        this.queuedBytes -= bytes;
        this.queuedFrames--;
      }
    });
    await this.forwarding;
  }

  private end(reason: CloseReason): void {
    if (this.over) return;
    this.over = true;
    for (const s of [...this.conns.keys()]) this.refuse(s, reason);
    this.conns.clear();
    this.event('room_close', `${this.state.kind}:${reason}`);
    this.flush();
    this.port.ended();
  }

  private add(socket: Socket, info: ConnInfo, now: number): void {
    this.touch(now);
    this.conns.set(socket, this.conn(info, now));
    this.port.tag(socket, info);
  }

  private conn(info: ConnInfo, now: number): Conn {
    return {
      ...info,
      bucket: new Bucket(this.kindLimits.messagesPerSecond, this.kindLimits.burst, now),
      strikes: 0,
    };
  }

  private guest(link: string): [Socket, Conn] | null {
    for (const [s, c] of this.conns) if (c.link === link) return [s, c];
    return null;
  }

  private guestCount(): number {
    let n = 0;
    for (const c of this.conns.values()) if (c.role === 'guest') n++;
    return n;
  }

  private live(): RoomLive {
    let guests = 0;
    let direct = 0;
    let relay = 0;
    for (const c of this.conns.values()) {
      if (c.role !== 'guest') continue;
      guests++;
      if (c.path === 'direct') direct++;
      else relay++;
    }
    return { kind: this.state.kind, guests, direct, relay };
  }

  private drop(socket: Socket, reason: CloseReason): void {
    const c = this.conns.get(socket);
    if (!c) return;
    if (c.role === 'host') return this.end(reason);
    this.refuse(socket, reason);
    this.disconnect(socket);
  }

  private refuse(socket: Socket, reason: CloseReason): void {
    this.send(socket, { r: 'closed', reason });
    socket.close(POLICY, reason);
  }

  private send(socket: Socket, frame: ServerFrame): void {
    socket.send(JSON.stringify(frame));
  }

  private event(kind: MonitorEventKind, detail?: string): void {
    this.events.push({ at: this.port.now(), kind, ...(detail !== undefined ? { detail } : {}) });
  }

  private limit(detail: LimitKind): void {
    this.event('limit', detail);
  }
}
