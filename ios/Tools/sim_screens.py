#!/usr/bin/env python3
"""Screenshots of the iPhone screens in the iOS Simulator, against the mock server.

    python3 Tools/sim_screens.py --out /tmp/hesh-screens

Reuses a booted simulator or boots one headless, and shuts down only one it booted (also on
failure). Builds and installs the Debug app, starts Tools/mock_server.py with three riders
already in the group, and takes:

  01-join-code, 02-join-name     a fresh install: the group code, then who you are
  03-setup, 04-setup-allowed     permissions, before and after Location is allowed
  05-start                       the main screen before Start skiing
  scene-<name>                   each tracker state, set with -CorduroyTestScene (Debug builds only)
  stop-confirm                   "Done for the day?" over Recording
  you, you-recording             the You screen
  real-waiting, real-recording   Start far from every resort, then the phone moves into Test Peak

Then it checks what the mock server got (waiting pings with no fix and no resort, riding pings
naming Test Peak, no contract violations) and removes the app, the location and the status bar
override again.
"""
import argparse
import glob
import json
import os
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True  # no __pycache__ in Tools
from sim_you_test import BUNDLE, booted_devices, find_device, port_free, read_jsonl, sh, simctl  # noqa: E402
INSIDE = "30.0,-140.0"  # Test Peak
AWAY = "30.5,-140.0"    # about 55 km from Test Peak and from Far Peak
SCENES = [
    # (scene, battery shown in the status bar)
    ("waiting", 64), ("recording", 64), ("paused", 64), ("saver", 18), ("location-off", 64),
    ("auto-stopped", 64), ("left", 64), ("battery-stop", 9), ("battery-refused", 9),
    ("day-over-refused", 64), ("location-refused", 64),
]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--device", default="iPhone 17")
    ap.add_argument("--port", type=int, default=8798)
    ap.add_argument("--out", required=True)
    ap.add_argument("--derived-data", default=None, help="build folder (default: <out>/build)")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    build = args.derived_data or os.path.join(args.out, "build")
    mock_log = os.path.join(args.out, "mock-server.jsonl")
    if os.path.exists(mock_log):
        os.remove(mock_log)
    if not port_free(args.port):
        print(f"port {args.port} is busy; pick another with --port", file=sys.stderr)
        return 2

    udid, booted_here, mock = None, False, None
    shots = []
    try:
        already = booted_devices()
        if already:
            udid = already[0]["udid"]
            print(f"reusing booted simulator {already[0]['name']} {udid}")
        else:
            udid = find_device(args.device)
            if not udid:
                raise RuntimeError(f"no simulator named {args.device}")
            print(f"booting {args.device} {udid} headless")
            simctl("boot", udid)
            booted_here = True
            simctl("bootstatus", udid, "-b", timeout=600)

        print("building")
        sh("nice", "-n", "10", "xcodebuild", "-project", os.path.join(HERE, "..", "Corduroy.xcodeproj"),
           "-scheme", "Corduroy", "-configuration", "Debug", "-destination", f"platform=iOS Simulator,id={udid}",
           "-derivedDataPath", build, "build", timeout=1500)
        apps = glob.glob(os.path.join(build, "Build", "Products", "Debug-iphonesimulator", "*.app"))
        if not apps:
            raise RuntimeError("no app built")

        mock = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "mock_server.py"), "--port", str(args.port),
                                 "--log", mock_log, "--seed-rider", "Maya|#8e24aa", "--seed-rider", "Sam|#fb8c00",
                                 "--seed-rider", "Jo|#00acc1"],
                                stdout=open(os.path.join(args.out, "mock-server.out"), "w"), stderr=subprocess.STDOUT)
        server = f"http://127.0.0.1:{args.port}"
        deadline = time.time() + 10
        while port_free(args.port) and time.time() < deadline:
            time.sleep(0.2)

        simctl("terminate", udid, BUNDLE, check=False)
        simctl("uninstall", udid, BUNDLE, check=False)
        simctl("install", udid, apps[0])

        def status_bar(battery):
            # Every value each time: one left out goes back to the simulator's own.
            simctl("status_bar", udid, "override", "--batteryState", "discharging", "--batteryLevel", str(battery),
                   "--cellularMode", "active", "--cellularBars", "4", "--wifiMode", "active", "--wifiBars", "3")

        status_bar(64)
        simctl("location", udid, "set", INSIDE)

        def shot(name, *launch, wait=5.0):
            simctl("terminate", udid, BUNDLE, check=False)
            simctl("launch", udid, BUNDLE, *launch)
            time.sleep(wait)
            path = os.path.join(args.out, f"{name}.png")
            simctl("io", udid, "screenshot", path)
            shots.append(path)
            print(f"  {name}")

        print("screenshots")
        shot("01-join-code", "-CorduroyTestServer", server)
        shot("02-join-name", "-CorduroyTestServer", server, "-CorduroyTestCode", "TEST")
        shot("03-setup", "-CorduroyTestServer", server, "-CorduroyTestJoin", "TEST|Aaron|#1e88e5", wait=8)
        simctl("privacy", udid, "grant", "location-always", BUNDLE)  # Photos can't be granted this way
        shot("04-setup-allowed")
        shot("05-start", "-CorduroyTestSkipSetup", "YES")
        for scene, battery in SCENES:
            status_bar(battery)
            shot(f"scene-{scene}", "-CorduroyTestSkipSetup", "YES", "-CorduroyTestScene", scene, wait=4)
        status_bar(64)
        shot("stop-confirm", "-CorduroyTestSkipSetup", "YES", "-CorduroyTestScene", "recording",
             "-CorduroyTestShowStopConfirm", "YES", wait=4)
        shot("you", "-CorduroyTestSkipSetup", "YES", "-CorduroyTestShowYou", "YES")
        shot("you-recording", "-CorduroyTestSkipSetup", "YES", "-CorduroyTestScene", "recording",
             "-CorduroyTestShowYou", "YES")

        print("the real thing: Start away from every resort, then arrive")
        simctl("location", udid, "set", AWAY)
        time.sleep(2)
        shot("real-waiting", "-CorduroyTestSkipSetup", "YES", "-CorduroyTestStart", "YES", "-CorduroyTestQuiet", "YES",
             wait=25)
        simctl("location", udid, "set", INSIDE)
        time.sleep(25)
        path = os.path.join(args.out, "real-recording.png")
        simctl("io", udid, "screenshot", path)
        shots.append(path)
        print("  real-recording")
    finally:
        if udid:
            simctl("terminate", udid, BUNDLE, check=False)
            simctl("location", udid, "clear", check=False)
            simctl("status_bar", udid, "clear", check=False)
            simctl("uninstall", udid, BUNDLE, check=False)
        if mock:
            mock.send_signal(signal.SIGINT)
            try:
                mock.wait(5)
            except subprocess.TimeoutExpired:
                mock.kill()
                mock.wait(5)
            print(f"mock server stopped (exit {mock.returncode})")
        if booted_here and udid:
            simctl("shutdown", udid, check=False)
            print(f"simulator {udid} shut down")
    return report(read_jsonl(mock_log), shots)


