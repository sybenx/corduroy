# Corduroy for iPhone

The iPhone tracker. Tap START at the bottom of the mountain and put the phone away: it records every
run, shows you on the group map, pauses when you stop, picks up again when you move, and ends by
itself when you leave the resort or the day is over. MAPS opens the group map.

Everything it does follows `schema/openapi.yaml`. All timings and thresholds come from the server
(`/api/tracker/config`), so the build never needs changing to retune the day.

## Put it on an iPhone (free signing)

You need a Mac with Xcode, the iPhone, a cable, and your Apple ID. No paid developer account.

1. Plug the iPhone into the Mac, unlock it, and tap **Trust** if it asks.
2. Open `ios/Corduroy.xcodeproj` in Xcode.
3. If Xcode has never seen your Apple ID: **Xcode > Settings > Accounts > +**, choose Apple ID and
   sign in.
4. In the left sidebar click the blue **Corduroy** project, then the **Corduroy** target, then the
   **Signing & Capabilities** tab. Leave **Automatically manage signing** checked and set **Team**
   to your name with "(Personal Team)".
   - If Xcode says the bundle identifier is not available, change `cc.aaro.corduroy` there to
     something of your own, like `cc.aaro.corduroy.family`.
5. At the top of the window, pick your iPhone as the run destination (next to the Corduroy scheme).
   The first time, Xcode may spend a few minutes preparing the phone.
6. Press **Run** (the play button, or Cmd+R).
7. The first time on each phone, two one-off steps on the iPhone:
   - If Xcode says Developer Mode is off: **Settings > Privacy & Security > Developer Mode**, turn
     it on, let the phone restart, tap **Turn On**, then press Run again.
   - If the iPhone says "Untrusted Developer": **Settings > General > VPN & Device Management**,
     tap your Apple ID under Developer App, then **Trust**, and press Run again.
8. Corduroy opens on the iPhone. Unplug it whenever you like.

