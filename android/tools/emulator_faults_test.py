#!/usr/bin/env python3
"""Fault drills on the emulator, after emulator_route_test.py has joined.

Each drill starts tracking inside Test Peak, breaks something the way a real
day can, and checks the tracker either keeps going or tells the rider:

  low battery   -> fewer fixes and low_power, then a stop with a notification
  process death -> START_STICKY brings the service back, still Riding
  location off  -> a notification and "stopped (location_off)" on the map,
                   both cleared when it comes back on
  no network    -> live pings fail quietly, the state event arrives later
  permission    -> revoked mid-day: a notification; opening the app resumes
  stopblocked   -> precise location taken away: the map's Stop still ends the day
  lookatonce    -> START that finds no position looks again at once
  reboot        -> the boot receiver resumes the day

Usage: python3 android/tools/emulator_faults_test.py [drill ...]

The app shows the fake server's test page; "Start skiing" and "Stop" there
call the app's bridge the way the web map does, and "Tracker: <state>" is
what the app pushed back.
"""

import sys
import time
import urllib.request

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from emulator_route_test import (  # noqa: E402
    FAR, LAT0, LON0, PKG, SERVER_FROM_MAC, adb, app_log, button, emu, events, find, geo, locked, open_map,
    page_line, pings, prepare, server_state, step, tap, ui_nodes, unlock, wait_for, wait_tracker,
)


def reset_server():
    urllib.request.urlopen(urllib.request.Request(SERVER_FROM_MAC + "/debug/reset", method="POST"), timeout=5)


def log_has(text, since_lines):
    return text in "\n".join(app_log().splitlines()[since_lines:])


def log_len():
    return len(app_log().splitlines())


def pid():
    return adb("shell", "pidof", PKG, check=False).strip()


def notification_text():
    return adb("shell", "dumpsys", "notification", "--noredact", check=False)


def open_app():
    for _ in range(3):
        if locked() or "mWakefulness=Asleep" in adb("shell", "dumpsys", "power", check=False):
            unlock()
        try:
            open_map()
            return
        except AssertionError:
            adb("shell", "input", "keyevent", "KEYCODE_BACK")  # a system screen or Setup on top


def start_tracking():
    geo(LAT0, LON0)
    open_app()
    if not page_line("Tracker: ").startswith(("Tracker: recording", "Tracker: paused")):
        button("Start skiing", timeout=10)
    wait_for("riding", lambda: events("riding"), 60)
    wait_tracker("recording", 20)


def stop_tracking():
    for _ in range(4):
        if events("stopped"):
            return
        open_app()
        try:
            button("Stop", timeout=5)  # the web asks first; the bridge's stop() stops
        except AssertionError:
            adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(3)
    wait_for("stopped", lambda: events("stopped"), 20)


def keep_moving(seconds):
    for i in range(seconds):
        geo(LAT0 + 0.0002 * (i % 20), LON0)
        time.sleep(1)


def drill_battery():
    step("battery drill")
    reset_server()
    start_tracking()
    n = log_len()
    emu("power", "ac", "off")
    emu("power", "status", "discharging")
    emu("power", "capacity", "15")
    wait_for("low power mode", lambda: log_has("saving power", n), 30)
    wait_for("30 s fixes", lambda: log_has("one fix every 30.0 s", n), 10)
    wait_for("low_power on the server", lambda: any(e.get("low_power") for e in events("riding")), 30)
    step("  low power: fixes every 30 s, flagged on the server")
    emu("power", "capacity", "8")
    wait_for("low battery stop", lambda: any(e.get("reason") == "low_battery" for e in events("stopped")), 30)
    assert "Recording stopped at" in notification_text(), "no low battery notification"
    open_app()
    wait_tracker("stopped (low_battery)", 20)
    step("  stopped under 10% with a notification; the map shows why")
    emu("power", "capacity", "100")
    emu("power", "ac", "on")
    emu("power", "status", "charging")
    adb("shell", "svc", "power", "stayon", "true", check=False)
    unlock()


def drill_process_death():
    step("process death drill")
    reset_server()
    start_tracking()
    old = pid()
    n = log_len()
    adb("shell", "run-as", PKG, "kill", "-9", old, check=False)
    wait_for("process back", lambda: pid() and pid() != old, 120)
    wait_for("tracker picked up", lambda: log_has("Picked up riding after a restart", n), 60)
    keep_moving(5)
    assert "GPS on" in "\n".join(app_log().splitlines()[n:]), "GPS not back on"
    step(f"  killed pid {old}; Android restarted it as {pid()} and it kept recording")
    stop_tracking()


