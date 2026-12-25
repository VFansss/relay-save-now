# relay-save-now

A shared relay for encrypted save transfers between devices. The game supplies its
registered ID and relay URL. The relay forwards messages without persisting saves.

Run the relay as a standalone service. Game repositories use the relay URL and
the API contract as a reference.

- [HTTP API v1](openapi.yaml) and [WebSocket v1](docs/websocket-v1.md)
- [Access tickets](docs/relay-tickets.md) and [game and service limits](config/relay.json)
- [Scope](SCOPE.md)
- [Source attribution](docs/attribution.md)
- [AGPL-3.0-only license](LICENSE)

## Run locally

With Node.js 24, run `npm ci` and `npm run dev:cloudflare`. Alternatively,
run `bun src/bun/main.ts` with Bun 1.4.5 or later. Both listen on port 8787 by
default. Use `http://127.0.0.1:8787/v1/games/{gameId}` as the base URL.
Room creation and joins need a signing secret and tickets from a trusted issuer.

Use `npm run test:cloudflare` for the Worker integration test and `bun test`
for the Bun relay tests. Keep HTTP changes in `openapi.yaml` and WebSocket
changes in `docs/websocket-v1.md` in the same commit as their implementation.

## Cloudflare deployment

Set the deploy credentials below. Pushes to `main` deploy automatically unless
they change only Markdown files. Manual runs under **Actions → Deploy
Cloudflare Worker** also offer a credential check.
See the [deployment workflow](.github/workflows/deploy-worker.yml).

## Monitor and notifications

The monitor uses a bearer token. A proposed follow-up uses Cloudflare
Access with operator accounts and MFA for `/monitor` and its API routes. The
Worker would validate the Access token on every monitor request.
See [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
and [Access token validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).

The monitor groups relay requests and forwarded UTF-8 WebSocket bytes by API
version and registered game. It aggregates size without storing the payload.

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
| 3 | `RELAY_TICKET_SECRET` | CF + ticket issuer, or local for development | Worker secret and issuer secret | Room creation and joins | Random secret of at least 32 bytes. Use the same value in the relay and issuer for each environment. |
| 4 | `MONITOR_TOKEN` | CF or local | Worker secret | Bearer-token monitor | High-entropy token shared with operators |
| 5 | `RELAY_DB` | Local (Bun) | Variable | Optional SQLite path | Defaults to `monitor.sqlite` in the checkout |
| 6 | `RELAY_CONFIG` | Local (Bun) | Variable | Optional config override | Defaults to `config/legacy.json` |
| 7 | `HOST` | Local (Bun) | Variable | Optional bind address | Defaults to `127.0.0.1` |
| 8 | `PORT` | Local (Bun) | Variable | Optional listen port | Defaults to `8787` |
| 9 | `TRUST_PROXY` | Local (Bun) | Variable | Optional proxy support | Set to `1` only behind a trusted proxy |
| 10 | `TICK_MS` | Local (Bun) | Variable | Optional room timer interval | Defaults to `5000` milliseconds |
| 11 | `TELEGRAM_BOT_TOKEN` | CF | Planned Worker secret | Future Telegram notifications | Bot token from BotFather |
| 12 | `TELEGRAM_CHAT_ID` | CF | Planned Worker secret | Future Telegram notifications | Chat ID for alerts and test messages |