**Every week:** a free build stops opening after 7 days. The main screen says when ("This install
works until Sat, Dec 5, 3:12 PM"), turns that into a warning two days before, and a notification
comes a day before. Plug the phone in and press Run again; the app keeps everything (who you are,
any points not uploaded yet), nothing to set up again. Plan the install for the day you leave so it
lasts the whole trip.

Check the date on the main screen after Run. If it did not move, Xcode reused last week's profile:
quit Xcode, delete the files in `~/Library/Developer/Xcode/UserData/Provisioning Profiles` (older
Xcode: `~/Library/MobileDevice/Provisioning Profiles`), open Xcode and press Run again. Xcode makes
a fresh 7-day profile.

Notes:
- Xcode saves your team into `Corduroy.xcodeproj/project.pbxproj`. That change is only for your
  Mac; don't commit it (`git checkout ios/Corduroy.xcodeproj` throws it away).
- Run builds the optimized version and starts it without the debugger, so the app behaves on the
  cable exactly as it will on the mountain.
- A free Apple ID can install on up to 3 devices.

## First launch: what to tap

1. **Group code**: type the code. **Server** is already `https://ski.aaro.cc`; change it only if
   the server moved. Tap **Continue**.
2. Type your **name** and pick a **color** (taken colors are greyed out), tap **Join**. On a second
   phone for the same person, tap your name under "Already joined on another phone?" instead.
3. **Ready for the mountain**: tap **Continue** and answer the four questions in order:
   - Location: **Allow While Using App**
   - Then: **Change to Always Allow** (this is what keeps tracking going in a pocket all day)
   - Motion & Fitness: **Allow**
   - Notifications: **Allow**
4. Done. On the mountain, tap **START**.

Check once in **Settings > Corduroy**: Location is **Always** with **Precise Location** on, and
**Background App Refresh** is on. The app also says so on its main screen if any of these are off.

## What the rider sees

- **START / STOP**, the state (Off, Riding, Paused, Stopped) and why ("No movement since 12:03 PM.
  Picks up again when you move.", "You left Test Peak at 4:40 PM.").
- Battery, last upload and points waiting, whether the live spot is getting through.
- **Upload over cell data**: off by default, so the full track uploads on Wi-Fi. The live spot on
  the map always uses cell data.
- **MAPS** opens the group map in the browser (add it to the Home Screen from there).
- When this install stops working, and a warning two days before.
- The gear button: who you are, the server, **Send the tracking log**, and the recent log.

## How tracking works

| State | GPS | Moves on when |
| --- | --- | --- |
| Off | off | START, inside the resort plus buffer, with a current trip |
| Riding | best accuracy, about 1 fix a second | no movement for `pause_after_still_s`: Paused |
| Paused | coarse only, short GPS checks | movement: Riding, no tap needed |
| Stopped | off | START only |

Tracking stops for exactly four reasons: clearly outside the resort plus buffer for
`outside_stop_s` (only fixes better than `outside_min_accuracy_m` count; one bad fix does nothing;
the timer runs on its own, so it stops on time even when no more fixes come, also while Paused),
the day is over (lifts close plus `day_over_after_min`, in the resort's timezone), STOP, or battery
at or below `battery_stop_pct`. Every stop except STOP shows a notification. Stillness never stops
tracking. Nothing from outside the resort plus buffer is stored or sent.

- **Live ping** every `live_interval_s` while Riding, on every state change, and after every GPS
  check while Paused, so a long lunch shows as a break on the map, not as a lost phone.
- **Can't record** (Location off, Precise Location off, iOS holding back background location, the
  app swiped away): the map is told at once with the contract's `fault`, on every ping while it
  lasts, and the next ping without it clears it.
- **Every fix** goes into a local database with barometric pressure, and goes up in gzip NDJSON
  batches (at most `batch_max_points`) on Wi-Fi, or on cell when allowed. Points are deleted only
  after the server answers 200.
- **Battery** at or below `battery_low_pct`: one fix every `battery_low_fix_interval_ms`, with the
  GPS off in between, and `low_power` on pings. While charging, neither battery rule applies.
- START refuses with a reason: no trip, trip not started, lifts closed for today, battery too low,
  can't find you, "You're 12 miles from Test Peak", or the trip's setup can't be read.
- A batch the server can't read at all (422) is set aside with its points kept, so the batches
  after it still go up; it gets another try on the next launch.

The rules live in `Corduroy/Core/TrackerMachine.swift`, a plain Swift type with no iOS parts, fed
fixes, motion, battery and ticks with an explicit clock. `CorduroyTests` checks every transition.

## Staying alive all day in a pocket

iOS suspends apps it thinks are idle. The tracker never gives it the chance:

- **Riding:** continuous best-accuracy location with background updates on, automatic pausing off,
  and the blue location indicator, so the rider can always see it is on. On iOS 17 and later a
  background activity session is held, and on iOS 18 and later a location service session.
- **Paused:** this is the hard part, because motion updates do not wake a suspended app. Instead of
  turning location off, the app drops it to about 100 m accuracy (Wi-Fi and cell towers, GPS only
  now and then). That keeps iOS from suspending the app, so its timer, the motion chip and the GPS
  checks keep running. (Not 3 km accuracy, which would cost even less: since iOS 16.4 an app at that
  accuracy with significant-change monitoring on may be suspended.)
  - the motion chip seeing walking, running or a vehicle triggers a short best-accuracy check;
  - checks also run on a timer, starting 30 s after pausing and doubling to every 5 min during a long
    lunch, so a smooth chairlift ride that the motion chip misses is still caught;
  - a check that finds the rider away from the pause spot (or moving at walking speed or more)
    resumes Riding.

  A 2-hour lunch costs about 25 short GPS checks. Region monitoring around the pause spot is
  registered as a backstop.
- **If iOS ends the app anyway** (memory pressure, a crash, an update): significant-change monitoring
  and the pause-spot region relaunch it in the background (needs Always and Background App Refresh).
  It restores its state from disk, re-takes its location sessions at once, and carries on: Riding
  continues, Paused does a GPS check right away. If tracking had been reported as stopped, the
  notification is replaced with "Tracking again".
- **The safety net:** while tracking, a "Tracking stopped. Open it to keep tracking." notification is
  scheduled 10 minutes ahead and pushed back every minute. If the app dies or stalls for any reason,
  it goes off, so tracking never ends without the rider knowing.

What the rider is told in each odd case:

| Case | What happens |
| --- | --- |
| Swiped away in the app switcher | Tracking stops. A notification right away: "Corduroy was closed. Tracking stopped. Open Corduroy to keep recording your day." The map is told within 2 s (`app_closed`). Opening the app picks up without START. iOS documents relaunching a swiped-away app for location events, but iOS 26 is reported not to, so the app doesn't promise it. |
| iOS suspends the app anyway | The log says `asleep for N min (iOS suspended the app)` when it wakes. Past 10 minutes the safety-net notification has gone off, so it is replaced with "Tracking again". |
| Location changed to While Using | Tracking keeps going while the app is alive; notification and on-screen note to set Always. |
| Location turned off | Notification: tracking can't record. Paused until it is back. |
| Precise Location turned off | Notification and note: runs won't show up. START asks for precise location for the session. A relaunch by iOS with it off posts the notification too. |
| Low Power Mode | Tracking runs as normal, but iOS can't relaunch the app; the screen says so. |
| Background App Refresh off | Same: the screen asks to turn it on. |
| Airplane mode, no signal | GPS keeps working; fixes are saved and go up later; live pings resume with signal. |
| Phone clock wrong | The screen says how far off it is (measured against the server). |
| Phone in another timezone | Days and lifts-close always use the resort's timezone. |
| Phone relaunched after the day ended | Stops with `day_over`, dated to when the day ended. |

## Battery

Estimates from typical figures for GPS trackers on recent iPhones, not measured on a phone yet:

| State | Per hour | Where it goes |
| --- | --- | --- |
| Riding | about 4 to 7% | GPS at 1 Hz, a live ping every 45 s |
| Riding, battery saver (under 20%) | about 1.5 to 3% | GPS on a few seconds per fix, every 30 s |
| Paused | about 1 to 2%, **measure on the test day** | coarse 100 m location, a short GPS check every 30 s to 5 min, a ping after each check |
| Stopped, Off | about 0% | nothing runs |

A typical day (6 hours riding, a long lunch) uses roughly 30 to 45% on top of normal use. The Paused
number is the least certain: how often iOS uses GPS for 100 m accuracy depends on Wi-Fi around the
lodge, so measure it on the test day (sit Paused for an hour and compare the battery levels on the
ping lines in the log). Cold
batteries drain faster: an inside pocket helps. The test day should replace these guesses with real
numbers: every live ping line in the log carries the battery level.

## A 20-minute check on the real iPhone

The simulator does not suspend apps the way a phone does, so before the trip, with the test resort
drawn around home:

1. Tap START, lock the phone, put it in a pocket and walk for 5 minutes.
2. Sit still for 5 minutes, then walk again for 5 minutes.
3. Open the gear sheet and tap **Send the tracking log**. Expect `riding -> paused` about two minutes
   into sitting, a `GPS check` line every so often while sitting, and `paused -> riding` within a
   minute of walking again. The map should show the walk.
4. Swipe Corduroy away in the app switcher: the "Corduroy was closed" notification should appear
   at once. Open it again: tracking carries on without START.

## Troubleshooting

Gear button > **Send the tracking log** shares a text file: a status header (permissions, Low Power
Mode, battery, server, tunables, points waiting) and the rolling log (state changes and why, GPS mode
changes, pings, uploads, permission changes, relaunches). Useful lines:

- `state riding -> paused: still after 120 s`, `state paused -> riding: moved 84 m`
- `gps keepAlive -> high` (a GPS check starts), `GPS check: ±5 m fix, no movement; next in 40 s`
- `restart-on-move on` (relaunch backstop armed), `left the pause spot region`
- `launch by iOS for a location event` and `picking up the paused session after launch`
- `app closed while tracking (swiped away, or ended by iOS)`, then `closing: sent ping and events`
- `asleep for 12 min (iOS suspended the app)`: iOS stopped the app's clock for that long
- `can't record: approximate_location`, then `can record again`
- `batch 1a2b3c4d set aside: the server could not read it (422)`
- `install works until 2026-12-05T22:12:00Z` (also in the header of the shared log)

## Building and testing

```bash
cd ios
swift test                                   # the tracker rules on the Mac, no simulator

xcodebuild -project Corduroy.xcodeproj -scheme Corduroy -configuration Debug \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build

xcodebuild -project Corduroy.xcodeproj -scheme Corduroy \
  -destination 'platform=iOS Simulator,name=iPhone 17' CODE_SIGNING_ALLOWED=NO test
```

**A ski day in the simulator.** `Tools/sim_route_test.py` boots a simulator headless (or reuses a
booted one), starts `Tools/mock_server.py` (a stand-in server for the tracker endpoints, with fast
tunables and a made-up resort in the North Pacific), installs a Debug build, grants Location, starts
tracking, sends the app to the background, and plays `Tools/routes/test-peak-day.gpx`: ride, stand
still, ride again, leave the resort. Midway it kills the app and opens it again. It then checks the
state events (riding, paused, riding, stopped for boundary), that riding resumed within 30 s of
moving again, the pings (riding pings with a fix, paused pings at most one check apart, no `fault`),
the uploaded batches and that nothing from outside the resort reached the server, and cleans up
after itself.

```bash
python3 Tools/sim_route_test.py \
  --app <DerivedData>/Build/Products/Debug-iphonesimulator/Corduroy.app --out /tmp/corduroy-route
```

The same GPX works in Xcode (Debug > Simulate Location) against the mock server:
`python3 Tools/mock_server.py --port 8787`, group code `TEST`, server `http://127.0.0.1:8787`.

Debug builds accept launch arguments for this test (`-CorduroyTestServer`, `-CorduroyTestJoin
"code|name|#color"`, `-CorduroyTestSkipSetup YES`, `-CorduroyTestStart YES`, and
`-CorduroyTestQuiet YES` to skip the questions after START, for screenshots, and
`-CorduroyTestInstallHours 30` to pretend the install ends in 30 hours). Release builds, which is
what Run installs on a phone, leave them out.

Layout: `Corduroy/Core` (rules, boundary math, store, codecs; plain Foundation, shared with
`Package.swift`), `Corduroy/App` (CoreLocation, motion, uploads, notifications), `Corduroy/Views`
(SwiftUI), `CorduroyTests`, `Tools`. The Xcode project uses folder-synced groups: new files in
those folders are picked up without editing the project. Deployment target iOS 16; iOS 17 and 18
location sessions are used when present.

Contract changes the tracker needs are in `CONTRACT-REQUESTS.md`.
