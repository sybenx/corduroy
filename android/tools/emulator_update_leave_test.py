#!/usr/bin/env python3
"""A waiting update installs as soon as the app leaves the screen.

Usage: emulator_update_leave_test.py NEWER_APK

Installs the current debug build, lets it install apps, and has the fake
server announce NEWER_APK (a debug build made with -PcorduroyVersionCode=13
-PcorduroyVersionName=0.4.1, or NEWER_CODE / NEWER_NAME in the environment). With
the app on screen the update waits; pressing Home installs it within
seconds, not at the next 5-minute look.
"""

import os
import sys
import time
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from emulator_route_test import APK, PKG, SERVER_FROM_MAC, adb, app_log, prepare, step, wait_for  # noqa: E402

NEWER = os.path.abspath(sys.argv[1])
NEWER_CODE = int(os.environ.get("NEWER_CODE", "13"))
NEWER_NAME = os.environ.get("NEWER_NAME", "0.4.1")


def installed_version():
    out = adb("shell", "dumpsys", "package", PKG, check=False)
    return next((l.split("=", 1)[1].strip() for l in out.splitlines() if "versionName=" in l), None)


def announce(path, code, name):
    q = f"path={urllib.parse.quote(path)}&code={code}&name={name}" if path else ""
    urllib.request.urlopen(urllib.request.Request(f"{SERVER_FROM_MAC}/debug/release?{q}", method="POST"), timeout=5)


def main():
    assert os.path.isfile(NEWER), NEWER
    announce(NEWER, NEWER_CODE, NEWER_NAME)
    adb("shell", "appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "allow", check=False)
    prepare(fresh=True)
    adb("shell", "appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "allow", check=False)
    mine = installed_version()
    step(f"installed {mine}; the app is on screen while {NEWER_NAME} downloads")
    wait_for("the update waits for the app to close",
             lambda: any("waits until the app is closed" in l for l in app_log().splitlines()), 90)
    assert installed_version() == mine

    step("Home: the update goes in right away")
    left = time.time()
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    wait_for(f"{NEWER_NAME} installed", lambda: installed_version() == NEWER_NAME, 60)
    step(f"  installed {time.time() - left:.0f} s after leaving the screen")
    for line in app_log().splitlines():
        if "pdate" in line or "left the screen" in line:
            print("   log:", line[:150])

    step("put the current build back")
    announce("", 0, "")
    adb("install", "-r", "-d", "-g", APK)
    step("PASS")


if __name__ == "__main__":
    main()
