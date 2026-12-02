# Contract requests from the iPhone tracker

`schema/openapi.yaml` is unchanged by the iPhone work. The app was built against 0.2.1; nothing the
tracker sends or reads changed through 0.2.5. These are the changes and clarifications the tracker
needs, in priority order. Until they land, the iPhone app does what each item says under "iPhone
today", so Android can match it now.

## 1. Tunables for the movement rule and the paused checks (needed for Android parity)

"No movement for `pause_after_still_s`" needs a definition of movement, and Paused needs a way to
notice movement with full-rate GPS off. Neither is in `Tunables`, so today these values are
compiled in, which the contract forbids. Proposal: add them to `Tunables` as optional fields. The
iPhone already reads every one of them when the server sends it.

| Field | iPhone default | Meaning |
| --- | --- | --- |
| `move_radius_m` | 30 | A fix this far from the movement reference counts as movement... |
| `move_speed_mps` | 1.5 | ...or a reported speed this fast, when its speed accuracy is no worse than half the speed and the fix is within `good_fix_accuracy_m`. |
| `good_fix_accuracy_m` | 20 | A GPS check (Paused) or a sampled fix (low battery) ends early at this accuracy. |
| `record_max_accuracy_m` | 100 | Fixes worse than this are not stored or sent (cell-tower fixes in a gondola). |
| `paused_check_min_s` | 30 | First GPS check this long after pausing. Motion seen resets the doubling to this, and motion can trigger a check at most every half of it. |
| `paused_check_max_s` | 300 | The gap between checks doubles while still, up to this. |
| `gps_window_s` | 20 | How long one GPS check (or low-battery sample) may keep the GPS on. |
| `start_fix_timeout_s` | 20 | How long START looks for a fix before deciding. |
| `watchdog_s` | 600 | The phone shows "Tracking stopped" if the tracker goes quiet this long. |

The movement rule, exactly as the iPhone runs it (please hold Android to the same):

- Only fixes with accuracy no worse than `outside_min_accuracy_m` are used for movement.
- Moved = distance from the reference fix > max(`move_radius_m`, reference accuracy + fix accuracy),
  or the speed clause above. When moved, the fix becomes the new reference.
- The motion coprocessor reporting walking, running, cycling or a vehicle (confidence medium or
  high) also counts as movement while Riding, and triggers a GPS check while Paused.
- Riding goes to Paused when nothing counted as movement for `pause_after_still_s`, including when no
  fixes arrive at all.
- Paused: GPS checks start `paused_check_min_s` after pausing, double while the rider stays put, cap
  at `paused_check_max_s`, and go back to the minimum on motion. A check that sees movement (against
  the pause spot) resumes Riding.

## 2. Battery rules while charging

**iPhone today:** while the phone is charging (cable or battery pack), neither battery rule applies:
no slow-down at `battery_low_pct`, no stop at `battery_stop_pct`, and START is allowed under
`battery_stop_pct`. A phone on a battery pack at 8% is not draining. Proposal: say so in the
`Tunables` description so Android does the same.

## 3. START after the day is over

**iPhone today:** START is refused after lifts-close plus `day_over_after_min` ("The lifts are closed
for today"), because starting would stop again at once with `day_over`. The contract lists the START
conditions as "inside the boundary, with a current trip"; please add this one.

## 4. Paused riders go stale

The contract says pings go out every `live_interval_s` while Riding and on state changes, so a Paused
rider sends nothing more and becomes `stale` after `stale_after_s` (180 s). A long lunch then shows as
"stale" on the map rather than "paused", and "paused riders look different" only lasts three minutes,
which also cuts short 0.2.3's "On a break for 12 min" (`LastSeen.state_since`). Options:

- (a) Trackers send a ping every `stale_after_s / 2` while Paused (cheap: one small request every
  90 s), or
- (b) the server keeps a rider whose last ping said `paused` out of `stale` for longer (a separate
  `paused_stale_after_s`).

**iPhone today:** follows the contract as written (no pings while Paused). Either option is a small
change on the phone.

## 5. Where MAPS goes

**iPhone today:** MAPS opens the server address (`https://ski.aaro.cc/`) in the browser. If the map
lives elsewhere, add `map_url` to `TrackerConfig` (or say in the contract that `/` serves it).

## 6. Small clarifications

- **"Recent" for the fix on a paused or stopped ping:** the iPhone sends the last inside fix when it
  is younger than `stale_after_s`, else no fix.
- **Late day-over:** if the phone only notices the day is over later (it was off, or iOS ended the
  app), the state event's `t` is the day-over moment itself; the ping's `t` is when it is sent.
- **low_power changes:** when the battery rule turns on or off, the iPhone sends a `state` event (same
  state, new `low_power`) and a live ping right away. Confirm Android does the same.
- **START with a poor fix:** a fix worse than `outside_min_accuracy_m` refuses START only if it is
  outside the boundary plus buffer by more than its own accuracy radius; a good fix must be inside.
- **`batt` when unknown:** the iPhone simulator reports no battery level; the app then sends 100.
  Real phones always know. Consider making `batt` nullable like `LastSeen.batt`.
