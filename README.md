# relay-save-now

A shared relay for encrypted save transfers between devices. The game supplies its
registered ID and relay URL. The relay forwards messages without persisting saves.

This repository starts with the proposed HTTP contract and static configuration.
The Cloudflare Worker and client migration are pending.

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

## Monitor and notifications

Use game IDs derived from server-validated context and stable operation IDs
to group traffic, limits and errors. The monitor requires its secret bearer
token. Send one Telegram alert per authenticated dashboard opening and provide
an authenticated test button. Configure the fixed destination and bot
credentials with the Worker secrets TELEGRAM_CHAT_ID and TELEGRAM_BOT_TOKEN.
