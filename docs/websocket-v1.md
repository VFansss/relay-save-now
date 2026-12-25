# Memory Card Sync WebSocket v1

Use the [HTTP contract](../openapi.yaml) to create a room. Both devices connect
to `/v1/games/{gameId}/rooms/{code}` with a WebSocket upgrade. The host adds
`?key=<hostKey>`. Both peers use the same game and API version as the room
creator. Accounts are unnecessary. URL versions change for incompatible API changes.

Room frames are UTF-8 JSON text messages. The server sends
`{"r":"hello","v":1,"kind":"memory-card","role":"host"}` to the host.
It sends `hello` with `role: "guest"` and a `link` to the guest, and
`{"r":"join","link":"g1"}` to the host. A room admits one guest at a time.
Wait for an admission frame before exchanging peer messages.

| Sender → recipient | Frame |
| --- | --- |
| Host → relay | `{"r":"m","link":"g1","m":<payload>}` |
| Guest → relay | `{"r":"m","m":<payload>}` |
| Relay → host | `{"r":"m","link":"g1","m":<payload>}` |
| Relay → guest | `{"r":"m","m":<payload>}` |
| Relay → host when a guest leaves | `{"r":"gone","link":"g1"}` |
| Host → relay after a confirmed transfer | `{"r":"note","kind":"mc_transfer"}` |
| Relay → client on room closure or refusal | `{"r":"closed","reason":<reason>}` |

Possible closure reasons are `host_left`, `expired`, `idle`, `full`, `not_found`,
`limit`, `busy`, `version`, and `bad_frame`. A room refusal may arrive after
HTTP `101` and is followed by a WebSocket close. The relay can refuse missing
rooms and rate-limited requests before upgrading. The wire behavior is
defined in [protocol.ts](../src/core/protocol.ts) and [room.ts](../src/core/room.ts).

| Peer envelope in `m` | Fields |
| --- | --- |
| `pair_hello` | `t`, `device` (up to 128 characters), `nonce` (16 bytes), `pub` (65 bytes) |
| `pair_resume` | `t`, `device` (up to 128 characters), `nonce` (16 bytes) |
| `enc` | `t`, `iv` (12 bytes), `ct` (at least 16 bytes, including the authentication tag) |

Binary envelope fields use padded standard Base64. On first pairing, users
confirm the displayed verification code. Both devices verify encrypted messages
and saves locally. The relay only validates the envelope, enforces
[game and service limits](../config/relay.json), and forwards the bytes.
