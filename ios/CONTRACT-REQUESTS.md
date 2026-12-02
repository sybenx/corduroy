# Contract requests from the iPhone tracker

`schema/openapi.yaml` is unchanged by the iPhone work. The app is built against contract 0.3.2.

Settled and retired: the movement and paused-check tunables (0.3.0), battery rules while charging
and at-or-below, START after day over or with an unreadable trip, paused riders going stale (a ping
after every paused check, `paused_stale_after_s`), and the clarifications on the recent fix, late
day-over, `low_power` changes and START with a poor fix. The iPhone follows the `Tunables` rules as
written.

Still open, in priority order. Until each lands, the iPhone does what it says under "iPhone today".

## 1. `fault` must ride on every ping while it lasts

`TrackerFault` says it is "sent once when it starts" and "cleared by the next ping without `fault`".
Read together, a tracker that sends it once has it cleared by its very next ping, and the server
does exactly that (`last_seen.fault = ping.fault ?? null` on every ping). Android's request asked
for "sent once".

**iPhone today:** a new fault goes out once on a `state` event (same state) and on every live ping
while it lasts; the first ping without it clears it. Please reword to "sent on a `state` event once
when it starts, and on every live ping while it lasts", and check Android does the same.

What the iPhone sends: `location_off` (Location Services off for the whole phone), `no_permission`
(Location off for Corduroy), `approximate_location` (Precise Location off), `background_restricted`
(iOS says it won't deliver location in the background), `app_closed` (swiped away while tracking;
the event and ping go out in the 2 s before the app ends, and a relaunch clears it). It never sends
`restart_blocked`: the iOS cases that block a restart (Background App Refresh or Low Power Mode)
don't stop recording while the app runs, so the app warns on its own screen instead.

## 2. Where MAPS goes

**iPhone today:** MAPS opens the server address (`https://ski.aaro.cc/`) in the browser. If the map
lives elsewhere, add `map_url` to `TrackerConfig` (or say in the contract that `/` serves it).

## 3. `batt` when unknown

The iPhone simulator reports no battery level; the app then sends 100. Real phones always know.
Consider making `LivePing.batt` nullable like `LastSeen.batt`.

## 4. Jump thresholds as tunables

Only `jump_min_airtime_ms` is in `Tunables`. The detector also needs a free-fall threshold, a
landing threshold and a longest jump, which are compiled in for now. The iPhone build can only be
replaced over a cable, so the test day can't retune them. Proposal, optional with these defaults:

| Field | iPhone default | Meaning |
| --- | --- | --- |
| `jump_freefall_g` | 0.35 | In the air while the size of the acceleration (60 ms average) stays under this. |
| `jump_contact_g` | 0.6 | Landed once it is back over this for 60 ms (shorter knocks mid-air don't count). |
| `jump_max_airtime_ms` | 4000 | Longer than this is a dropped phone, not a jump. |

**iPhone today:** uses these values, sampling at 50 Hz while Riding only (not Paused, not in battery
saver). Android should match them so `biggest_air_ms` means the same on both.
