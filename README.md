# relay-save-now

A shared relay for encrypted save transfers between devices. The game supplies its
registered ID and relay URL. The relay forwards messages without persisting saves.

This repository starts with the proposed HTTP contract and static configuration.
The Cloudflare Worker is pending. Game clients live in their own repositories
and integrate through the HTTP API and versioned WebSocket protocol.

- [OpenAPI contract](openapi.yaml) describes HTTP operations and the WebSocket
  upgrade. The versioned WebSocket message protocol will be documented alongside
  the migrated relay.
- [Relay configuration](config/relay.json) defines game policies and shared
  budgets. Add a game with its stable ID and measured limits. The Worker should
  validate the file and reject unknown or disabled games before allocating rooms.
- [AGPL-3.0-only](LICENSE) applies to this project.

## Access and limits

The proposed API uses scoped relay tickets for game clients and a separate
secret bearer token for the monitor. Ticket issuance and the client migration
must be settled before exposing the new API to production traffic.

Apply per-IP limits before allocating rooms or accepting socket upgrades. Use
the IP supplied by Cloudflare for direct traffic and return HTTP 429 on excess.
The edge counter is approximate and scoped to a Cloudflare location. Enforce
session byte budgets and service-wide transfer budgets separately. Treat IPs as
shared addresses and keep raw IPs out of dashboard metrics.

## Cloudflare deployment

The [Deploy Cloudflare Worker workflow](.github/workflows/deploy-worker.yml) runs
manually from `main` and uses the GitHub `production` environment. In GitHub, open
**Settings → Environments → production** and add these entries.

| Name | Where | Value |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | GitHub environment variable | Account ID from the Cloudflare dashboard for the target Workers account. |
| `CLOUDFLARE_API_TOKEN` | GitHub environment secret | API token created from the Cloudflare **Edit Cloudflare Workers** template, scoped to the target account and any zones the deployment manages. |

The Worker migration must provide a root `wrangler.jsonc` with the target Worker
name and entry point, plus `package.json` and `package-lock.json` with Wrangler
as a locked dependency. Then run **Actions → Deploy Cloudflare Worker → Run
workflow** on `main`. The workflow runs `npm ci`, validates the bundle with
`wrangler deploy --dry-run`, and deploys using the checked-in configuration.
See the [Cloudflare GitHub Actions guide](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/).

## Monitor and notifications

Use game IDs derived from server-validated context and stable operation IDs
to group traffic, limits and errors. The draft monitor uses a secret bearer
token. It calls for one Telegram alert per authenticated dashboard opening and
an authenticated test button.

Set runtime secrets on the target Worker under **Workers & Pages → Worker →
Settings → Variables and Secrets**, with type **Secret**. For local development
use a gitignored `.dev.vars` file. Wrangler deployments preserve Worker secrets.
See the [Worker secrets documentation](https://developers.cloudflare.com/workers/configuration/secrets/).

| Name | Required when | Value |
| --- | --- | --- |
| `MONITOR_TOKEN` | The draft bearer-token monitor is enabled | A high-entropy secret shared with dashboard operators. |
| `TELEGRAM_BOT_TOKEN` | Telegram notifications are enabled | Token issued by BotFather for the relay bot. |
| `TELEGRAM_CHAT_ID` | Telegram notifications are enabled | ID of the chat that receives alerts and test messages. |

For stronger operator authentication, use a Cloudflare Access self-hosted
application covering `/monitor` and its API routes. Allow only the operator
accounts and use an identity provider that requires MFA. The Worker should
verify the Access assertion for the expected issuer and application audience
on every monitor request, including metrics and Telegram test sends. This also
protects the monitor if the Worker is reachable through another hostname or a
preview URL. Keep the public relay endpoints outside the Access policy.
The Access integration is a proposed follow-up to the current bearer-token draft.
See [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
and [Access token validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
