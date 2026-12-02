# Contract notes from the Android app

The Android tracker follows contract 0.3.2. The three tunables and the
`fault` field requested here earlier are in the contract now. What is left:
a few Android-side constants, and the places where Android reads the rules
more strictly than the text, so the iPhone tracker can match or the
contract can settle them.

## Constants that could become tunables

All live in `app/src/main/java/cc/aaro/corduroy/core/Model.kt` (`Rules`) or
`JumpDetector.kt`.

| Constant | Value | What it does |
| --- | --- | --- |
| `MOVE_CONFIRM_FIXES` | 3 | Distance movement needs this many good fixes in a row beyond the movement radius (review fix: indoor GPS wander). A trustworthy speed counts at once. |
| `OUTSIDE_CONFIRM_MS` | 60 s, at most half of `outside_stop_s` | The outside timer stops tracking only after a second good outside fix at least this long after the first (review fix: one outlier then silence). |
| `PRESSURE_MOTION_HPA` | 0.4 hPa | A barometer change this big between paused checks counts as a motion signal (lifts and gondolas climb). |
| Jump free fall | below 4 m/s², blips up to 60 ms, 100 ms to 3 s | What counts as airtime; the contract's `jump_min_airtime_ms` then filters. Jumps count only while moving at `move_speed_mps` or faster. |

## Where Android is stricter than the text

- **Movement:** besides the contract's rule, the reference fix never moves to
  a sharper fix at the same spot, and distance needs `MOVE_CONFIRM_FIXES` in a
  row. During a paused check one fix no worse than `good_fix_accuracy_m`
  beyond the radius is enough.
- **Outside:** the stop also needs the confirmation above. If the tracker
  pauses first, the paused checks decide.
- **Paused checks:** a check that finds no good fix at all keeps the gap at
  `paused_check_min_s` when the pause itself came from missing fixes, unless
  a steady barometer says the phone is not climbing or descending (then it
  doubles as usual). A motion signal within `paused_check_min_s` of the last
  check schedules the next one at that point instead of starting it at once.
- **Config while tracking:** a new config without a trip, an area, or a
  readable zone and closing time is ignored except for its tunables; the day
  keeps the one it started with.
- **fault:** pings keep carrying it while the fault lasts (otherwise the next
  normal ping would clear it); the `state` event goes once.
- **Low battery:** the fused location provider is asked for one fix every
  `battery_low_fix_interval_ms`; Android manages the GPS duty cycle itself.
- **Photos and videos:** an EXIF or video position outside the area plus
  buffer is left out, so the server places the item from the track.
- **`app_closed`:** not sent on Android. Swiping the app away does not stop
  the tracker, and a force stop cannot be seen from inside the app.

## Web map inside the app (matches web/README.md)

MAPS loads `<server>/#token=<rider token>` in a full-screen WebView with DOM
storage on, then calls `window.Corduroy.setToken(token)` once each page has
loaded. Save buttons go through Android's DownloadManager with the URL
exactly as the page gives it. A chat alert opens the map at the note's `url`.
