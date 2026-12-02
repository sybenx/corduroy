#!/usr/bin/env python3
"""A stand-in for the Corduroy server, for testing the iPhone tracker in the simulator.

Speaks just the calls the tracker makes (schema/openapi.yaml 0.2.1): group/riders, join,
tracker/config, live, events, points/batch. Every request is logged as one JSON line, and anything
that breaks the contract's tracker rules is logged with a "violation" field:

- a riding ping without a fix, a reason on a non-stopped ping, a stopped ping without a reason
- any fix or point outside the boundary plus buffer
- a batch that is not gzip NDJSON, or a line that is not a valid Point

The resort is made up: a 2 km square in the North Pacific (30.0 N, 140.0 W) with a 500 m buffer.
Tunables are fast so a full day plays out in minutes.

    python3 Tools/mock_server.py --port 8787 --log /tmp/corduroy-mock.jsonl
"""
import argparse
import gzip
import json
import math
import sys
import threading
import time
import uuid
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
from zoneinfo import ZoneInfo

CENTER_LAT, CENTER_LON = 30.0, -140.0
HALF_M, BUFFER_M = 1000.0, 500.0
TZ = "America/Denver"
GROUP_ID = "6f1d2b3c-0000-4000-8000-000000000001"
TRIP_ID = "6f1d2b3c-0000-4000-8000-000000000002"
RESORT_ID = "6f1d2b3c-0000-4000-8000-000000000003"
CODE = "TEST"
PALETTE = ["#e53935", "#1e88e5", "#43a047", "#fdd835", "#8e24aa", "#fb8c00", "#00acc1", "#6d4c41"]
M_PER_DEG_LAT = 6371008.8 * math.pi / 180

# Contract 0.3.2 Tunables, with the slow timings shortened so a route plays in minutes.
TUNABLES = {
    "fix_interval_ms": 1000, "pause_after_still_s": 20, "outside_stop_s": 30,
    "outside_min_accuracy_m": 50, "day_over_after_min": 90, "live_interval_s": 10,
    "stale_after_s": 180, "paused_stale_after_s": 900, "battery_low_pct": 20,
    "battery_low_fix_interval_ms": 30000, "battery_stop_pct": 10, "jump_min_airtime_ms": 250,
    "batch_max_points": 50, "max_chunk_bytes": 8388608,
    "move_radius_m": 30, "move_speed_mps": 1.5, "good_fix_accuracy_m": 20, "record_max_accuracy_m": 100,
    "paused_check_min_s": 5, "paused_check_max_s": 20, "gps_window_s": 10, "start_fix_timeout_s": 20,
    "watchdog_s": 600,
}
FAULTS = ("location_off", "no_permission", "approximate_location", "background_restricted",
          "restart_blocked", "app_closed")

lock = threading.Lock()
riders = {}       # rider_id -> rider
devices = {}      # device_id -> (rider_id, token)
tokens = {}       # token -> rider_id
batches = {}      # batch_id -> result
events_seen = set()
points_keys = set()
log_file = None


def m_per_deg_lon(lat):
    return M_PER_DEG_LAT * math.cos(math.radians(lat))


def boundary_ring():
    dlat = HALF_M / M_PER_DEG_LAT
    dlon = HALF_M / m_per_deg_lon(CENTER_LAT)
    s, n = CENTER_LAT - dlat, CENTER_LAT + dlat
    w, e = CENTER_LON - dlon, CENTER_LON + dlon
    return [[w, s], [e, s], [e, n], [w, n], [w, s]]


def outside_by(lat, lon):
    """Meters outside the square (0 inside), using the same flat approximation as the app."""
    dn = (lat - CENTER_LAT) * M_PER_DEG_LAT
    de = (lon - CENTER_LON) * m_per_deg_lon(lat)
    ox = max(0.0, abs(de) - HALF_M)
    oy = max(0.0, abs(dn) - HALF_M)
    return math.hypot(ox, oy)


def inside(lat, lon):
    return outside_by(lat, lon) <= BUFFER_M + 0.5


def today():
    return datetime.now(ZoneInfo(TZ)).date()


