#!/usr/bin/env python3
"""The main screen and the "You" screen in the iOS Simulator, against the mock server.

    python3 Tools/sim_you_test.py --out /tmp/you

What it does:
  1. Reuses a booted simulator, or boots one headless and shuts it down at the end (also on
     failure). Never shuts down a simulator it did not boot.
  2. Starts Tools/mock_server.py with another rider already in the group ("Taken Name", #8e24aa).
  3. Builds and runs the UI test AccountUITests/testEditYourself: join, a test picture, a taken
     name (plain answer), a free name, a color (the taken one greyed out), the photos switch,
     removing the picture.
  4. Allows Location, puts the phone inside Test Peak, runs AccountUITests/testStopAsksFirst: one
     tap on Stop only asks ("Done for the day?"); it stops only after "Stop for today".
  5. Puts the phone far from every resort, runs AccountUITests/testStartAwayWaitsAndCancels: START
     waits for the mountain (0.8.0) and Cancel goes straight back.
  6. Runs AccountUITests/testOpenTheMap: "Open the map" opens the web map in Safari.
  7. Screenshots: the main screen before START, Safari with the map link, riding, and "You".
  8. Checks what the mock server got, removes the app and the test runner again.
"""
import argparse
import json
import os
import signal
import socket
import subprocess
import sys
import time

BUNDLE = "cc.aaro.corduroy"
RUNNER = "cc.aaro.corduroy.uitests.xctrunner"
SAFARI = "com.apple.mobilesafari"
AWAY = "30.5,-140.0"  # about 55 km from Test Peak and from Far Peak
HERE = os.path.dirname(os.path.abspath(__file__))


def sh(*args, check=True, timeout=300, env=None):
    r = subprocess.run(list(args), capture_output=True, text=True, timeout=timeout, env=env)
    if check and r.returncode != 0:
        raise RuntimeError(f"{' '.join(args)} failed: {r.stderr.strip()[-2000:] or r.stdout.strip()[-2000:]}")
    return r


def simctl(*args, check=True, timeout=180):
    return sh("xcrun", "simctl", *args, check=check, timeout=timeout).stdout


def booted_devices():
    data = json.loads(simctl("list", "devices", "booted", "-j"))
    return [d for devs in data["devices"].values() for d in devs if d.get("state") == "Booted"]


def find_device(name):
    data = json.loads(simctl("list", "devices", "available", "-j"))
    for runtime, devs in data["devices"].items():
        if "iOS" in runtime:
            for d in devs:
                if d["name"] == name:
                    return d["udid"]
    return None


def port_free(port):
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def read_jsonl(path):
    out = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    return out


def ui_test(name, udid, build, out, server, action="test"):
    env = dict(os.environ, TEST_RUNNER_CORDUROY_SERVER=server)
    r = sh("nice", "-n", "10", "xcodebuild", "-project", os.path.join(HERE, "..", "Corduroy.xcodeproj"),
           "-scheme", "Corduroy", "-destination", f"platform=iOS Simulator,id={udid}", "-derivedDataPath", build,
           f"-only-testing:CorduroyUITests/AccountUITests/{name}", action, check=False, timeout=1500, env=env)
    with open(os.path.join(out, f"{name}.log"), "w") as f:
        f.write(r.stdout + r.stderr)
    return r.returncode == 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--device", default="iPhone 17")
    ap.add_argument("--port", type=int, default=8796)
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
    results = {}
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

        mock = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "mock_server.py"), "--port", str(args.port),
                                 "--log", mock_log, "--seed-rider", "Taken Name|#8e24aa"],
                                stdout=open(os.path.join(args.out, "mock-server.out"), "w"), stderr=subprocess.STDOUT)
        server = f"http://127.0.0.1:{args.port}"
        deadline = time.time() + 10
        while port_free(args.port) and time.time() < deadline:
            time.sleep(0.2)

        simctl("terminate", udid, BUNDLE, check=False)
        simctl("uninstall", udid, BUNDLE, check=False)
        print("UI test: editing yourself")
        results["edit"] = ui_test("testEditYourself", udid, build, args.out, server)

        simctl("privacy", udid, "grant", "location-always", BUNDLE)
        simctl("location", udid, "set", "30.0,-140.0")
        simctl("launch", udid, BUNDLE)
        time.sleep(6)
        simctl("io", udid, "screenshot", os.path.join(args.out, "1-main-off.png"))
        simctl("terminate", udid, BUNDLE)

        print("UI test: Stop asks first")
        results["stop"] = ui_test("testStopAsksFirst", udid, build, args.out, server, action="test-without-building")

        simctl("location", udid, "set", AWAY)
        time.sleep(2)
        print("UI test: Start skiing away waits for the mountain, Cancel")
        results["wait"] = ui_test("testStartAwayWaitsAndCancels", udid, build, args.out, server,
                                  action="test-without-building")
        print("UI test: Open the map")
        results["map"] = ui_test("testOpenTheMap", udid, build, args.out, server, action="test-without-building")
        time.sleep(3)
        simctl("io", udid, "screenshot", os.path.join(args.out, "4-open-the-map.png"))
        simctl("terminate", udid, SAFARI, check=False)
        simctl("location", udid, "set", "30.0,-140.0")
        time.sleep(2)

        simctl("launch", udid, BUNDLE, "-CorduroyTestStart", "YES", "-CorduroyTestQuiet", "YES")
        time.sleep(10)
        simctl("io", udid, "screenshot", os.path.join(args.out, "2-main-riding.png"))
        simctl("terminate", udid, BUNDLE)
        simctl("launch", udid, BUNDLE, "-CorduroyTestShowYou", "YES")
        time.sleep(6)
        simctl("io", udid, "screenshot", os.path.join(args.out, "3-you.png"))
    finally:
        if udid:
            simctl("terminate", udid, BUNDLE, check=False)
            simctl("terminate", udid, SAFARI, check=False)
            simctl("location", udid, "clear", check=False)
            simctl("uninstall", udid, BUNDLE, check=False)
            simctl("uninstall", udid, RUNNER, check=False)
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
    return report(read_jsonl(mock_log), results)


