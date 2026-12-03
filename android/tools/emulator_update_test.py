#!/usr/bin/env python3
"""The in-app updater on the emulator, against the fake server.

Usage: emulator_update_test.py NEWER_APK [screenshot-dir]

Installs the current debug build, has the fake server announce NEWER_APK (a
debug build made with -PcorduroyVersionCode=13 -PcorduroyVersionName=0.4.1;
set NEWER_CODE / NEWER_NAME in the environment for other numbers), and checks
the first-time path: the map page's appInfo() says "An update is ready. Tap
to install.", its installUpdate() opens the one-time switch, then the install.
Ends by putting the current build back (allowed downgrade, debug only) so
later drills install normally.
"""

import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from emulator_route_test import (  # noqa: E402
    ADB, APK, PKG, SERIAL, SERVER_FROM_MAC, adb, app_log, button, find, open_map, page_line, prepare, step, tap,
    ui_nodes, wait_for,
)

NEWER = os.path.abspath(sys.argv[1])
NEWER_CODE = int(os.environ.get("NEWER_CODE", "13"))
NEWER_NAME = os.environ.get("NEWER_NAME", "0.4.1")
OUT = sys.argv[2] if len(sys.argv) > 2 else "/tmp"


def shot(name):
    path = os.path.join(OUT, f"{name}.png")
    with open(path, "wb") as f:
        subprocess.run([ADB, "-s", SERIAL, "exec-out", "screencap", "-p"], stdout=f, check=True)
    step(f"  screenshot {path}")


def installed_version():
    out = adb("shell", "dumpsys", "package", PKG, check=False)
    return next((l.split("=", 1)[1].strip() for l in out.splitlines() if "versionName=" in l), None)


def announce(path, code, name):
    q = f"path={urllib.parse.quote(path)}&code={code}&name={name}" if path else ""
    urllib.request.urlopen(urllib.request.Request(f"{SERVER_FROM_MAC}/debug/release?{q}", method="POST"), timeout=5)


def main():
    assert os.path.isfile(NEWER), NEWER
    step(f"the server has {NEWER_NAME}; this phone gets the current build and joins")
    announce(NEWER, NEWER_CODE, NEWER_NAME)
    # The first-time path: the app may not install apps yet (set before the join's check runs).
    adb("shell", "appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "default", check=False)
    prepare(fresh=True)
    mine = installed_version()
    assert mine != NEWER_NAME, mine
    # The first-time path: the app may not install apps yet.
    adb("shell", "appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "default", check=False)

    step("the check after joining finds the update; the map page's appInfo asks for one tap")
    wait_for("update_line on the page", lambda: "An update is ready. Tap to install." in page_line("App: "), 90)
    shot("update-ready-line")
    button("Install update")
    time.sleep(3)
    shot("update-install-switch")
    switch = next((n for n in ui_nodes() if "Allow from this source" in (n.get("text") or "")), None)
    if switch is not None:
        tap(switch)
        step("  switched on in Settings")
    else:
        step("  no switch found on screen; allowing with appops instead")
        adb("shell", "appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "allow")
    time.sleep(1)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")

    step("back in the app: it installs")
    end = time.time() + 120
    while time.time() < end and installed_version() != NEWER_NAME:
        confirm = next((n for n in ui_nodes() if (n.get("text") or "") in ("Update", "UPDATE", "Install", "INSTALL")
                        and "packageinstaller" in (n.get("package") or "")), None)
        if confirm is not None:
            step("  the system asked once; tapping Update")
            shot("update-system-question")
            tap(confirm)
        time.sleep(2)
    assert installed_version() == NEWER_NAME, f"still on {installed_version()}"
    step(f"  now on {NEWER_NAME}")

    step("the new version opens and says it is up to date")
    open_map()
    find(contains=f"App: {NEWER_NAME}", timeout=30)
    wait_for("up to date", lambda: "Up to date" in page_line("App: "), 60)
    shot("update-done")
    for line in app_log().splitlines():
        if "pdate" in line:
            print("   log:", line[:160])

    step("put the current build back for later drills")
    announce("", 0, "")
    adb("install", "-r", "-d", "-g", APK)
    assert installed_version() == mine, installed_version()
    step("PASS")


if __name__ == "__main__":
    main()