def drill_location_off():
    step("location off drill")
    reset_server()
    start_tracking()
    adb("shell", "cmd", "location", "set-location-enabled", "false")
    wait_for("location off notification", lambda: "Location is off" in notification_text(), 20)
    wait_tracker("stopped (location_off)", 20)
    step("  notification shown; the map says location is off")
    adb("shell", "cmd", "location", "set-location-enabled", "true")
    wait_for("notification cleared", lambda: "Location is off" not in notification_text(), 20)
    wait_tracker("recording", 20)
    step("  both cleared when location came back")
    stop_tracking()


def drill_no_network():
    step("no network drill")
    reset_server()
    start_tracking()
    n = log_len()
    adb("shell", "cmd", "connectivity", "airplane-mode", "enable")
    time.sleep(3)
    still = (LAT0 + 0.0001, LON0)
    wait_for("paused while offline", lambda: (geo(*still), log_has("Paused:", n))[1], 60)
    assert not events("paused"), "server should not have the paused event yet"
    step("  paused while offline; event waits on the phone")
    adb("shell", "cmd", "connectivity", "airplane-mode", "disable")
    wait_for("paused event delivered", lambda: events("paused"), 120)
    step("  delivered after the network came back")
    stop_tracking()


def drill_permission():
    step("permission revoked drill")
    reset_server()
    start_tracking()
    n = log_len()
    adb("shell", "pm", "revoke", PKG, "android.permission.ACCESS_FINE_LOCATION")
    adb("shell", "pm", "revoke", PKG, "android.permission.ACCESS_COARSE_LOCATION", check=False)
    wait_for("permission notification", lambda: "can't see your location" in notification_text(), 90)
    step("  notification shown after Android restarted the app without location")
    adb("shell", "pm", "grant", PKG, "android.permission.ACCESS_FINE_LOCATION")
    adb("shell", "pm", "grant", PKG, "android.permission.ACCESS_COARSE_LOCATION", check=False)
    open_app()
    wait_for("resumed on open", lambda: log_has("resuming", n) or log_has("Picked up", n), 30)
    wait_tracker("recording", 20)
    step("  opening the app resumed the day")
    stop_tracking()


def drill_stop_without_precise():
    """Precise location taken away mid-day (Approximate): the map shows the day stopped with location
    off, and its Stop still ends the day although the tracker itself can't run."""
    step("stop without precise location drill")
    reset_server()
    start_tracking()
    n = log_len()
    adb("shell", "pm", "revoke", PKG, "android.permission.ACCESS_FINE_LOCATION")  # Approximate stays
    open_app()
    wait_tracker("stopped (location_off)", 30)
    step("  the map shows the day stopped with location off")
    before = pid()
    button("Stop", timeout=10)
    wait_for("a stopped event (user)", lambda: any(e.get("reason") == "user" for e in events("stopped")), 30)
    wait_tracker("stopped (user)", 20)
    assert log_has("Stop while the tracker can't run", n), "the stop did not take the can't-run path"
    wait_for("the tracker service gone",
             lambda: "TrackerService" not in adb("shell", "dumpsys", "activity", "services", PKG, check=False), 20)
    assert pid() == before, "the app restarted while stopping"
    last = (pings() or [{}])[-1]
    assert last.get("state") == "stopped", f"the last live ping should say stopped: {last}"
    assert "precise location" not in notification_text(), "the precise location notice is still up"
    step("  Stop ended the day: stopped event and ping on the server, service gone, notice cleared")
    adb("shell", "pm", "grant", PKG, "android.permission.ACCESS_FINE_LOCATION")


def drill_look_at_once():
    """START that finds no position (here location is off) waits and looks again at once, not
    waiting_check_s later; once location is back it records."""
    step("START without a position drill")
    reset_server()
    geo(LAT0, LON0)
    adb("shell", "cmd", "location", "set-location-enabled", "false")
    open_app()
    n = log_len()
    button("Start skiing", timeout=10)
    wait_for("waiting", lambda: log_has("Waiting (Couldn't find your location yet)", n), 30)
    wait_for("a check at once", lambda: log_has("Waiting check: GPS on", n), 10)
    step("  waiting, and the first check ran at once")
    adb("shell", "cmd", "location", "set-location-enabled", "true")
    wait_for("riding once location is back", lambda: (geo(LAT0, LON0), events("riding"))[1], 90)
    wait_tracker("recording", 20)
    step("  recording as soon as location came back")
    stop_tracking()


