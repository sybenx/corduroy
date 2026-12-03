# Contract requests from the iPhone tracker

`schema/openapi.yaml` is unchanged by the iPhone work. The app is built against contract 0.8.5
and still works with a 0.7.1 server (a missing `group_code`, `waiting_check_s`,
`drive_by_climb_m` or `drive_by_dwell_s` falls back to the typed code and the contract's defaults).

Settled and retired: the movement and paused-check tunables (0.3.0), battery rules while charging
and at-or-below, START after day over or with an unreadable trip, paused riders going stale (a ping
after every paused check, `paused_stale_after_s`), the clarifications on the recent fix, late
day-over, `low_power` changes and START with a poor fix, `fault` repeating on every ping while it
lasts (0.3.3), the jump thresholds as tunables (0.3.3), the group's palette on `Group` (0.6.1), and
Waiting, drive-bys, Start anyway and the group code on `Me` (0.8.0 to 0.8.3), and the drive-by dwell,
the rough-fix START and one meaning of "good fix" (0.8.5). The iPhone follows the
`Tunables` rules, including "Photos and videos" (0.3.4), as written.

Still open, in priority order. Until each lands, the iPhone does what it says under "iPhone today".

## 1. Where Open the map goes

**iPhone today:** Open the map opens `<server>/#token=<rider token>` in Safari, the web map's own
sign-in link (`web/src/auth.ts`). If the map ever lives elsewhere, add `map_url` to
`TrackerConfig` (or say in the contract that `/` serves it and takes `#token=`).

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

## 4. Notes on reading `FR.TerrainStatusFeed` (0.7.0)

Vail Resorts pages set `FR.TerrainStatusFeed` twice, and the page is left holding the second copy.
The first copy has the numbers the contract describes and `Date` as "/Date(ms)/". The second has the
same values as names (`Status` "Closed", "Open", "Scheduled", ...; `Difficulty` "Green", "Blue",
"Black", "DoubleBlack", "TerrainPark", "Extreme", "Unknown"; `TrailType` "Skiing", "Unknown") and
`Date` as ISO 8601 with an offset and seven decimals ("2026-12-02T20:15:07.8024702-07:00"). The
iPhone reads both. Two values the contract does not list: `Difficulty` 7 "Extreme" (Breckenridge,
Beaver Creek: chutes and other extreme terrain), sent as `double_black`, and 0 "Unknown" (access
gates such as "Lake Chutes Gate", `TrailType` "Unknown"), sent as `unknown`. Consider `extreme` in
the difficulty enum. `IsGroomed` is often null (most of Park City); it goes as false. Android
will want the same reading.
