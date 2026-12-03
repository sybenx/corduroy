#!/usr/bin/env python3
"""The updater skips an app signed by another key, and never downloads it again.

Usage: emulator_update_signer_test.py OTHER_KEY_APK

Installs the current debug build, lets it install apps, and has the fake
server announce OTHER_KEY_APK (a release build with a higher version code,
so signed by the release key, not the debug one; OTHER_CODE / OTHER_NAME in
the environment give its numbers, default 13 and 0.4.1). Checks: it is
downloaded once, not installed, and a later check does not fetch it again.
"""

import os
import sys
import time
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from emulator_route_test import PKG, SERVER_FROM_MAC, adb, app_log, prepare, step, wait_for  # noqa: E402

OTHER = os.path.abspath(sys.argv[1])
OTHER_CODE = int(os.environ.get("OTHER_CODE", "13"))
OTHER_NAME = os.environ.get("OTHER_NAME", "0.4.1")


def installed_version():
    out = adb("shell", "dumpsys", "package", PKG, check=False)
    return next((l.split("=", 1)[1].strip() for l in out.splitlines() if "versionName=" in l), None)


def announce(path, code, name):
    q = f"path={urllib.parse.quote(path)}&code={code}&name={name}" if path else ""
    urllib.request.urlopen(urllib.request.Request(f"{SERVER_FROM_MAC}/debug/release?{q}", method="POST"), timeout=5)


def log_lines(word):
    return [l for l in app_log().splitlines() if word in l]


def main():
    assert os.path.isfile(OTHER), OTHER
    announce(OTHER, OTHER_CODE, OTHER_NAME)
    adb("shell", "appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "allow", check=False)
    prepare(fresh=True)
    adb("shell", "appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "allow", check=False)
    mine = installed_version()
    step(f"installed {mine}; the server offers {OTHER_NAME} signed by another key")

    wait_for("the download skipped", lambda: log_lines("signed by another key; skipped"), 90)
    time.sleep(3)
    assert installed_version() == mine, f"installed {installed_version()}"
    step("  downloaded once, not installed")

    step("a later check does not download it again")
    adb("shell", "am", "force-stop", PKG)
    adb("shell", "am", "start", "-n", f"{PKG}/.ui.MainActivity")  # the server stays as prepare() set it
    wait_for("the second check", lambda: log_lines("not downloading it again"), 60)
    downloads = [l for l in log_lines("found: downloading") if OTHER_NAME in l]
    assert len(downloads) == 1, downloads
    assert installed_version() == mine
    for line in log_lines("pdate"):
        print("   log:", line[:150])
    announce("", 0, "")
    step("PASS")


if __name__ == "__main__":
    main()
