# Contract requests from the iPhone tracker

`schema/openapi.yaml` is unchanged by the iPhone work. The app is built against contract 0.5.2.

Settled and retired: the movement and paused-check tunables (0.3.0), battery rules while charging
and at-or-below, START after day over or with an unreadable trip, paused riders going stale (a ping
after every paused check, `paused_stale_after_s`), the clarifications on the recent fix, late
day-over, `low_power` changes and START with a poor fix, `fault` repeating on every ping while it
lasts (0.3.3), and the jump thresholds as tunables (0.3.3). The iPhone follows the `Tunables` rules,
including "Photos and videos" (0.3.4), as written.

Still open, in priority order. Until each lands, the iPhone does what it says under "iPhone today".

## 1. Where MAPS goes

**iPhone today:** MAPS opens the server address (`https://ski.aaro.cc/`) in the browser. If the map
lives elsewhere, add `map_url` to `TrackerConfig` (or say in the contract that `/` serves it).

## 2. `batt` when unknown

The iPhone simulator reports no battery level; the app then sends 100. Real phones always know.
Consider making `LivePing.batt` nullable like `LastSeen.batt`.

## 3. Notes on how the iPhone reads the photo rule (0.3.4)

iOS has no public way to tell a Shared Library item from someone else. The iPhone uses what it has:
camera details in the file (TIFF Make and Model for photos, make and model metadata for videos;
saves from chats and the web have none), the time an item reached the library (iOS 26 and later:
more than 10 minutes after it was taken means synced or saved), and this phone's camera model,
learned from items that reached the library within 10 seconds of being taken (another model is
then skipped). Someone else's phone of the same model, shared within 10 minutes, can still slip
through. Android may want the same signals so both behave alike.

## 4. The group's palette after joining

The You screen offers the group's colors, but only the join screen (`GET /api/group/riders?code=`)
lists the palette, and the phone doesn't keep the code. **iPhone today:** it keeps the palette from
the join screen with its identity; a phone that joined before that uses the server's usual palette
plus every color in use, and a color outside the group's palette gets "That color isn't one of your
group's colors." Adding `palette` to `Group` (so `GET /api/me` and `GET /api/group` carry it) would
let every phone offer exactly the group's colors.
