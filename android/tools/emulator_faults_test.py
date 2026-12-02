#!/usr/bin/env python3
"""Fault drills on the emulator, after emulator_route_test.py has joined.

Each drill starts tracking inside Test Peak, breaks something the way a real
day can, and checks the tracker either keeps going or tells the rider:

  low battery   -> fewer fixes and low_power, then a stop with a notification
  process death -> START_STICKY brings the service back, still Riding
  location off  -> a notification, cleared when it comes back on
  no network    -> live pings fail quietly, the state event arrives later
  permission    -> revoked mid-day: a notification; opening the app resumes
  reboot        -> the boot receiver resumes the day

Usage: python3 android/tools/emulator_faults_test.py [drill ...]
"""

import sys
import time
import urllib.request

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from emulator_route_test import (  # noqa: E402
    LAT0, LON0, PKG, SERVER_FROM_MAC, adb, app_log, emu, events, find, geo, prepare, step, tap, wait_for,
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
    if "isKeyguardShowing=true" in adb("shell", "dumpsys", "window", check=False) or \
            "mWakefulness=Asleep" in adb("shell", "dumpsys", "power", check=False):
        unlock()
    adb("shell", "am", "start", "-n", f"{PKG}/.ui.MainActivity")
    time.sleep(2)


def start_tracking():
    geo(LAT0, LON0)
    open_app()
    try:
        tap(find(text="START", timeout=10))
    except AssertionError:
        pass  # already running
    wait_for("riding", lambda: events("riding"), 60)
    find(text="Recording", timeout=20)


def stop_tracking():
    for _ in range(4):
        if events("stopped"):
            return
        open_app()
        try:
            nodes = {n.get("text"): n for n in __import__("emulator_route_test").ui_nodes()}
            if "Stop" in nodes:  # the confirm dialog is already up
                tap(nodes["Stop"])
            else:
                tap(find(text="STOP", timeout=5))
                time.sleep(1.5)
                tap(find(text="Stop", timeout=5))
        except AssertionError:
            adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(3)
    wait_for("stopped", lambda: events("stopped"), 20)


def unlock():
    adb("shell", "input", "keyevent", "KEYCODE_WAKEUP")
    time.sleep(1)
    if "isKeyguardShowing=true" not in adb("shell", "dumpsys", "window", check=False):
        return  # just asleep: typing the PIN would land in the app
    adb("shell", "wm", "dismiss-keyguard", check=False)
    time.sleep(1)
    adb("shell", "input", "text", "1234")
    adb("shell", "input", "keyevent", "66")
    time.sleep(2)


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
    assert "battery under" in notification_text(), "no low battery notification"
    step("  stopped under 10% with a notification")
    emu("power", "capacity", "100")
    emu("power", "ac", "on")
    emu("power", "status", "charging")


def drill_process_death():
    step("process death drill")
    reset_server()
    start_tracking()
    old = pid()
    n = log_len()
    adb("shell", "run-as", PKG, "kill", "-9", old, check=False)
    wait_for("process back", lambda: pid() and pid() != old, 90)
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
    step("  notification shown")
    adb("shell", "cmd", "location", "set-location-enabled", "true")
    wait_for("notification cleared", lambda: "Location is off" not in notification_text(), 20)
    step("  cleared when location came back")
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
    find(text="Recording", timeout=20)
    step("  opening the app resumed the day")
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
    geo(LAT0, LON0 + 0.05)  # about 4 km east
    open_app()
    tap(find(text="START", timeout=10))
    find(contains="once you're at Test Peak", timeout=60)
    assert not events(), "nothing may be sent when START is refused"
    step("  START outside refused with a plain reason")
    start_tracking()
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
    assert "Tracking ended for today" in notification_text(), "no day over notification"
    step("  stopped at day over with a notification")


DRILLS = {
    "dayover": drill_dayover,
    "battery": drill_battery,
    "death": drill_process_death,
    "location": drill_location_off,
    "network": drill_no_network,
    "permission": drill_permission,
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