def report(entries, shots):
    pings = [e["ping"] for e in entries if e.get("path") == "/api/live" and "ping" in e]
    states = [p.get("state") for p in pings]
    waiting = [p for p in pings if p.get("state") == "waiting"]
    riding = [p for p in pings if p.get("state") in ("riding", "paused")]
    first_wait = states.index("waiting") if "waiting" in states else None
    arrived = first_wait is not None and any(s == "riding" for s in states[first_wait:])
    violations = [v for e in entries for v in e.get("violation", [])]
    me = [e for e in entries if e.get("path") == "/api/me" and e.get("method") == "GET"]
    checks = [
        ("every screenshot taken", len(shots) == 2 + 3 + len(SCENES) + 3 + 2),
        ("Start away from every resort sent waiting pings with no fix and no resort",
         bool(waiting) and all("fix" not in p and "resort_id" not in p for p in waiting)),
        ("arriving at Test Peak started recording, pings naming the resort",
         arrived and all(p.get("resort_id") for p in riding)),
        ("no contract violations", not violations),
    ]
    print("\n==== screens summary ====")
    print(f"screenshots: {len(shots)} in {os.path.dirname(shots[0]) if shots else '-'}")
    print(f"live pings: {states}")
    print(f"GET /api/me: {len(me)}")
    for v in violations[:10]:
        print(f"  violation: {v}")
    ok = True
    for name, passed in checks:
        ok &= bool(passed)
        print(f"[{'PASS' if passed else 'FAIL'}] {name}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
