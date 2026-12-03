#!/usr/bin/env python3
"""Runs and lifts on the emulator, against the fake server.

Usage: emulator_status_test.py [screenshot-dir] [--fresh]

The fake server gives its first resort a status page (/status-page) that
carries FR.TerrainStatusFeed like the real ones. Checks: the home screen's
"Runs and lifts" opens it and the lists are shared once per visit, Refresh
shares again, and the web map's window.CorduroyApp.openStatus opens the
same screen over the map, with Back returning to the map.
"""

import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from emulator_route_test import (  # noqa: E402
    ADB, SERIAL, adb, find, prepare, server_state, step, tap, ui_nodes, wait_for,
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

    step("home: Runs and lifts opens the resort's page and shares its lists once")
    tap(find(text="Runs and lifts", timeout=30))
    wait_for("lists shared", lambda: len(shares()) == before + 1, 30)
    s = shares()[-1]
    assert (s["lifts"], s["runs"], s["open_runs"]) == (4, 8, 2), s
    assert s["source_time"] == 1796267707802, s
    find(contains="Eagle Run", timeout=10)
    shot("status-page")
    time.sleep(6)
    assert len(shares()) == before + 1, "shared more than once in one visit"
    step(f"  shared once: {s['lifts']} lifts, {s['runs']} runs")

    step("Refresh shares again")
    tap(find(contains="Refresh"))
    wait_for("shared again", lambda: len(shares()) == before + 2, 30)

    step("Back returns home")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    find(contains="Open the map", timeout=15)

    step("MAPS: the web map's button opens the same screen over the map")
    tap(find(contains="Open the map"))
    time.sleep(4)
    tap(find(text="Lift status", timeout=20))
    wait_for("shared from the map", lambda: len(shares()) == before + 3, 30)
    find(text="Runs and lifts", timeout=10)
    shot("status-from-map")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    find(contains="Corduroy test map", timeout=15)
    assert not any((n.get("text") or "") == "Runs and lifts" for n in ui_nodes()), "the status screen is still up"
    step("  Back returned to the map")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    find(contains="Open the map", timeout=15)
    shot("home-with-status-button")
    step("PASS")


if __name__ == "__main__":
    main()
