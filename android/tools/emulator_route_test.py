#!/usr/bin/env python3
"""Drive the debug app on an emulator along a made-up route and check every step.

Before running:
  1. The shared emulator is up (adb serial below) and nothing else is using it.
  2. The fake server runs on this Mac:  python3 android/tools/fake_server.py
     (its fake-config.json sets short tunables: pause after 20 s, stop after 30 s outside).
  3. The debug APK is built: (cd android && ./gradlew :app:assembleDebug)

Route (Test Peak, a 2 km square in a wilderness, buffer 200 m):
  start in the middle -> ride north -> stand still (Paused) -> shake the phone
  (Riding again) -> ride east out past the buffer -> stay outside until the
  tracker stops with a notification.

This script starts nothing that outlives it: it only talks to adb and the server.
"""

import json
import re
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET

ADB = "/opt/homebrew/bin/adb"
SERIAL = "emulator-5582"
PKG = "cc.aaro.corduroy"
SERVER_FROM_MAC = "http://127.0.0.1:7490"
SERVER_FROM_EMU = "http://10.0.2.2:7490"
APK = "android/app/build/outputs/apk/debug/app-debug.apk"

LAT0, LON0 = 45.1000, -115.2000


def adb(*args, check=True):
    r = subprocess.run([ADB, "-s", SERIAL, *args], capture_output=True, text=True, timeout=120)
    if check and r.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)}: {r.stderr.strip()}")
    return r.stdout


def emu(*args):
    return adb("emu", *args)


def geo(lat, lon, alt=2500, knots=None):
    args = ["geo", "fix", f"{lon:.6f}", f"{lat:.6f}", str(alt), "12"]
    if knots is not None:
        args.append(str(knots))
    emu(*args)


def server_state():
    with urllib.request.urlopen(SERVER_FROM_MAC + "/debug/state", timeout=5) as r:
        return json.loads(r.read())


def app_log():
    return adb("shell", "run-as", PKG, "cat", "files/debug.log", check=False)


def ui_nodes():
    adb("shell", "uiautomator", "dump", "/sdcard/ui.xml", check=False)
    xml = adb("shell", "cat", "/sdcard/ui.xml", check=False)
    try:
        root = ET.fromstring(xml[xml.index("<?xml"):] if "<?xml" in xml else xml)
    except Exception:
        return []
    return list(root.iter("node"))


def center(node):
    x1, y1, x2, y2 = map(int, re.findall(r"\d+", node.get("bounds")))
    return (x1 + x2) // 2, (y1 + y2) // 2


