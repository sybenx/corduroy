# Contract notes from the Android app

The Android tracker follows contract 0.8.3 (Start never depends on a trip:
inside an open resort it records, anywhere else it waits for one; drive-bys
go back to waiting; Start anyway; resort picked at Start or on arrival;
track uploads as it goes on any network; jumps use `jump_freefall_g`,
`jump_contact_g` and `jump_max_airtime_ms`). It still works against a 0.7.1
server, except that such a server refuses the `waiting` pings (its map then
just doesn't show the rider waiting) and counts a drive-by's `waiting` event
as rejected. The tunables and the `fault` field requested here earlier are
in the contract now. What is left:
a few Android-side constants, and the places where Android reads the rules
more strictly than the text, so the iPhone tracker can match or the
contract can settle them.

## Constants that could become tunables

All live in `app/src/main/java/cc/aaro/corduroy/core/Model.kt` (`Rules`).

| Constant | Value | What it does |
| --- | --- | --- |
| `MOVE_CONFIRM_FIXES` | 3 | Distance movement needs this many good fixes in a row beyond the movement radius (review fix: indoor GPS wander). A trustworthy speed counts at once. |
| `OUTSIDE_CONFIRM_MS` | 60 s, at most half of `outside_stop_s` | The outside timer stops tracking only after a second good outside fix at least this long after the first (review fix: one outlier then silence). |
| `PRESSURE_MOTION_HPA` | 0.4 hPa | A barometer change this big between paused checks counts as a motion signal (lifts and gondolas climb). |
| `FIXLESS_MIN_CHECKS` | 10 | Without a barometer, a pause that came from missing fixes keeps checks at the minimum gap at most this many times, then backs off. |
| `UploadRules.TRACK_FLUSH_MS` | 5 min | While tracking, points go up at least this often (or every `batch_max_points`, whichever comes first) over any network (0.5.2). |
| `MOTION_CHECK_MIN_MS`, `MOTION_CHECK_MIN_FIXES` | 10 s, 3 fixes | A check started by a motion signal settles on a near fix only after this, so a car pulling out of its spot shows its move. |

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
  doubles as usual); without a barometer, for at most `FIXLESS_MIN_CHECKS`
  checks in a row. A check started by a motion signal settles on a near fix
  only after `MOTION_CHECK_MIN_MS` and `MOTION_CHECK_MIN_FIXES`, and the
  next check then stays at `paused_check_min_s`. A motion signal within
  `paused_check_min_s` of the last check schedules the next one at that
  point instead of starting it at once.
- **Config while tracking:** while recording or waiting, a new config with
  no usable resort (an area plus a readable zone and closing time) is used
  for its tunables only and not saved, so a restart can't bring it back; a
  recording day keeps the resort it started with.
- **Config while waiting:** fetched again during a waiting check when the
  saved one is over 10 minutes old (at most once a minute), so a resort
  added during the day is watched too.
- **Waiting with no readable resort:** waiting ends at the latest day over
  of every resort; when no resort's closing time can be read (or there are
  no maps yet), it ends at the phone's own midnight.
- **Refused batches:** a points batch refused with 413 or 422 is kept on the
  phone, counted in the bridge's `appInfo().set_aside_points` for the map to
  show, and retried once a day with the same batch id.
- **Low battery:** the fused location provider is asked for one fix every
  `battery_low_fix_interval_ms`; Android manages the GPS duty cycle itself.
- **Photos and videos (0.3.4):** "this phone's camera" is the camera's own
  app as the item's owner (Android 11+), else the DCIM folder, else EXIF
  Make or Model; screenshots and other apps' folders (WhatsApp, downloads,
  shared items) are skipped. An item with a location but no boundary to judge
  it by stays on the phone. Originals are not copied at all: they are read
  straight from the photo library when they may be sent, so free space only
  matters for the small previews (kept 500 MB clear). An original edited
  after it was declared stays on the phone; its preview remains on the map.
- **`app_closed`:** not sent on Android. Swiping the app away does not stop
  the tracker, and a force stop cannot be seen from inside the app.

## Web map inside the app (matches web/README.md)

The app opens at `<server>/` in a full-screen WebView with DOM storage on
(`#token=<rider token>` added once joined; the web's join overlay shows when
there is none). After each page load it calls
`window.Corduroy.setToken(token)`, or `clearToken()` when not joined, then
`window.Corduroy.onTrackerState(json)`, and `onTrackerState` again on every
change. Save buttons go through Android's DownloadManager with the URL
exactly as the page gives it. A chat alert opens the map at the note's `url`.
The bridge calls and the state are listed in `README.md`.

Android choices the web should know:

- `setup_needed` covers the three rows recording depends on (location all
  the time, notifications, keep running in the background). Photos are
  extra: `appInfo().photos_allowed`.
- `start()` without location access opens Setup and starts recording the
  moment location is allowed; the web needs no separate step.
- `stop()` with nothing running clears a refused Start's stop card
  (`stop_reason` back to null).
- `setCellUpload(on)` takes `true` or `false` (a JS boolean arrives as that
  text); anything else is ignored.
- Android adds `window.CorduroyApp` to every frame of the page, iframes
  included. The app answers only while the page itself is on its own
  server (getters return `""` elsewhere), so the map should not embed other
  sites' frames.
- `signOut()` also forgets this phone's device id: the server answers a
  join from a known device with its old rider, so "join as someone else"
  needs a new one. `deviceId()` returns the new id after a sign-out.
- `update_line` is the part after "Hesh 0.4.0 · " and null until the first
  check; `update_needs_tap` asks for one `installUpdate()` tap.