def drill_reboot():
    step("reboot drill")
    reset_server()
    start_tracking()
    adb("reboot")
    time.sleep(10)
    adb("wait-for-device")
    wait_for("boot", lambda: adb("shell", "getprop", "sys.boot_completed", check=False).strip() == "1", 240)
    time.sleep(5)
    unlock()
    wait_for("resumed after boot", lambda: "BOOT_COMPLETED; tracker was RIDING" in app_log(), 120)
    wait_for("service back", lambda: "Picked up riding after a restart" in app_log().split("BOOT_COMPLETED")[-1], 60)
    step("  boot receiver resumed tracking")
    adb("shell", "svc", "power", "stayon", "true", check=False)
    stop_tracking()


def drill_dayover():
    """Needs a fresh server started with the config from make_dayover_config.py
    (day over about 6 minutes out, paused checks every 30 s). Joins again first."""
    step("start outside, Doze while paused, day over drill")
    prepare(fresh=True)
    geo(*FAR)  # about 4 km east
    open_app()
    button("Start skiing", timeout=10)
    wait_tracker("waiting", 60)
    assert not events(), "waiting sends no state event"
    step("  Start outside waits for the mountain")
    start_tracking()  # drives in: recording begins at the next waiting check
    n = log_len()
    end = time.time() + 40
    while time.time() < end and not log_has("Paused:", n):
        geo(LAT0, LON0)
        time.sleep(1)
    assert log_has("Paused:", n), "did not pause"
    adb("shell", "dumpsys", "battery", "unplug")
    adb("shell", "dumpsys", "deviceidle", "force-idle")
    step("  paused, phone forced into Doze")
    geo(LAT0 + 0.004, LON0)  # 450 m away: the motion sensor 'missed' it
    wait_for("paused check in Doze", lambda: log_has("Paused check: GPS on", n), 120)
    wait_for("riding after the check", lambda: log_has("Riding: Moving again", n), 60)
    step("  the paused GPS check fired in Doze and found the rider moving")
    adb("shell", "dumpsys", "deviceidle", "unforce")
    adb("shell", "dumpsys", "battery", "reset")
    wait_for("day over", lambda: any(e.get("reason") == "day_over" for e in events("stopped")), 360)
    assert "Recording stopped for today" in notification_text(), "no day over notification"
    open_app()
    wait_tracker("stopped (day_over)", 20)
    step("  stopped at day over with a notification; the map shows why")


def drill_photo():
    """Contract 0.3.4: a photo from this phone's camera goes up (preview, then original on wifi);
    a picture another app saved (here: pushed by adb, owned by the shell) is skipped."""
    step("photo drill")
    reset_server()
    for perm in ("READ_MEDIA_IMAGES", "READ_MEDIA_VIDEO", "ACCESS_MEDIA_LOCATION"):
        adb("shell", "pm", "grant", PKG, f"android.permission.{perm}", check=False)
    start_tracking()
    n = log_len()
    # Saved by another app: must be skipped.
    src = sys.argv[0].rsplit("/", 1)[0] + "/test-photo.jpg"
    name = f"IMG_{int(time.time())}.jpg"
    adb("push", src, f"/sdcard/DCIM/Camera/{name}")
    adb("shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
        "-d", f"file:///sdcard/DCIM/Camera/{name}", check=False)
    wait_for("the pushed picture is skipped", lambda: log_has("not taken with this phone's camera", n), 60)
    step("  a picture saved by another app is skipped")
    # Taken with the phone's own camera app (the emulator's camera saves it as its owner).
    # Its own permissions are granted for the shot and taken back afterwards.
    for perm in ("CAMERA", "RECORD_AUDIO"):
        adb("shell", "pm", "grant", "com.android.camera2", f"android.permission.{perm}", check=False)
    adb("shell", "am", "start", "-a", "android.media.action.STILL_IMAGE_CAMERA")
    time.sleep(5)
    shot = False
    for _ in range(12):
        nodes = ui_nodes()
        by_text = {n.get("text"): n for n in nodes if n.get("text")}
        shutter = next((n for n in nodes if n.get("content-desc") == "Shutter"), None)
        if "NEXT" in by_text:  # the camera's first-run screen
            tap(by_text["NEXT"])
        elif "Only this time" in by_text:  # its own location prompt
            tap(by_text["Only this time"])
        elif shutter is not None:
            tap(shutter)
            shot = True
            break
        time.sleep(2)
    time.sleep(4)
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    for perm in ("CAMERA", "RECORD_AUDIO"):
        adb("shell", "pm", "revoke", "com.android.camera2", f"android.permission.{perm}", check=False)
    assert shot, "could not find the camera's shutter"

    def media():
        m = server_state().get("media", [])
        return m and m[-1]["preview"]["complete"] and m[-1].get("original", {}).get("complete")
    wait_for("camera photo preview and original on the server", media, 180)
    assert len(server_state().get("media", [])) == 1, "only the camera photo should be on the server"
    step("  the camera photo uploaded: preview, then original")
    stop_tracking()