def report(entries, results):
    patches = [e for e in entries if e.get("method") == "PATCH" and e.get("path") == "/api/me"]
    puts = [e for e in entries if e.get("method") == "PUT" and e.get("path") == "/api/me/avatar"]
    deletes = [e for e in entries if e.get("method") == "DELETE" and e.get("path") == "/api/me/avatar"]
    violations = [v for e in entries for v in e.get("violation", [])]
    pings = [e["ping"] for e in entries if e.get("path") == "/api/live" and "ping" in e]
    waiting = [p for p in pings if p.get("state") == "waiting"]
    # Cancel from Waiting: the ping after the last waiting one is a stopped ping naming no resort.
    after = None
    for i, p in enumerate(pings):
        if p.get("state") == "waiting" and i + 1 < len(pings) and pings[i + 1].get("state") != "waiting":
            after = pings[i + 1]
    def patched(key, value, status):
        return any(p.get("status") == status and p.get("body", {}).get(key) == value for p in patches)
    checks = [
        ("UI test: taken name answered in plain words, free name, color, photos switch, picture removed",
         results.get("edit", False)),
        ("UI test: one tap on Stop only asks; it stops after Stop for today", results.get("stop", False)),
        ("UI test: Start skiing away waits for the mountain; Cancel goes back", results.get("wait", False)),
        ("UI test: Open the map opens Safari", results.get("map", False)),
        ("waiting pings went out without a fix or a resort", bool(waiting) and all(
            "fix" not in p and "resort_id" not in p for p in waiting)),
        ("Cancel sent one stopped ping naming no resort", after is not None and after.get("state") == "stopped"
            and "resort_id" not in after),
        ("the taken name was refused by the server (409)", patched("name", "Taken Name", 409)),
        ("the free name was saved", patched("name", "Renamed Rider", 200)),
        ("the color was saved", patched("color", "#43a047", 200)),
        ("photos for the group only was saved", patched("media_public", False, 200)),
        ("a picture went up as a JPEG", any(p.get("status") == 200 and p.get("bytes", 0) > 1000
                                            and p.get("content_type") == "image/jpeg" for p in puts)),
        ("the picture was removed", any(d.get("status") == 204 for d in deletes)),
        ("no contract violations", not violations),
    ]
    print("\n==== you test summary ====")
    print(f"PATCH /api/me: {[(p.get('status'), p.get('body')) for p in patches]}")
    print(f"pictures: {len(puts)} up, {len(deletes)} removed")
    print(f"live pings: {[p.get('state') for p in pings]}")
    for v in violations[:10]:
        print(f"  violation: {v}")
    ok = True
    for name, passed in checks:
        ok &= bool(passed)
        print(f"[{'PASS' if passed else 'FAIL'}] {name}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
