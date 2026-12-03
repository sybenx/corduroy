#!/usr/bin/env python3
"""The app's bridge and its one native screen (Setup) on the emulator, against the fake server.

Usage: emulator_bridge_test.py [screenshot-dir]

Needs the shared emulator up and the fake server running. Uses the server's
"/" test page, which calls window.CorduroyApp the way the web map does.

Checks:
  - a fresh install joins on the page; Setup shows "You're in, <name>" with
    only the photos row left, and Open the map closes it
  - deviceName() and appInfo() reach the page; the server got the same name
  - Photos over cell: setCellUpload with a JS boolean flips cell_upload
  - Start skiing without location access opens Setup; allowing location
    starts recording right away, before the "all the time" question
  - Finish setting up (openSetup) and the photos row
  - Share the mountain opens the share sheet
  - Sign out while recording asks first, stops, forgets the group, and the
    next join makes a new rider (a new device id)
"""

import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from emulator_route_test import (  # noqa: E402
    ADB, LAT0, LON0, PKG, SERIAL, adb, button, center, close_setup, events, find, geo, join_if_needed, on_screen,
    open_map, page_line, prepare, server_state, step, tap, ui_nodes, wait_for, wait_tracker,
)

OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp"


def shot(name):
    path = os.path.join(OUT, f"{name}.png")
    with open(path, "wb") as f:
        subprocess.run([ADB, "-s", SERIAL, "exec-out", "screencap", "-p"], stdout=f, check=True)
    step(f"  screenshot {path}")


def texts():
    return [(n.get("text") or n.get("content-desc") or "") for n in ui_nodes()]


def allowed_rows():
    return sum(1 for n in ui_nodes() if n.get("content-desc") == "Allowed")


def allow_row(title):
    """Tap the Allow button on Setup's row [title]."""
    nodes = ui_nodes()
    row = next(n for n in nodes if n.get("text") == title)
    y = center(row)[1]
    allows = [n for n in nodes if n.get("text") == "Allow"]
    assert allows, f"no Allow buttons on Setup ({title})"
    # The row's title sits a little above the middle of its Allow button.
    tap(min(allows, key=lambda n: abs(center(n)[1] - y)))


def tap_system(*labels, timeout=15):
    """Tap the first of [labels] that shows on a system screen; False when none came."""
    end = time.time() + timeout
    while time.time() < end:
        for n in ui_nodes():
            t = (n.get("text") or "").strip()
            if any(t.lower() == l.lower() for l in labels) and PKG not in (n.get("package") or ""):
                tap(n)
                return True
        time.sleep(1)
    return False


def focus():
    out = adb("shell", "dumpsys", "window", check=False)
    return next((l.strip() for l in out.splitlines() if "mCurrentFocus" in l), "")


def rider_names():
    return sorted(r["name"] for r in server_state()["riders"])


