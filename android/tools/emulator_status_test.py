#!/usr/bin/env python3
"""Runs and lifts on the emulator, against the fake server.

Usage: emulator_status_test.py [screenshot-dir] [--fresh]

The fake server gives its first resort a status page (/status-page) that
carries FR.TerrainStatusFeed like the real ones. Checks: the map page's
window.CorduroyApp.openStatus opens it over the map, the lists are shared
once per visit, Refresh shares again, and Back returns to the map.
"""

import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from emulator_route_test import (  # noqa: E402
    ADB, SERIAL, adb, button, find, on_screen, prepare, server_state, step, tap, wait_for,
)

OUT = next((a for a in sys.argv[1:] if not a.startswith("--")), "/tmp")


def shot(name):
    path = os.path.join(OUT, f"{name}.png")
    with open(path, "wb") as f:
        subprocess.run([ADB, "-s", SERIAL, "exec-out", "screencap", "-p"], stdout=f, check=True)
    step(f"  screenshot {path}")


def shares():
    return server_state().get("resort_status", [])


def main():
    prepare(fresh="--fresh" in sys.argv)
    before = len(shares())

    step("the map's Lift status opens the resort's page over the map and shares its lists once")
    button("Lift status", timeout=30)
    wait_for("lists shared", lambda: len(shares()) == before + 1, 30)
    s = shares()[-1]
    assert (s["lifts"], s["runs"], s["open_runs"]) == (4, 8, 2), s
    assert s["source_time"] == 1796267707802, s
    find(text="Runs and lifts", timeout=10)
    find(contains="Eagle Run", timeout=10)
    shot("status-page")
    time.sleep(6)
    assert len(shares()) == before + 1, "shared more than once in one visit"
    step(f"  shared once: {s['lifts']} lifts, {s['runs']} runs")

    step("Refresh shares again")
    tap(find(contains="Refresh"))
    wait_for("shared again", lambda: len(shares()) == before + 2, 30)

    step("Back returns to the map")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    wait_for("the status screen closed", lambda: not on_screen("Runs and lifts"), 15)
    find(text="Hesh test map", timeout=15)
    shot("back-on-the-map")

    step("a second visit shares again")
    button("Lift status")
    wait_for("shared on the second visit", lambda: len(shares()) == before + 3, 30)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    wait_for("the status screen closed", lambda: not on_screen("Runs and lifts"), 15)
    step("PASS")


if __name__ == "__main__":
    main()
