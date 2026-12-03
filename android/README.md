# Hesh for Android

Hesh Ski Tracker ("Hesh" on the home screen): tap START in the morning and it
records the day on its own, sends live updates to the group map, uploads the
detailed track and the photos and videos taken while tracking, and shows the
map behind MAPS.

The app was called Corduroy until 0.3.7. Only what people see changed: the
package stays `cc.aaro.corduroy` (so installed phones keep updating in
place), as do the code, the signing key and file names below, and the web
map's bridge `window.CorduroyApp`.

## Build

Gradle needs JDK 17 (the Mac's default JDK 25 makes Gradle fail with a bare "25"):

```bash
cd android
export JAVA_HOME=/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home
./gradlew :app:testDebugUnitTest      # tracker rules, jumps, preflight (JVM, fake clock)
./gradlew :app:assembleDebug          # app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:assembleRelease        # app/build/outputs/apk/release/app-release.apk
```

Debug builds default to `http://xumbrel:7490` and may use plain HTTP; release
builds default to `https://ski.aaro.cc` and use HTTPS only. The address can be
changed under "Server" on the join screen.

## Release signing

Release builds are signed with a dedicated key that lives outside the repo:

- `~/.android/corduroy/release.jks` (PKCS12, alias `corduroy`)
- `~/.android/corduroy/signing.properties` (`storeFile`, `storePassword`,
  `keyAlias`, `keyPassword`)

Or set `CORDUROY_KEYSTORE_FILE`, `CORDUROY_KEYSTORE_PASSWORD`,
`CORDUROY_KEY_ALIAS` and `CORDUROY_KEY_PASSWORD`. Without either, the release
build is unsigned and everything else still builds.

The key is permanent: an installed release only accepts updates signed by it.
Back up both files; never commit them. A debug build (signed with the Mac's
debug key) and a release build cannot update each other; switching means
uninstalling first, which deletes anything not yet uploaded.

## Updates

The app updates itself from the server (contract 0.6.2). On launch, after a
join and about every 6 hours (any network) it asks `GET /api/app/android`;
a higher `version_code` is downloaded into app storage, its sha256 and size
are checked, and it goes to the system installer in a PackageInstaller
session. The first time, the rider gets one "An update is ready. Tap to
install." row and notification, which open the "Install unknown apps"
switch and carry on. After that, on Android 12+, updates install silently
(`UPDATE_PACKAGES_WITHOUT_USER_ACTION`, the app updating itself). It never
installs while recording: it waits for the stop (plus two minutes for the
last uploads) or for a charger while paused. The gear screen shows
"Hesh 0.3.7 · Up to date" or "Updating…".

To publish, copy the signed release APK as `corduroy.apk` into the server's
apk folder next to `android.json` (`{"version_code": 5, "version_name":
"0.3.2"}`); see `server/src/android-release.ts`. Only a
release-signed APK can update a release install. For a "newer" test build:
`./gradlew assembleDebug -PcorduroyVersionCode=6 -PcorduroyVersionName=0.3.3`.

## Runs and lifts

A small "Runs and lifts" button under MAPS (shown when a resort has a
`status_url`) opens the resort's own status page in the app: the session
resort while tracking, else the one nearest the last recorded spot, else
the first with a page. The web map opens the same screen with
`window.CorduroyApp.openStatus(resortId)`. After the page has loaded and
shown for a moment, the app reads `FR.TerrainStatusFeed` (Vail Resorts
pages set it twice: numbers, then words) and posts it to
`/api/resorts/{id}/status` once per visit and again on refresh. Only the
status page itself is read; a page without the feed is just a page.

## Chat push (Firebase)

Push is compiled in but only turns on when `app/google-services.json` exists
at build time (git-ignored). Drop the file from the Firebase console there,
rebuild, and the app registers its token with `PUT /api/device/push`. Without
the file the build stays green and the app simply gets no chat alerts.

## How the tracker works

The state machine is pure Kotlin in `app/src/main/java/cc/aaro/corduroy/core`
and follows the rules in the contract's `Tunables` description
(`schema/openapi.yaml`), so Android and iPhone behave the same. Every timing
and threshold comes from `/api/tracker/config`; the few Android-only
constants are in `core/Model.kt` (`Rules`) and listed in `CONTRACT-REQUESTS.md`.

- A foreground service (type location) runs from the START tap through the
  whole day, Paused included.
- While Paused, the significant-motion sensor triggers GPS checks (at most
  `gps_window_s`), spaced from `paused_check_min_s` doubling to
  `paused_check_max_s`.
- A wake-up alarm at the next deadline (never later than `watchdog_s`) plus a
  15-minute WorkManager watchdog restart a killed tracker, or tell the rider
  and the map (`fault`) when Android won't allow it.
- Points wait in Room and go up as gzip NDJSON batches over any network,
  every `batch_max_points` or 5 minutes and at STOP; a batch is deleted only
  after a 200.
- Photos and videos taken while tracking: previews on any network, full-size
  originals on wifi (or cell with "Upload photos and videos over cell"), in
  resumable chunks.

## Testing on the emulator

Use the shared `keykintest` AVD only, headless, and close it when done:

```bash
/opt/homebrew/share/android-commandlinetools/emulator/emulator -avd keykintest -no-window -port 5582 -no-audio &
python3 android/tools/fake_server.py                          # fake API on :7490
python3 android/tools/emulator_route_test.py --fresh          # join, ride, pause, leave, stop
python3 android/tools/emulator_faults_test.py                 # battery, kill, location, network, permission, reboot
python3 android/tools/emulator_update_test.py NEWER.apk       # the first self-update, from the fake server
python3 android/tools/emulator_status_test.py                 # Runs and lifts: home button, refresh, map bridge
adb -s emulator-5582 emu kill
```

`tools/make_dayover_config.py` writes a fake-server config whose day ends in a
few minutes, for the `dayover` drill. The rolling debug log the app shares
("Share log") is the first thing to look at after a ski day.
