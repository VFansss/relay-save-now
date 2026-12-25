# Relay tickets

An operator-controlled service issues tickets after authorizing the game and
the requested operation. The issuer is a deployment dependency. The relay
has no public ticket minting endpoint. Keep the signing key in the issuer and
Worker secrets. Game clients receive only the individual tickets they need.

Use a random signing secret of at least 32 bytes and sign using `HS256`.
The Worker and issuer use the same UTF-8 secret. Include these JWT claims.

| Claim | Value |
| --- | --- |
| `iss` | `relay-save-now` |
| `aud` | `relay-save-now/v1` |
| `iat`, `exp` | Epoch seconds, with a lifetime of at most 120 seconds |
| `jti` | Unique, random URL-safe identifier of 16 to 80 characters |
| `gameId` | Registered game from the URL |
| `op` | `create` or `join` |
| `room` | Canonical room code from the relay response or pairing flow, required for `join` |
| `role` | `host` or `guest`, required for `join` |

For `POST /rooms`, send `Authorization: Bearer <JWT>`. An already paired
device also uses a `create` ticket for rendezvous, then a `join` ticket for the
role returned by the relay. Each WebSocket attempt needs its own `join` ticket.

For the WebSocket upgrade, offer the subprotocols `relay-v1` and `ticket.<JWT>`.
The relay selects `relay-v1` and never echoes the ticket. Browser clients can
pass both values as the second argument to `new WebSocket(url, protocols)`.
The host still supplies the `key` query parameter returned at room creation.

Tickets are consumed before room allocation or upgrade. Request a fresh ticket
for retries. If the relay has no signing secret, room creation and upgrades
return `503`. The game-scoped health endpoint remains available.