def trip():
    d = today()
    return {
        "id": TRIP_ID, "group_id": GROUP_ID, "status": "current",
        "start_date": (d - timedelta(days=1)).isoformat(), "end_date": (d + timedelta(days=2)).isoformat(),
        "resort": {"id": RESORT_ID, "name": "Test Peak", "timezone": TZ, "lifts_close": "23:59",
                   "buffer_m": BUFFER_M, "package_version": "test-1"},
    }


def group():
    return {"id": GROUP_ID, "name": "Test Group", "riders": list(riders.values())}


def write_log(entry):
    entry["ts"] = round(time.time(), 3)
    line = json.dumps(entry, separators=(",", ":"))
    with lock:
        if log_file:
            log_file.write(line + "\n")
            log_file.flush()
    print(line, flush=True)


def check_point(p, where):
    problems = []
    for k in ("t", "lat", "lon"):
        if k not in p:
            problems.append(f"{where}: missing {k}")
    for k in ("alt", "p", "spd", "acc"):
        if k in p and p[k] is None:
            problems.append(f"{where}: null {k}")
    if p.get("spd", 0) < 0 or p.get("acc", 0) < 0:
        problems.append(f"{where}: negative value")
    if "lat" in p and "lon" in p and not inside(p["lat"], p["lon"]):
        problems.append(f"{where}: OUTSIDE boundary+buffer by {outside_by(p['lat'], p['lon']) - BUFFER_M:.0f} m")
    return problems


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, status, body=None, headers=None):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        if body is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if data:
            self.wfile.write(data)

    def error(self, status, code, message="", where=None):
        self.reply(status, {"error": code, "message": message})
        write_log({"method": self.command, "path": self.path, "status": status, "error": code, "detail": where})

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def rider_for_token(self):
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return None
        return tokens.get(auth[7:])

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/api/health":
            return self.reply(200, {"ok": True, "version": "0.2.1"})
        if u.path == "/api/group/riders":
            code = parse_qs(u.query).get("code", [""])[0]
            if code != CODE:
                return self.error(403, "bad_code")
            taken = {r["color"]: r["id"] for r in riders.values()}
            body = {"group": group(), "palette": [{"color": c, "taken_by": taken.get(c)} for c in PALETTE]}
            write_log({"method": "GET", "path": u.path, "status": 200})
            return self.reply(200, body)
        if u.path == "/api/tracker/config":
            rid = self.rider_for_token()
            if not rid:
                return self.error(401, "unauthorized")
            body = {"rider_id": rid, "server_time": int(time.time() * 1000), "trip": trip(),
                    "boundary": {"type": "Polygon", "coordinates": [boundary_ring()]}, "tunables": TUNABLES}
            write_log({"method": "GET", "path": u.path, "status": 200})
            return self.reply(200, body)
        if u.path == "/":
            data = b"<html><body><h1>Test Peak map</h1></body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        return self.error(404, "not_found")

    def do_POST(self):
        u = urlparse(self.path)
        raw = self.body()
        if u.path == "/api/join":
            try:
                req = json.loads(raw)
            except ValueError:
                return self.error(422, "invalid")
            if req.get("code") != CODE:
                return self.error(403, "bad_code")
            dev = req.get("device_id")
            if dev in devices:
                rid, tok = devices[dev]
            elif req.get("rider_id"):
                rid = req["rider_id"]
                if rid not in riders:
                    return self.error(422, "invalid", "no such rider")
                tok = "tok-" + uuid.uuid4().hex
            else:
                if any(r["name"] == req.get("name") for r in riders.values()):
                    return self.error(409, "name_taken")
                if any(r["color"] == req.get("color") for r in riders.values()):
                    return self.error(409, "color_taken")
                rid = str(uuid.uuid4())
                riders[rid] = {"id": rid, "name": req["name"], "color": req["color"], "avatar_url": None,
                               "media_public": True}
                tok = "tok-" + uuid.uuid4().hex
            devices[dev] = (rid, tok)
            tokens[tok] = rid
            write_log({"method": "POST", "path": u.path, "status": 200, "rider": riders[rid]["name"],
                       "platform": req.get("platform"), "device_name": req.get("device_name")})
            return self.reply(200, {"token": tok, "rider": riders[rid], "device_id": dev, "group": group()})

        rid = self.rider_for_token()
        if not rid:
            return self.error(401, "unauthorized")

        if u.path == "/api/live":
            try:
                ping = json.loads(raw)
            except ValueError:
                return self.error(422, "invalid")
            problems = []
            st = ping.get("state")
            if st not in ("riding", "paused", "stopped"):
                problems.append(f"bad state {st}")
            if st == "riding" and "fix" not in ping:
                problems.append("riding ping without fix")
            if st != "stopped" and "reason" in ping:
                problems.append("reason on a non-stopped ping")
            if st == "stopped" and "reason" not in ping:
                problems.append("stopped ping without reason")
            if not isinstance(ping.get("batt"), int):
                problems.append("batt missing or not an integer")
            if "fault" in ping and ping["fault"] not in FAULTS:
                problems.append(f"bad fault {ping['fault']}")
            if "fix" in ping:
                problems += check_point(ping["fix"], "ping fix")
            entry = {"method": "POST", "path": u.path, "status": 204, "ping": ping}
            if problems:
                entry["violation"] = problems
            write_log(entry)
            return self.reply(204)

        if u.path == "/api/events":
            try:
                evs = json.loads(raw)["events"]
            except (ValueError, KeyError, TypeError):
                return self.error(422, "invalid")
            acc = dup = rej = 0
            problems = []
            for e in evs:
                if e.get("id") in events_seen:
                    dup += 1
                    continue
                if e.get("type") == "jump":
                    air = e.get("airtime_ms")
                    if not isinstance(air, int) or air < TUNABLES["jump_min_airtime_ms"] or "state" in e:
                        rej += 1
                        problems.append(f"bad jump {e}")
                        continue
                    events_seen.add(e["id"])
                    acc += 1
                    continue
                if e.get("type") != "state" or e.get("state") not in ("riding", "paused", "stopped"):
                    rej += 1
                    problems.append(f"bad event {e}")
                    continue
                if (e.get("state") == "stopped") != ("reason" in e):
                    problems.append(f"reason rule broken: {e}")
                if "fault" in e and e["fault"] not in FAULTS:
                    problems.append(f"bad fault {e}")
                events_seen.add(e["id"])
                acc += 1
            entry = {"method": "POST", "path": u.path, "status": 200, "events": evs,
                     "result": {"accepted": acc, "duplicates": dup, "rejected": rej}}
            if problems:
                entry["violation"] = problems
            write_log(entry)
            return self.reply(200, {"accepted": acc, "duplicates": dup, "dropped": 0, "rejected": rej})

        if u.path == "/api/points/batch":
            bid = self.headers.get("X-Batch-Id")
            if self.headers.get("Content-Encoding") != "gzip" or not bid:
                return self.error(422, "invalid", "need gzip and X-Batch-Id")
            if bid in batches:
                r = dict(batches[bid])
                n = r["accepted"] + r["duplicates"] + r["rejected"]
                r = {"accepted": 0, "duplicates": n, "dropped": 0, "rejected": 0}
                write_log({"method": "POST", "path": u.path, "status": 200, "batch": bid, "repeat": True, "result": r})
                return self.reply(200, r)
            try:
                text = gzip.decompress(raw).decode()
            except (OSError, UnicodeDecodeError):
                return self.error(422, "invalid", "not gzip")
            acc = dup = rej = 0
            problems = []
            ts = []
            for i, line in enumerate(l for l in text.split("\n") if l.strip()):
                try:
                    p = json.loads(line)
                except ValueError:
                    rej += 1
                    problems.append(f"line {i} not JSON")
                    continue
                problems += check_point(p, f"line {i}")
                key = (rid, p.get("t"))
                if key in points_keys:
                    dup += 1
                else:
                    points_keys.add(key)
                    acc += 1
                    ts.append(p.get("t"))
            result = {"accepted": acc, "duplicates": dup, "dropped": 0, "rejected": rej}
            batches[bid] = result
            entry = {"method": "POST", "path": u.path, "status": 200, "batch": bid, "result": result,
                     "first_t": min(ts) if ts else None, "last_t": max(ts) if ts else None,
                     "sample": text.split("\n")[0][:200]}
            if problems:
                entry["violation"] = problems[:20]
            write_log(entry)
            return self.reply(200, result)

        return self.error(404, "not_found")


def main():
    global log_file
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--log", default=None)
    args = ap.parse_args()
    if args.log:
        log_file = open(args.log, "a", encoding="utf-8")
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"mock Corduroy server on http://{args.host}:{args.port} (code {CODE})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    sys.exit(main())