def drill_jump():
    """Free fall then a landing while moving shows up as a jump event."""
    step("jump drill")
    reset_server()
    start_tracking()
    for i in range(6):
        geo(LAT0 + 0.0003 * i, LON0, knots=12)  # about 6 m/s
        time.sleep(1)
    emu("sensor", "set", "acceleration", "0:0.3:0")
    time.sleep(0.9)
    emu("sensor", "set", "acceleration", "0:30:0")
    time.sleep(0.15)
    emu("sensor", "set", "acceleration", "0:9.81:0")
    for i in range(6, 10):
        geo(LAT0 + 0.0003 * i, LON0, knots=12)
        time.sleep(1)
    def jump():
        return [e for e in server_state().get("events", []) if e.get("type") == "jump"]
    j = wait_for("jump event", jump, 60)
    step(f"  jump with {j[-1].get('airtime_ms')} ms of airtime")
    stop_tracking()


def drill_setaside():
    """A batch the server refuses for good is kept, counted in appInfo() for the map, and doesn't block the next."""
    step("set-aside batch drill")
    reset_server()
    start_tracking()
    for i in range(12):
        geo(LAT0 + 0.0002 * i, LON0)
        time.sleep(1)
    urllib.request.urlopen(urllib.request.Request(
        SERVER_FROM_MAC + "/debug/fail?path=/api/points/batch&count=1&status=422", method="POST"), timeout=5)
    stop_tracking()
    open_app()

    def set_aside():
        m = __import__("re").search(r"set aside (\d+)", page_line("App: "))
        return m and int(m.group(1)) > 0
    wait_for("set-aside points in appInfo", set_aside, 60)
    step("  refused batch kept and counted: " + page_line("App: ")[-30:])
    reset_server()  # stop_tracking waits for a fresh stopped event
    start_tracking()
    for i in range(8):
        geo(LAT0 + 0.0002 * i, LON0 + 0.001)
        time.sleep(1)
    stop_tracking()
    wait_for("the next batch still uploads", lambda: server_state()["counts"]["batches"] >= 1, 90)
    step("  later batches still upload")


DRILLS = {
    "setaside": drill_setaside,
    "photo": drill_photo,
    "jump": drill_jump,
    "dayover": drill_dayover,
    "battery": drill_battery,
    "death": drill_process_death,
    "location": drill_location_off,
    "network": drill_no_network,
    "permission": drill_permission,
    "stopblocked": drill_stop_without_precise,
    "lookatonce": drill_look_at_once,
    "reboot": drill_reboot,
}

if __name__ == "__main__":
    names = sys.argv[1:] or list(DRILLS)
    failed = []
    for name in names:
        try:
            DRILLS[name]()
        except Exception as e:  # keep going, report at the end
            failed.append(name)
            step(f"  FAILED {name}: {e}")
            try:
                adb("shell", "cmd", "connectivity", "airplane-mode", "disable", check=False)
                adb("shell", "cmd", "location", "set-location-enabled", "true", check=False)
                emu("power", "capacity", "100")
                emu("power", "ac", "on")
                adb("shell", "pm", "grant", PKG, "android.permission.ACCESS_FINE_LOCATION", check=False)
                stop_tracking()
            except Exception:
                pass
    print("---- app log (last 40 lines) ----")
    print("\n".join(app_log().splitlines()[-40:]))
    step("FAILED: " + ", ".join(failed) if failed else "ALL DRILLS PASSED")
    sys.exit(1 if failed else 0)