def find(text=None, contains=None, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        for n in ui_nodes():
            # Compose may put a button's words in its text or in its description.
            for t in (n.get("text") or "", n.get("content-desc") or ""):
                if (text is not None and t == text) or (contains is not None and contains.lower() in t.lower()):
                    return n
        time.sleep(1)
    raise AssertionError(f"no element with text {text or contains!r} on screen")


def tap(node):
    x, y = center(node)
    adb("shell", "input", "tap", str(x), str(y))


def type_into(node, value):
    tap(node)
    time.sleep(0.5)
    adb("shell", "input", "keyevent", "KEYCODE_MOVE_END")
    for _ in range(60):
        adb("shell", "input", "keyevent", "KEYCODE_DEL")
    adb("shell", "input", "text", value.replace(" ", "%s"))
    adb("shell", "input", "keyevent", "KEYCODE_ESCAPE")


def wait_for(desc, pred, timeout):
    end = time.time() + timeout
    while time.time() < end:
        try:
            v = pred()
            if v:
                return v
        except Exception:
            pass
        time.sleep(1)
    raise AssertionError(f"timed out waiting for: {desc}")


def events(kind=None):
    ev = server_state().get("events", [])
    return [e for e in ev if kind is None or e.get("state") == kind]


def step(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def ride(points, dt=1.0):
    for lat, lon in points:
        geo(lat, lon)
        time.sleep(dt)


def prepare(fresh=False):
    """Install, grant, and join through the real join screen. [fresh] clears the app first."""
    step("install and grant")
    adb("install", "-r", "-g", APK)
    if fresh:
        adb("shell", "pm", "clear", PKG)
    for perm in ("ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION", "ACCESS_BACKGROUND_LOCATION", "POST_NOTIFICATIONS"):
        adb("shell", "pm", "grant", PKG, f"android.permission.{perm}", check=False)
    adb("shell", "dumpsys", "deviceidle", "whitelist", f"+{PKG}", check=False)
    adb("shell", "cmd", "location", "set-location-enabled", "true", check=False)
    wait_for("server", lambda: urllib.request.urlopen(SERVER_FROM_MAC + "/api/health", timeout=3), 30)
    urllib.request.urlopen(urllib.request.Request(SERVER_FROM_MAC + "/debug/reset", method="POST"), timeout=5)
    geo(LAT0, LON0)

    step("open the app and join")
    adb("shell", "input", "keyevent", "KEYCODE_WAKEUP")
    time.sleep(1.5)
    if "isKeyguardShowing=true" in adb("shell", "dumpsys", "window", check=False):
        adb("shell", "wm", "dismiss-keyguard", check=False)
        time.sleep(1)
        adb("shell", "input", "text", "1234")  # the shared AVD's PIN
        adb("shell", "input", "keyevent", "66")
        time.sleep(2)
    adb("shell", "am", "start", "-n", f"{PKG}/.ui.MainActivity")
    time.sleep(3)
    nodes = ui_nodes()
    if any((n.get("text") or "") == "Group code" for n in nodes):
        tap(find(text="Server"))
        type_into(find(text="Server address"), SERVER_FROM_EMU)
        type_into(find(text="Group code"), "test")
        tap(find(text="Continue"))
        name_field = find(text="Your name")
        type_into(name_field, f"Tester{int(time.time()) % 1000}")
        palette = [n for n in ui_nodes() if (n.get("content-desc") or "").startswith("Color #")]
        assert palette, "no free color to pick"
        tap(palette[0])
        tap(find(text="Join"))
    find(contains="Start recording", timeout=30)
    step("joined; main screen shows START")


def main():
    cell = "--cell" in sys.argv
    prepare(fresh="--fresh" in sys.argv)
    if cell:
        adb("shell", "svc", "wifi", "disable")
        time.sleep(3)
        step("wifi off: the phone is on cell only")

    step("START inside the area")
    geo(LAT0, LON0)
    tap(find(contains="Start recording"))
    wait_for("riding event on the server", lambda: events("riding"), 60)
    find(text="Recording", timeout=20)
    find(contains="at Test Peak", timeout=10)
    step("Recording at Test Peak (picked from the server's resort maps, no trip needed)")
    step("riding north for 15 s")
    ride([(LAT0 + 0.0001 * i, LON0) for i in range(1, 16)])
    step(f"server has {len(events())} events so far")

    if cell:
        # batch_max_points is 30 in fake-config.json: a batch must arrive while still recording.
        wait_for("a track batch over cell while recording", lambda: server_state()["counts"]["batches"] >= 1, 60)
        step("track batch arrived over cell while recording")
    step("standing still (pause after 20 s)")
    still = (LAT0 + 0.0015, LON0)
    end = time.time() + 45
    while time.time() < end and not events("paused"):
        geo(*still)
        time.sleep(1)
    assert events("paused"), "expected a paused event"
    find(text="Paused", timeout=10)
    step("Paused on the server and on screen")

    step("walking off (a motion signal starts a GPS check, the check sees the move)")
    moved = (LAT0 + 0.0025, LON0)  # about 110 m from the pause spot

    def shaken():
        geo(*moved)
        for i in range(12):
            emu("sensor", "set", "acceleration", "3.5:12.5:1.5" if i % 2 else "-2.0:6.5:-1.0")
            time.sleep(0.35)
        geo(*moved)
        return len(events("riding")) >= 2
    if not wait_for("riding again after motion", shaken, 90):
        raise AssertionError("motion did not wake the tracker")
    emu("sensor", "set", "acceleration", "0:9.81:0")
    find(text="Recording", timeout=20)
    log = app_log()
    assert "Motion signal while paused" in log and "Paused check" in log, "expected a motion-triggered check"
    step("Riding again")

    step("riding east out of the area")
    lat = LAT0 + 0.0025
    ride([(lat, LON0 + 0.0005 * i) for i in range(1, 45)])  # to -115.178, about 550 m past the edge
    outside = (lat, LON0 + 0.022)
    step("staying outside (stop after 30 s)")
    end = time.time() + 90
    while time.time() < end and not events("stopped"):
        geo(*outside)
        time.sleep(1)
    stopped = events("stopped")
    assert stopped and stopped[-1].get("reason") == "boundary", f"expected a boundary stop, got {stopped}"
    find(text="Stopped", timeout=15)
    notes = adb("shell", "dumpsys", "notification", "--noredact")
    assert "Tracking ended" in notes, "no tracking-ended notification"
    step("Stopped for boundary, notification shown")

    st = server_state()
    pings = st.get("last_live_pings") or []
    resort_ids = {p.get("resort_id") for p in pings} | {e.get("resort_id") for e in st.get("events", [])}
    assert len(resort_ids) == 1 and None not in resort_ids, f"every ping and event names the session resort: {resort_ids}"
    step(f"every live ping and state event carried resort_id {next(iter(resort_ids))[:8]}")
    outside_fixes = [p for p in pings if p.get("fix") and p["fix"]["lon"] > -115.185 + 0.0026]
    assert not outside_fixes, f"a live ping carried a fix from outside: {outside_fixes[:1]}"
    print(json.dumps({k: v for k, v in st.items() if k in ("counts",)}, indent=1))
    step("states on the server: " + ", ".join(f"{e['state']}{'(' + e['reason'] + ')' if e.get('reason') else ''}" for e in events()))
    step("PASS")


if __name__ == "__main__":
    try:
        main()
    finally:
        try:
            adb("shell", "svc", "wifi", "enable")
        except Exception:
            pass
        try:
            emu("sensor", "set", "acceleration", "0:9.81:0")
        except Exception:
            pass
        log = app_log()
        if log:
            print("---- app log (last 60 lines) ----")
            print("\n".join(log.splitlines()[-60:]))
