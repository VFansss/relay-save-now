// Memory Card Sync configuration mapped into runtime units (ms, bytes).

import relayConfig from '../../config/relay.json';

interface GamePolicy {
  readonly enabled: boolean;
  readonly maxMessageBytes: number;
  readonly maxSessionBytes: number;
  readonly dailyRelayBytesPerIp: number;
}

const games: Readonly<Record<string, GamePolicy>> = relayConfig.games;
export const dailyRelayBytes = relayConfig.global.dailyRelayBytes;

export function gamePolicy(gameId: string): GamePolicy | undefined {
  const game = Object.hasOwn(games, gameId) ? games[gameId] : undefined;
  return game?.enabled ? game : undefined;
}

export type RoomKind = 'memory-card' | 'adhoc';

export interface KindLimits {
  readonly guestsPerRoom: number;
  readonly messagesPerSecond: number;
  readonly burst: number;
  readonly messageMaxBytes: number;
  readonly sessionMaxBytes: number;
  readonly roomIdleMs: number;
  readonly roomMaxMs: number;
  readonly maxJoinAttempts: number;
}

export interface NetworkLimits {
  readonly roomsPerIpPerHour: number;
  readonly openRoomsPerIp: number;
  readonly connectionsPerIpPerMinute: number;
  readonly memoryCard: KindLimits;
}

export interface MonitorSettings {
  readonly days: number;
  readonly recentEvents: number;
  readonly reportMs: number;
  readonly liveMs: number;
  readonly providerDailyRequests: number;
  readonly dailySoftLimit: number;
}

export interface ServerConfig {
  readonly relayVersion: number;
  readonly codeLength: number;
  readonly limits: NetworkLimits;
  readonly monitor: MonitorSettings;
}

export interface RawKindLimits {
  guests_per_room: number;
  messages_per_second: number;
  burst: number;
  message_max_kb: number;
  session_max_kb: number;
  room_idle_minutes: number;
  room_max_minutes: number;
  max_join_attempts: number;
}

export interface RawServerConfig {
  relay_version: number;
  code_length: number;
  limits: {
    rooms_per_ip_per_hour: number;
    open_rooms_per_ip: number;
    connections_per_ip_per_minute: number;
    memory_card: RawKindLimits;
  };
  monitor: {
    days: number;
    recent_events: number;
    report_seconds: number;
    provider_daily_requests: number;
    daily_soft_limit: number;
  };
}

function mapKindLimits(r: RawKindLimits): KindLimits {
  return {
    guestsPerRoom: r.guests_per_room,
    messagesPerSecond: r.messages_per_second,
    burst: r.burst,
    messageMaxBytes: r.message_max_kb * 1024,
    sessionMaxBytes: r.session_max_kb * 1024,
    roomIdleMs: r.room_idle_minutes * 60_000,
    roomMaxMs: r.room_max_minutes * 60_000,
    maxJoinAttempts: r.max_join_attempts,
  };
}

export function mapServerConfig(r: RawServerConfig): ServerConfig {
  const mc = mapKindLimits(r.limits.memory_card);
  return {
    relayVersion: r.relay_version,
    codeLength: r.code_length,
    limits: {
      roomsPerIpPerHour: r.limits.rooms_per_ip_per_hour,
      openRoomsPerIp: r.limits.open_rooms_per_ip,
      connectionsPerIpPerMinute: r.limits.connections_per_ip_per_minute,
      memoryCard: mc,
    },
    monitor: {
      days: r.monitor.days,
      recentEvents: r.monitor.recent_events,
      reportMs: r.monitor.report_seconds * 1000,
      liveMs: mc.roomMaxMs,
      providerDailyRequests: r.monitor.provider_daily_requests,
      dailySoftLimit: r.monitor.daily_soft_limit,
    },
  };
}
