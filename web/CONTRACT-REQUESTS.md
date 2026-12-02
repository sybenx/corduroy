# Contract requests from the web map

Changes the map would like in `schema/openapi.yaml`.

## Done

- `LastSeen.state_since`: added in 0.2.3. The rider card shows "On a break for
  12 min" when it is present.
- Web push payload: `PushNote` in 0.2.6; the service worker reads it.

## 1. Keep names of riders who left (nice to have)

Messages and media from a rider no longer in `Group.riders` show as
"Someone". If riders can be removed, `GET /api/group` could keep them with a
`left: true` flag so names still read right in old chat.
