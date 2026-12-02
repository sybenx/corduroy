# Contract requests from the server

## 1. `fault` on `Event` (small)

**What:** add `fault: { $ref: "#/components/schemas/TrackerFault" }` to the
`Event` schema (what the server returns), as it already is on `EventIn`.

**Why:** a `state` event can carry a fault since 0.3.0, and the server stores
it and returns it on the day's `events` and on stream `event` messages.
`Event` says "Same rules as `EventIn`" but does not list the field, so
generated clients drop it.

**What breaks without it:** nothing; clients that use generated types just
cannot see the fault on past events (the live dot still shows it through
`LastSeen.fault`).

## Done

- Let a day top-up drop track points: resolved in contract 0.2.6 by
  `Track.full`. The server sends a rider's whole track with `full: true`
  when processing took fixes out of it after the cursor (for example a
  Garmin import replacing phone fixes).
