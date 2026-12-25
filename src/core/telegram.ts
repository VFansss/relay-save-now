import type { Sql } from './monitor';

const MINUTE = 60_000;
const DAY = 86_400_000;
export const ALERT_THRESHOLD = 0.7;

export class TelegramNotifications {
  private readonly token: string;
  private readonly chatId: string;

  constructor(
    private readonly sql: Sql,
    token: string | undefined,
    chatId: string | number | undefined,
    private readonly now = Date.now,
    private readonly request: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
  ) {
    this.token = typeof token === 'string' ? token.trim() : '';
    this.chatId = typeof chatId === 'string' ? chatId.trim() : Number.isSafeInteger(chatId) ? String(chatId) : '';
    if (!this.enabled) return;
    sql.exec('CREATE TABLE IF NOT EXISTS telegram_openings (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS telegram_tests (at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS telegram_quota (id INTEGER PRIMARY KEY, day INTEGER NOT NULL)');
  }

  get enabled(): boolean {
    return this.configurationError === null;
  }

  get configurationError(): string | null {
    if (!this.token) return 'telegram_bot_token_missing';
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(this.token)) return 'telegram_bot_token_format';
    if (!this.chatId) return 'telegram_chat_id_missing';
    if (!/^(-?\d+|@[A-Za-z0-9_]+)$/.test(this.chatId)) return 'telegram_chat_id_format';
    return null;
  }

  claimOpening(id: string): boolean {
    const now = this.now();
    this.sql.exec('DELETE FROM telegram_openings WHERE expires_at <= ?', now);
    return this.sql.exec('INSERT OR IGNORE INTO telegram_openings (id, expires_at) VALUES (?, ?) RETURNING id', id, now + DAY).length === 1;
  }

  claimTest(): boolean {
    const now = this.now();
    this.sql.exec('DELETE FROM telegram_tests WHERE at <= ?', now - MINUTE);
    return this.sql.exec('INSERT INTO telegram_tests (at) SELECT ? WHERE (SELECT COUNT(*) FROM telegram_tests) < 3 RETURNING at', now).length === 1;
  }

  async send(text: string): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      const response = await this.request(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text, link_preview_options: { is_disabled: true } }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return false;
      const result = await response.json() as { ok?: boolean };
      return result.ok === true;
    } catch {
      return false;
    }
  }

  async checkQuota(day: number, bytes: number, limit: number, games: string): Promise<boolean> {
    if (!this.enabled) return true;
    const activeDay = this.sql.exec('SELECT day FROM telegram_quota WHERE id = 1')[0]?.day;
    if (typeof activeDay === 'number' && activeDay < day) {
      if (!await this.send('relay-save-now · WebSocket relay budget reset for the new UTC day.')) return false;
      this.sql.exec('DELETE FROM telegram_quota WHERE id = 1');
    }
    if (activeDay === day || bytes < limit * ALERT_THRESHOLD) return true;
    const percentage = Math.floor(bytes / limit * 100);
    const detail = games ? `\nForwarded by game: ${games}` : '';
    if (!await this.send(`relay-save-now · WebSocket relay has used ${percentage}% of its daily byte budget (${bytes} / ${limit} bytes).${detail}`)) return false;
    this.sql.exec('INSERT OR REPLACE INTO telegram_quota (id, day) VALUES (1, ?)', day);
    return true;
  }
}
