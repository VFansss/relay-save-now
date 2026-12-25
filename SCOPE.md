# relay-save-now scope

## Status and intent

The owner chose relay-save-now as the name for this small, public AGPL-3.0-only project. The initial main branch contains a draft OpenAPI file and static game configuration. Worker implementation, monitor changes, Telegram, and migration are pending.

Extract the shared save relay from hell2k so the third game can integrate via a relay URL, a game ID, and a documented contract. Today hell2k owns the server and bdu2k5 hosts its own Wrangler configuration pointing into the hell2k submodule. Keep the player-facing Memory Card Sync label. Keep a versioned reference for local relay development where needed. Preserve compatible client behavior and existing deployment URLs during migration where feasible. Whether hell2k's Ad-Hoc, lobby, and mock APIs move too is open. The proposed first move is save relay and its monitor.

The public integration surface is the HTTP API and the versioned WebSocket protocol. This repository owns the relay service, its configuration, and its monitor. Game repositories own their Web, Android, and Windows clients, including Memory Card Sync UI and save handling.

## Contract and configuration

- Maintain OpenAPI for HTTP and document versioned WebSocket handshake, messages, and errors separately. Distinguish the existing protocol from the draft API.
- Keep registered game IDs, enabled flags, and limits in config/relay.json. Onboarding a game should normally require a config entry and client URL and ID. Show the effective revision and policy in the monitor.
- Prefer validated, atomic config updates with rollback and independent publication from Worker code. The static file exists. The publication mechanism is pending.

| Game | File bytes | Estimated relay bytes without gzip | Message cap | Session cap |
| --- | ---: | ---: | ---: | ---: |
| Smart Bomb (bdu2k5) | 6,932 | 12.3 KiB | 16 KiB | 64 KiB |
| Work Time Fun (hell2k) | 256,336 | 447 KiB | 64 KiB | 1 MiB |

Smart Bomb's 166 local copies were all the same size, with gzip output between 322 and 400 bytes. Sync sends BOMBSAVE.BIN alone. Work Time Fun syncs BH2000.BIN, whose size comes from hell2k/SAVEDATA.md. No local copy was available. Relay estimates include nested Base64. Session caps allow one uncompressed transfer in each direction.

Start with 32 MiB over a rolling five minutes and 512 MiB per day globally, with an alert at 70%. Tune from observed traffic. Count WebSocket payload bytes on the Worker once per message accepted for forwarding, across both directions. Keep recipient confirmations separate from measured bytes.

## Access and abuse controls

- A public URL alone should confer no relay access. Bind tickets to the game, operation, and room and role where applicable. Issuance and whether game sync stays account-free remain open.
- Reject unknown or disabled games before allocating rooms. A game disabled for abuse should also lose its active rooms. Constrain message types, sizes and rates, peers, room life, join attempts, and transfer volumes.
- Keep saves encrypted end to end and ephemeral. The Worker can enforce the transfer envelope and quotas. Receiving clients validate the save contents. Two authorized modified clients can exchange arbitrary bytes within their allowed budget.
- Start with 60 requests per minute per IP across room creation and WebSocket upgrades, using trusted Cloudflare client metadata and returning 429 before allocating room resources. Cloudflare's edge counter is approximate and per location. Keep independent global budgets. Avoid raw IPs in dashboard metrics.

## Monitor and Telegram

- The secret monitor token is the sole dashboard credential. Verify it server-side for dashboard access, metrics reads, and test sends. Only the credential prompt is visible before authentication. A shared token does not identify an individual operator.
- Group metrics by server-validated game and stable API operation. Use OpenAPI operation IDs for HTTP and stable IDs for WebSocket operations. Track unattributed rejections. Provide filters for game, operation, and time range, plus charts for traffic, errors, latency, concurrent sessions, relay bytes, quotas, and refusal reasons.
- Send one access alert per authenticated dashboard opening. Deduplicate retries. Polling should never send alerts. Send threshold and recovery alerts grouped by game and operation, outside the transfer path.
- Add an authenticated test button with optional plain text. The proposed limit is 500 characters and three tests per minute per Worker. Show delivery status in the monitor.
- Send directly from the TypeScript Worker to a predefined Telegram chat. Keep TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Worker Secrets and out of logs, responses, repo files, and browser code. The Telegram request URL contains the bot token. Apprise was considered. The owner has no instance, and the agreed direction is the direct Telegram integration.

## Working style

Keep the project proportional to its narrow scope and expected low traffic. Prefer simple config, explicit interfaces, server-side enforcement, and a monitor that answers operational questions without filler. Use English in repository files and Italian in conversation with the owner. Preserve attribution when moving existing code. Keep game files, extracted assets, secrets, and private builds out of public repos. Inspect staged files and run the applicable publication check before uploading project material.
