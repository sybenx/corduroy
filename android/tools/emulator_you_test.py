#!/usr/bin/env python3
"""One pass over the main screen and the You screen on the emulator, with screenshots.

Needs the shared emulator up, the fake server running and the app joined
(run emulator_route_test.py --fresh first, or let this script join).

Checks: the main screen's two big buttons, START/STOP with the live line,
the You screen's name, color, photo visibility and picture (Photo Picker,
then remove), and that a file input in the MAPS web view opens a picker.
Screenshots go to the folder given as the first argument (default: /tmp).
"""

import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from emulator_route_test import (  # noqa: E402
    ADB, LAT0, LON0, PKG, SERIAL, adb, events, find, geo, prepare, server_state, step, tap, type_into, ui_nodes, wait_for,
)

OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp"


def shot(name):
    path = os.path.join(OUT, f"{name}.png")
    with open(path, "wb") as f:
        subprocess.run([ADB, "-s", SERIAL, "exec-out", "screencap", "-p"], stdout=f, check=True)
    step(f"  screenshot {path}")


def rider():
    return server_state()["riders"][0]


def node_by_desc(prefix, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        for n in ui_nodes():
            if (n.get("content-desc") or "").startswith(prefix):
                return n
        time.sleep(1)
    raise AssertionError(f"nothing described as {prefix!r}")


def main():
    prepare(fresh="--fresh" in sys.argv)
    geo(LAT0, LON0)
    step("main screen")
    find(contains="Start recording")
    find(contains="Open the map")
    shot("home-ready")

    step("START: the big button turns into STOP with the live line")
    tap(find(contains="Start recording"))
    wait_for("riding", lambda: events("riding"), 60)
    find(contains="Recording at Test Peak", timeout=20)
    for i in range(5):
        geo(LAT0 + 0.0002 * i, LON0)
        time.sleep(1)
    shot("home-recording")
    tap(find(contains="Stop recording."))
    tap(find(text="Stop", timeout=10))
    wait_for("stopped", lambda: events("stopped"), 30)

    step("You screen")
    me = rider()
    tap(find(text=me["name"]))
    find(text="You", timeout=15)
    shot("you")

    type_into(find(text=me["name"]), "Aaron T")
    tap(find(text="Save name"))
    wait_for("name saved on the server", lambda: rider()["name"] == "Aaron T", 20)
    step("  name saved")

    swatch = node_by_desc("Color #")
    picked = swatch.get("content-desc").split(" ", 1)[1]
    tap(swatch)
    wait_for("color saved on the server", lambda: rider()["color"] == picked, 20)
    step(f"  color {picked} saved")

    switch = next(n for n in ui_nodes() if n.get("checkable") == "true")
    tap(switch)
    wait_for("photo visibility saved", lambda: rider()["media_public"] is True, 20)
    step("  photos shown to people without the code")

    tap(find(text="Add a picture"))
    time.sleep(4)
    shot("photo-picker")
    item = node_by_desc("Photo taken", timeout=20)
    tap(item)
    wait_for("picture uploaded", lambda: rider().get("avatar_url"), 60)
    find(text="Remove picture", timeout=20)
    shot("you-with-picture")
    step("  picture uploaded from the Photo Picker")
    tap(find(text="Remove picture"))
    wait_for("picture removed", lambda: rider().get("avatar_url") is None, 20)
    step("  picture removed")

    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    find(contains="Open the map", timeout=15)

    step("MAPS: a file input opens the phone's picker")
    tap(find(contains="Open the map"))
    time.sleep(5)
    pick = next((n for n in ui_nodes() if re.search(r"choose file|browse", (n.get("text") or "") + (n.get("content-desc") or ""), re.I)), None)
    assert pick is not None, "no file input on the test page"
    tap(pick)
    time.sleep(4)
    focus = adb("shell", "dumpsys", "window", check=False)
    line = next((l for l in focus.splitlines() if "mCurrentFocus" in l), "")
    shot("maps-file-chooser")
    assert PKG not in line or "Chooser" in line, f"no picker opened: {line.strip()}"
    step(f"  picker opened ({line.strip()[:90]})")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    time.sleep(2)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    step("PASS")


if __name__ == "__main__":
    main()