def main():
    seen = {}

    def look_at_setup():
        t = texts()
        seen["title"] = next((x for x in t if x.startswith("You're in")), "")
        seen["allowed"] = allowed_rows()
        seen["footnote"] = "You can do this later from You." in t
        seen["lead"] = next((x for x in t if x.startswith("Hesh runs all day") or " now, and hesh" in x.lower()), "")
        shot("setup-after-join")

    prepare(fresh=True, on_setup=look_at_setup)
    assert seen, "Setup did not show after a fresh join (photos are not allowed yet)"
    assert re.fullmatch(r"You're in, Tester\d+", seen["title"]), seen
    assert seen["allowed"] == 3 and seen["footnote"], seen
    assert seen["lead"].startswith("Hesh runs all day"), f"nothing required is missing: {seen}"
    step(f"  {seen['title']}: three rows allowed, photos left, footnote shown")

    step("the page reads the app")
    bridge = page_line("App bridge: ")
    name = bridge.split(" on ", 1)[1] if " on " in bridge else ""
    me = seen["title"].split(", ", 1)[1]
    devices = [d for r in server_state()["riders"] if r["name"] == me for d in r["devices"]]
    assert name and len(devices) == 1 and devices[0]["device_name"] == name, f"{bridge} vs {devices}"
    info = page_line("App: ")
    assert re.match(r"App: \d+\.\d+\.\d+ \(\d+\)", info) and "photos not allowed" in info, info
    step(f"  deviceName {name!r} is what the join sent; {info[:40]}")

    step("Photos over cell flips cell_upload")
    was_on = "cell on" in info
    button("Photos over cell")
    wait_for("cell_upload flipped", lambda: ("cell on" in page_line("App: ")) != was_on, 10)
    button("Photos over cell")
    wait_for("cell_upload back", lambda: ("cell on" in page_line("App: ")) == was_on, 10)

    step("Start skiing without location access opens Setup")
    for perm in ("ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION", "ACCESS_BACKGROUND_LOCATION"):
        adb("shell", "pm", "revoke", PKG, f"android.permission.{perm}", check=False)  # Android ends the app
    geo(LAT0, LON0)
    open_map()
    wait_for("setup_needed on the page", lambda: "Setup needed yes" in page_line("Setup needed"), 20)
    button("Start skiing")
    find(text="Open the map", timeout=15)  # Setup ("Finish setting up" is also a button on the page)
    assert allowed_rows() == 2, f"location and photos left: {allowed_rows()} allowed"
    assert on_screen("One tap now, and Hesh runs all day on its own. At the mountain you just tap Start."), texts()
    shot("setup-from-start")
    allow_row("Location, all the time")
    if tap_system("While using the app", "Allow only while using the app"):
        step("  allowed while using the app")
    else:
        step("  no system question found; granting with pm")
        adb("shell", "pm", "grant", PKG, "android.permission.ACCESS_FINE_LOCATION")
        adb("shell", "pm", "grant", PKG, "android.permission.ACCESS_COARSE_LOCATION")
    wait_for("recording started as soon as location was allowed", lambda: events("riding"), 60)
    step("  recording began before the all-the-time question")
    # Android 11+: the all-the-time question is the app's location page.
    if tap_system("Allow all the time", timeout=15):
        time.sleep(1)
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        step("  allowed all the time on the app's location page")
    else:
        adb("shell", "pm", "grant", PKG, "android.permission.ACCESS_BACKGROUND_LOCATION", check=False)
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        step("  no location page found; granted all the time with pm")
    wait_for("location row allowed", lambda: allowed_rows() == 3, 20)
    close_setup()
    wait_tracker("recording", 20)

    step("Finish setting up: the photos row")
    button("Finish setting up")
    find(text="Open the map", timeout=15)
    allow_row("Photos you take while skiing")
    if tap_system("Allow all", "Allow", timeout=15):
        step("  photos allowed")
    else:
        step("  no system question found; granting with pm")
        for perm in ("READ_MEDIA_IMAGES", "READ_MEDIA_VIDEO"):
            adb("shell", "pm", "grant", PKG, f"android.permission.{perm}", check=False)
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
    wait_for("every row allowed", lambda: allowed_rows() == 4, 20)
    assert not on_screen("You can do this later from You."), "no footnote once everything is allowed"
    shot("setup-all-allowed")
    close_setup()
    wait_for("photos allowed in appInfo", lambda: "photos allowed" in page_line("App: "), 15)

    step("Share the mountain opens the share sheet")
    button("Share the mountain")
    wait_for("share sheet", lambda: "hooser" in focus() or "intentresolver" in focus(), 15)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    find(text="Hesh test map", timeout=15)

    step("Sign out while recording asks first")
    first = rider_names()
    button("Sign out")
    find(text="Stop recording?", timeout=15)
    shot("sign-out-question")
    button("Keep recording")
    time.sleep(2)
    assert page_line("Token: ") == "Token: present", page_line("Token: ")
    assert page_line("Tracker: ").startswith(("Tracker: recording", "Tracker: paused")), page_line("Tracker: ")
    button("Sign out")
    button("Stop and go on", timeout=15)
    wait_for("token cleared", lambda: page_line("Token: ") == "Token: none", 30)
    wait_tracker("idle", 20)
    assert not on_screen("Stop recording?")
    step("  stopped and signed out; the page has no token")

    step("joining again makes a new rider on a new device id")
    join_if_needed()
    wait_for("a second rider", lambda: len(rider_names()) == len(first) + 1, 20)
    ids = [d["device_id"] for r in server_state()["riders"] for d in r["devices"]]
    assert len(set(ids)) == len(ids) == len(first) + 1, ids
    step(f"  riders now {rider_names()}")
    step("PASS")


if __name__ == "__main__":
    main()
