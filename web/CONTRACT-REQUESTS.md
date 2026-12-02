# Contract requests from the web map

Changes the map would like in `schema/openapi.yaml`.

## Done

- `LastSeen.state_since`: added in 0.2.3. The rider card shows "On a break for
  12 min" when it is present.

## 1. Describe the web push payload (needed before chat alerts ship)

**What:** a short schema for the body the server sends through web push, for
example `PushPayload { title, body, tag?, url? }`: `title` the sender's name,
`body` the message text, `tag` one per group so alerts stack, `url` where a tap
should open (`/?chat=1`).

**Why:** the service worker shows whatever arrives. Today it assumes the shape
above and falls back to plain text. Writing it down keeps the server and the
worker from guessing.

## 2. Keep names of riders who left (nice to have)

Messages and media from a rider no longer in `Group.riders` show as
"Someone". If riders can be removed, `GET /api/group` could keep them with a
`left: true` flag so names still read right in old chat.
