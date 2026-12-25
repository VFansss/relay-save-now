// CLI entrypoint for local development and self-hosting on Bun.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mapServerConfig, type RawServerConfig } from '../core/config';
import { startServer } from './server';

const configPath = process.env.RELAY_CONFIG ?? process.env.HELL2K_CONFIG ?? resolve(import.meta.dir, '../../config/legacy.json');
const raw = JSON.parse(readFileSync(configPath, 'utf8')) as RawServerConfig;
const config = mapServerConfig(raw);

const running = startServer({
  config,
  host: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 8787),
  dbPath: process.env.RELAY_DB ?? process.env.HELL2K_DB ?? resolve(import.meta.dir, '../../monitor.sqlite'),
  monitorToken: process.env.MONITOR_TOKEN || undefined,
  relayTicketSecret: process.env.RELAY_TICKET_SECRET,
  trustProxy: process.env.TRUST_PROXY === '1',
  tickMs: process.env.TICK_MS ? Number(process.env.TICK_MS) : undefined,
});

console.log(`relay-save-now listening on ${running.url}`);
if (process.env.MONITOR_TOKEN) {
  console.log(`monitor dashboard enabled at ${running.url}/monitor`);
}
