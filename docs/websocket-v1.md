# Memory Card Sync WebSocket v1

Use the [HTTP contract](../openapi.yaml) to create a room. Both devices connect
to `/v1/games/{gameId}/rooms/{code}` with a WebSocket upgrade. The host adds
`?key=<hostKey>`. Both peers use the same game and API version as the room
creator. Each upgrade requires a [join ticket](relay-tickets.md). URL versions
change for incompatible API changes.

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
HTTP `101` and is followed by a WebSocket close. Ticket and rate failures
can be rejected before upgrading. The wire behavior is
defined in [protocol.ts](../src/core/protocol.ts) and [room.ts](../src/core/room.ts).

Initial pairing exchanges `pair_hello` messages and asks both users to confirm
the displayed verification code. Reconnection uses `pair_resume` and the
devices' locally stored pairing material. Clients exchange save metadata and
transfers in `enc` envelopes and verify and acknowledge saves locally. The
relay forwards `m` as an opaque payload. [Per-game and aggregate limits](../config/relay.json)
apply along with the [room lifecycle settings](../config/legacy.json).
