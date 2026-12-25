// HTTP layer for `/monitor` and `/monitor/api/{live,summary,events}` behind MONITOR_TOKEN.

import type { Monitor, Range } from './monitor';
import { MONITOR_PAGE } from './monitor-page';

export interface ApiAnswer {
  readonly status: number;
  readonly type: string;
  readonly body: string;
}

const json = (status: number, value: unknown): ApiAnswer => ({
  status,
  type: 'application/json; charset=utf-8',
  body: JSON.stringify(value),
});

const RANGES: readonly Range[] = ['day', '7d', '30d', 'all'];
const MAX_EVENTS = 1000;
const MONITOR_READS: Readonly<Record<string, string>> = {
  '/monitor/api/live': 'live',
  '/monitor/api/summary': 'summary',
  '/monitor/api/events': 'events',
};

function sameSecret(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * Edge gate checked before hitting the hub Durable Object: serves the static HTML page,
 * answers 404 when MONITOR_TOKEN is unset, and rejects unauthorized API calls with 401.
 */
export function monitorGate(path: string, auth: string | null, token: string | undefined): ApiAnswer | null {
  if (path !== '/monitor' && !path.startsWith('/monitor/')) return null;
  if (!token) return json(404, { error: 'monitor_off' });
  if (path === '/monitor' || path === '/monitor/') {
    return { status: 200, type: 'text/html; charset=utf-8', body: MONITOR_PAGE };
  }
  if (!auth || !sameSecret(auth, `Bearer ${token}`)) {
    return json(401, { error: 'token' });
  }
  return null;
}

export function monitorRequest(
  path: string,
  query: (name: string) => string | null,
  auth: string | null,
  monitor: () => Monitor,
  token: string | undefined,
): ApiAnswer | null {
  if (path !== '/monitor' && !path.startsWith('/monitor/')) return null;
  const door = monitorGate(path, auth, token);
  if (door) return door;
  if (!Object.hasOwn(MONITOR_READS, path)) return json(404, { error: 'not_found' });
  const m = monitor();
  const source = query('source');
  const origin = source === 'refresh' || source === 'poll' || source === 'navigation' ? source : 'other';
  m.countRequest(`monitor.${MONITOR_READS[path]}.${origin}`);
  switch (path) {
    case '/monitor/api/live':
      return json(200, m.live());
    case '/monitor/api/summary': {
      const range = query('range') as Range;
      return RANGES.includes(range) ? json(200, m.summary(range)) : json(400, { error: 'range' });
    }
    case '/monitor/api/events': {
      const n = Math.min(MAX_EVENTS, Math.max(1, Number(query('n')) || 100));
      return json(200, m.recent(n));
    }
    default:
      return json(404, { error: 'not_found' });
  }
}
