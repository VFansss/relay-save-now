# relay-save-now scope

## Status and intent

The standalone relay carries the Memory Card Sync protocol and monitor into this repository. `openapi.yaml` documents the account-free, game-scoped API. `config/relay.json` defines the active game registry and traffic limits. Game cutover is pending. Telegram alerts become active when both Worker secrets are configured.

Use the shared relay as a standalone service so games can integrate using its URL, registered game ID, and published contract. Keep the player-facing Memory Card Sync label and preserve compatible client behavior and existing deployment URLs during migration where feasible. The standalone service exposes Memory Card Sync and its monitor.

The public integration surface is the HTTP API and the versioned WebSocket protocol. This repository owns the relay service, its configuration, and its monitor. Game repositories reference the contract and own their Web, Android, and Windows clients, including Memory Card Sync UI and save handling.

## Contract and configuration

- Use `/v1/games/{gameId}` for the HTTP and WebSocket API. Require the registered game in each relay route. Change the URL version for incompatible changes. Maintain OpenAPI for HTTP and document the WebSocket handshake, relay frames, envelope validation, and errors separately. Game clients own the contents of encrypted messages and the save format.
- Keep registered game IDs, enabled flags, and limits in config/relay.json. Onboarding a game should normally require a config entry and client URL and ID. Show the effective revision and policy in the monitor.
- Keep configuration in version-controlled files bundled with the Worker. Changes to game metadata and service policy ship with the Worker deployment. Revert the relevant file changes and redeploy to roll them back.

| Game | File bytes | Estimated relay bytes without gzip | Message cap | Session cap |
| --- | ---: | ---: | ---: | ---: |
| Smart Bomb (bomb2k5) | 6,932 | 12.3 KiB | 16 KiB | 64 KiB |
| Work Time Fun (hell2k) | 256,336 | 447 KiB | 64 KiB | 1 MiB |

Smart Bomb's 166 local copies were all the same size, with gzip output between 322 and 400 bytes. Sync sends BOMBSAVE.BIN alone. Work Time Fun syncs BH2000.BIN, whose size comes from hell2k/SAVEDATA.md. No local copy was available. Relay estimates include nested Base64. Session caps allow one uncompressed transfer in each direction.

Enforce 5 MiB per sender IP across games and 512 MiB across the service per UTC day. Reserve UTF-8 WebSocket bytes before forwarding in either direction and record forwarded bytes separately in the monitor. Store daily IP counters under keyed pseudonyms and prune expired counters after the UTC day ends. Keep recipient confirmations separate from measured bytes. Alert at 70% of the global daily byte budget and on the next UTC reset after an alert.

## Access and abuse controls

- Room creation is public and rate-limited. Room access uses the pairing code and the host key. Apply the API admission limit before reading room creation bodies or looking up WebSocket rooms.
- Reject unknown or disabled games before allocating rooms. A game disabled for abuse should also lose its active rooms. Constrain message types, sizes and rates, peers, room life, join attempts, and transfer volumes.
- Keep saves encrypted end to end and ephemeral. The Worker can enforce the transfer envelope and quotas. Receiving clients validate the save contents. Two authorized modified clients can exchange arbitrary bytes within their allowed budget.
- Start with 60 requests per minute per IP across room creation and WebSocket upgrades, using trusted Cloudflare client metadata and returning 429 before allocating room resources. Cloudflare's edge counter is approximate and per location. Keep independent global budgets. Avoid raw IPs in dashboard metrics.

## Monitor and Telegram

- The secret monitor token is the sole dashboard credential. Verify it server-side for dashboard access, metrics reads, and test sends. Only the credential prompt is visible before authentication. A shared token does not identify an individual operator.
- Group metrics by server-validated game and stable API operation. Use OpenAPI operation IDs for HTTP and stable IDs for WebSocket operations. Track unattributed rejections. Provide filters for game, operation, and time range, plus charts for traffic, errors, latency, concurrent sessions, relay bytes, quotas, and refusal reasons.
- Send one access alert per authenticated dashboard opening. Deduplicate retries. Polling does not send alerts. The global WebSocket quota alert includes a forwarded-byte breakdown by game. Alarms deliver quota and recovery alerts outside the transfer path.
- Add an authenticated test button with optional plain text. The proposed limit is 500 characters and three tests per minute per Worker. Show delivery status in the monitor.
- Send directly from the TypeScript Worker to a predefined Telegram chat. Keep TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Worker Secrets and out of logs, responses, repo files, and browser code. The Telegram request URL contains the bot token. Apprise was considered. The owner has no instance, and the agreed direction is the direct Telegram integration.

## Working style

Keep the project proportional to its narrow scope and expected low traffic. Prefer simple config, explicit interfaces, server-side enforcement, and a monitor that answers operational questions without filler. Use English in repository files and Italian in conversation with the owner. Preserve attribution when moving existing code. Keep game files, extracted assets, secrets, and private builds out of public repos. Inspect staged files and run the applicable publication check before uploading project material.
