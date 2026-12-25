# relay-save-now

A shared relay for encrypted save transfers between devices. The game supplies its
registered ID and relay URL. The relay forwards messages without persisting saves.

Run the relay as a standalone service. Game repositories use the relay URL and
the API contract as a reference.

- [HTTP API v1](openapi.yaml) and [WebSocket v1](docs/websocket-v1.md)
- [Game and service limits](config/relay.json)
- [Scope](SCOPE.md)
- [Source attribution](docs/attribution.md)
- [AGPL-3.0-only license](LICENSE)

## Run locally

With Node.js 24, run `npm ci` and `npm run dev:cloudflare`. Alternatively,
run `bun src/bun/main.ts` with Bun 1.4.5 or later. Both listen on port 8787 by
default. Use `http://127.0.0.1:8787/v1/games/{gameId}` as the base URL.
Room creation is account-free. Devices pair through a private room code or
reconnect using their existing pairing ID.

Use `npm run test:cloudflare` for the Worker integration test and `bun test`
for the Bun relay tests. Keep HTTP changes in `openapi.yaml` and WebSocket
changes in `docs/websocket-v1.md` in the same commit as their implementation.

## Cloudflare deployment

Set the deploy credentials below. Pushes to `main` deploy automatically unless
they change only Markdown files. Manual runs under **Actions → Deploy
Cloudflare Worker** also offer a credential check.
See the [deployment workflow](.github/workflows/deploy-worker.yml).

Game metadata and daily byte quotas are read from `config/relay.json`. The
Worker bundles the configuration files at deploy time. Commit configuration
changes to `main` to publish them through the same workflow.

## Monitor and notifications

The monitor uses a bearer token. A proposed follow-up uses Cloudflare
Access with operator accounts and MFA for `/monitor` and its API routes. The
Worker would validate the Access token on every monitor request.
See [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
and [Access token validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).

The monitor groups relay requests and forwarded UTF-8 WebSocket bytes by API
version and registered game. Charts count room creation and WebSocket upgrade
requests admitted by the relay. The monitor aggregates sizes without storing
the payload.
The request activity table also counts authenticated monitor reads and marks
manual refreshes, automatic polling, and navigation.
All time keeps cumulative totals after 30-day chart data expires.

Set both Telegram Worker values below, then use **Monitor settings → Send
Telegram test**. For a private chat, send the bot a message first. The Worker
sends an alert on authenticated monitor opening, at 70% of the global daily
relay byte budget, and at the UTC reset after an alert. The quota alert includes
the forwarded byte totals by game.

## Abuse limits

The relay limits requests per IP, open rooms, join attempts, frame rate,
payload size, and bytes per session and across the service. It validates the
pairing and encrypted message envelopes. The receiving game validates the save
after decryption. Two cooperating clients can still exchange arbitrary encrypted
bytes within the enforced limits.

Each sender IP can relay up to 5 MiB per UTC day across all games and rooms.
The service shares a separate 512 MiB daily cap. The relay stores a keyed
pseudonym for the quota and keeps it out of monitor metrics.

## Environment variables

**GH** means GitHub **Settings → Environments → production**. **CF** means
Cloudflare **Workers & Pages → Worker → Settings → Variables and Secrets**.
**Local** means a gitignored `.dev.vars` for Wrangler or shell environment
variables for Bun. GitHub Actions uses its credentials to deploy. It does not
copy runtime secrets to Cloudflare.

| # | Name | Where | Set as | Used for | Value |
| ---: | --- | --- | --- | --- | --- |
| 1 | `CLOUDFLARE_ACCOUNT_ID` | GH | Environment variable | Deploy | Target Cloudflare account ID |
| 2 | `CLOUDFLARE_API_TOKEN` | GH | Environment secret | Deploy | **Edit Cloudflare Workers** token scoped to the target account and any managed zones |
| 3 | `MONITOR_TOKEN` | CF or local | Worker secret | Bearer-token monitor | High-entropy token shared with operators |
| 4 | `TELEGRAM_BOT_TOKEN` | CF | Worker secret | Telegram notifications | Raw token from BotFather, in `digits:token` format |
| 5 | `TELEGRAM_CHAT_ID` | CF | Worker variable or secret | Telegram notifications | Numeric chat ID for private chats and groups, or public channel `@username` |

### Local only (Bun)

| # | Name | Used for | Value |
| ---: | --- | --- | --- |
| 1 | `RELAY_DB` | Optional SQLite path | Defaults to `monitor.sqlite` in the checkout |
| 2 | `RELAY_CONFIG` | Optional config override | Defaults to `config/legacy.json` |
| 3 | `HOST` | Optional bind address | Defaults to `127.0.0.1` |
| 4 | `PORT` | Optional listen port | Defaults to `8787` |
| 5 | `TRUST_PROXY` | Optional proxy support | Set to `1` only behind a trusted proxy |
| 6 | `TICK_MS` | Optional room timer interval | Defaults to `5000` milliseconds |
