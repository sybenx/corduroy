# Contract requests from the web map

Changes the map would like in `schema/openapi.yaml`.

## Done

- `LastSeen.state_since`: added in 0.2.3. The rider card shows "On a break for
  12 min" when it is present.
- Web push payload: `PushNote` in 0.2.6; the service worker reads it.

## 1. `Group.palette` (needed for the You sheet)

**What:** the group's color list on `Group` (as returned by `GET /api/group`
and inside `Me.group`), e.g. `palette: ["#e6194b", ...]`.

**Why:** the You sheet lets a rider change color. The palette is only
served by `GET /api/group/riders?code=`, which needs the code that a joined
phone no longer has. Until then the map uses the server's default palette
(and keeps the rider's current color), so a group made with a custom
`--palette` would offer the wrong colors. The map already reads `palette`
from `GET /api/group` when it is there.

## 2. Keep names of riders who left (nice to have)

Messages and media from a rider no longer in `Group.riders` show as
"Someone". If riders can be removed, `GET /api/group` could keep them with a
`left: true` flag so names still read right in old chat.
