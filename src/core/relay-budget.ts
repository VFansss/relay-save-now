import { dailyRelayBytes, gamePolicy } from './config';
import type { Sql } from './monitor';

export type RelayBudgetLimit = 'ip_bytes' | 'global_bytes';

const DAY = 86_400_000;
const GLOBAL_KEY = '';
const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

export class RelayBudget {
  private signingKey?: Promise<CryptoKey>;
  private lastPrunedDay?: number;

  constructor(private readonly sql: Sql, private readonly now: () => number) {
    sql.exec('CREATE TABLE IF NOT EXISTS relay_daily_usage (' +
      'day INTEGER NOT NULL, quota_key TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (day, quota_key))');
    sql.exec('CREATE TABLE IF NOT EXISTS relay_network_key (id INTEGER PRIMARY KEY, seed TEXT NOT NULL)');
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_daily_budget'").length) {
      sql.exec('INSERT OR IGNORE INTO relay_daily_usage (day, quota_key, bytes) ' +
        'SELECT day, ?, bytes FROM relay_daily_budget WHERE day = ?', GLOBAL_KEY, this.day);
      sql.exec('DROP TABLE relay_daily_budget');
      sql.exec('DROP TABLE IF EXISTS relay_budget');
    }
    this.prune();
  }

  async networkKey(ip: string): Promise<string> {
    this.signingKey ??= this.loadSigningKey();
    const bytes = await crypto.subtle.sign('HMAC', await this.signingKey, encoder.encode(ip));
    return hex(new Uint8Array(bytes));
  }

  reserve(networkKey: string, bytes: number, gameId: string): RelayBudgetLimit | null {
    const game = gamePolicy(gameId);
    if (!game || !/^[a-f0-9]{64}$/.test(networkKey)) return 'ip_bytes';
    const gameKey = `${gameId}/${networkKey}`;
    const day = this.day;
    if (this.lastPrunedDay !== day) this.prune();
    const updated = this.sql.exec(
      'WITH requested(quota_key, cap) AS (VALUES (?, ?), (?, ?), (?, ?)) ' +
        'INSERT INTO relay_daily_usage (day, quota_key, bytes) SELECT ?, quota_key, ? FROM requested ' +
        'WHERE NOT EXISTS (SELECT 1 FROM requested AS r ' +
        'LEFT JOIN relay_daily_usage AS u ON u.day = ? AND u.quota_key = r.quota_key ' +
        'WHERE COALESCE(u.bytes, 0) + ? > r.cap) ' +
        'ON CONFLICT (day, quota_key) DO UPDATE SET bytes = bytes + excluded.bytes RETURNING quota_key',
      GLOBAL_KEY, dailyRelayBytes.total, networkKey, dailyRelayBytes.perIp,
      gameKey, game.dailyRelayBytesPerIp, day, bytes, day, bytes,
    );
    if (updated.length === 3) return null;
    const rows = this.sql.exec(
      'SELECT quota_key, bytes FROM relay_daily_usage WHERE day = ? AND quota_key IN (?, ?)', day, networkKey, gameKey,
    );
    const count = (key: string) => Number(rows.find(row => row.quota_key === key)?.bytes ?? 0);
    return count(networkKey) + bytes > dailyRelayBytes.perIp || count(gameKey) + bytes > game.dailyRelayBytesPerIp
      ? 'ip_bytes' : 'global_bytes';
  }

  prune(): void {
    const day = this.day;
    this.sql.exec('DELETE FROM relay_daily_usage WHERE day < ?', day);
    this.lastPrunedDay = day;
  }

  get nextReset(): number {
    return this.day + DAY;
  }

  private get day(): number {
    return Math.floor(this.now() / DAY) * DAY;
  }

  private loadSigningKey(): Promise<CryptoKey> {
    const readSeed = () => this.sql.exec('SELECT seed FROM relay_network_key WHERE id = 1')[0]?.seed;
    let seed = readSeed();
    if (typeof seed !== 'string') {
      this.sql.exec('INSERT OR IGNORE INTO relay_network_key (id, seed) VALUES (1, ?)', hex(crypto.getRandomValues(new Uint8Array(32))));
      seed = readSeed();
    }
    if (typeof seed !== 'string') throw new Error('Relay quota key is unavailable');
    return crypto.subtle.importKey('raw', encoder.encode(seed), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  }
}
