# relay-save-now

A shared relay for encrypted save transfers between devices. The game supplies its
registered ID and relay URL. The relay forwards messages without persisting saves.

The Cloudflare Worker is pending. Game clients live in their own repositories
and integrate through HTTP and WebSocket APIs.

- [Draft HTTP API](openapi.yaml)
- [Game policies and traffic limits](config/relay.json)
- [Scope and migration plan](SCOPE.md)
- [AGPL-3.0-only license](LICENSE)

## Cloudflare deployment

Once the Worker has a root `wrangler.jsonc` and an npm lockfile, set the deploy
credentials below. Pushes to `main` deploy automatically unless they change
only Markdown files. Manual runs are available under **Actions → Deploy
Cloudflare Worker**.
See the [deployment workflow](.github/workflows/deploy-worker.yml).

## Monitor and notifications

The draft monitor uses a bearer token. A proposed follow-up uses Cloudflare
Access with operator accounts and MFA for `/monitor` and its API routes. The
Worker would validate the Access token on every monitor request.
See [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
and [Access token validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).

## Environment variables

GitHub entries go under **Settings → Environments → production**. Worker
secrets go under **Workers & Pages → Worker → Settings → Variables and Secrets**.
For local development, use a gitignored `.dev.vars` file for Worker secrets.

| # | Name | Where | Required for | Value |
| ---: | --- | --- | --- | --- |
| 1 | `CLOUDFLARE_ACCOUNT_ID` | GitHub variable | Deploy | Target Cloudflare account ID |
| 2 | `CLOUDFLARE_API_TOKEN` | GitHub secret | Deploy | **Edit Cloudflare Workers** token scoped to the target account and any managed zones |
| 3 | `MONITOR_TOKEN` | Worker secret | Bearer-token monitor | High-entropy token shared with operators |
| 4 | `TELEGRAM_BOT_TOKEN` | Worker secret | Telegram notifications | Bot token from BotFather |
| 5 | `TELEGRAM_CHAT_ID` | Worker secret | Telegram notifications | Chat ID for alerts and test messages |
