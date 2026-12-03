#!/usr/bin/env python3
"""A stand-in for the Corduroy server, for testing the iPhone tracker in the simulator.

Speaks just the calls the tracker makes (schema/openapi.yaml 0.8.5): group/riders, join,
tracker/config, live, events, points/batch, the chunked media upload (POST /api/media, HEAD and
PATCH /api/media/{id}/{variant}), the rider's own details (GET/PATCH /api/me, PUT/DELETE
/api/me/avatar, GET /api/group), and run and lift status (POST/GET /api/resorts/{id}/status).
Every request is logged as one JSON line, and anything that breaks the contract's rules is logged
with a "violation" field:

- a riding ping without a fix, a reason on a non-stopped ping, a stopped ping without a reason
- a live ping or a state/jump event without the session's `resort_id` (0.5.0); while waiting
  (0.8.0) the other way round: a waiting ping with a fix or a resort_id, and a waiting state
  event that is not a drive-by's (it must name the resort left, 0.8.1)
- any fix or point outside the boundary plus buffer
- a batch that is not gzip NDJSON, or a line that is not a valid Point
- a media chunk larger than max_chunk_bytes, an original sent before its preview is complete, a
  preview or original declared differently for the same id
- a status report that is not a valid ResortStatusIn, or that does not say what the status page
  says (0.7.0)

The resorts are made up: Test Peak, a 2 km square in the North Pacific (30.0 N, 140.0 W) with a
500 m buffer, and Far Peak, the same square 1 degree north. There is no trip to set up (0.5.0):
START works anywhere: away from both it waits (0.8.0). Tunables are fast so a full day plays out in minutes. Test Peak's status
page is served here too (/test/status-page, made up like a Vail Resorts page: the feed set twice,
numbers then names); `--status-url` points it elsewhere or, with "none", leaves it unset.

    python3 Tools/mock_server.py --port 8787 --log /tmp/corduroy-mock.jsonl
"""
import argparse
import gzip
import hashlib
import json
import re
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
    "watchdog_s": 600, "jump_freefall_g": 0.35, "jump_contact_g": 0.6, "jump_max_airtime_ms": 4000,
    "waiting_check_s": 10, "drive_by_climb_m": 100, "drive_by_dwell_s": 120,
}
FAULTS = ("location_off", "no_permission", "approximate_location", "background_restricted",
          "restart_blocked", "app_closed")

lock = threading.RLock()  # reentrant: handlers log while holding it
riders = {}       # rider_id -> rider
avatars = {}      # rider_id -> (bytes, version)
devices = {}      # device_id -> (rider_id, token)
tokens = {}       # token -> rider_id
batches = {}      # batch_id -> result
events_seen = set()
points_keys = set()
media = {}        # media id -> {"rider", "spec": {variant: spec}, "data": {variant: bytearray}, ...}
log_file = None
CHUNK_DELAY_S = 0.0
MEDIA_PATH = re.compile(r"^/api/media/([0-9a-f-]{36})/(preview|original)$")
STATUS_PATH = re.compile(r"^/api/resorts/([0-9a-f-]{36})/status$")


def m_per_deg_lon(lat):
    return M_PER_DEG_LAT * math.cos(math.radians(lat))


def boundary_ring(center_lat=CENTER_LAT):
    dlat = HALF_M / M_PER_DEG_LAT
    dlon = HALF_M / m_per_deg_lon(center_lat)
    s, n = center_lat - dlat, center_lat + dlat
    w, e = CENTER_LON - dlon, CENTER_LON + dlon
    return [[w, s], [e, s], [e, n], [w, n], [w, s]]


FAR_RESORT_ID = "6f1d2b3c-0000-4000-8000-000000000004"
STATUS_URL = None  # Test Peak's status page; set in main()


def resort_summary(rid=RESORT_ID, name="Test Peak"):
    return {"id": rid, "name": name, "timezone": TZ, "lifts_close": "23:59", "buffer_m": BUFFER_M,
            "package_version": "test-1", "status_url": STATUS_URL if rid == RESORT_ID else None}


# ---------------------------------------------------------------------- run and lift status (0.7.0)

# Test Peak's status page, in contract terms. The page carries it the way Vail Resorts pages do.
PAGE_LIFTS = [
    {"name": "Summit Express", "status": "open", "area": "Summit"},
    {"name": "Ridge Chair", "status": "hold", "area": "Summit"},
    {"name": "Base Carpet", "status": "scheduled", "area": "Base"},
    {"name": "Old Double", "status": "closed", "area": "Base"},
    {"name": "Night Lift", "status": "unknown", "area": "Base"},
]
# groomed None: the page has null there (the app sends false). difficulty "extreme": the page's
# "Extreme" (7), which the contract has no word for (the app sends double_black).
PAGE_RUNS = [
    {"name": "Long Way Home", "open": True, "groomed": True, "difficulty": "green", "area": "Summit"},
    {"name": "Cornice Run", "open": False, "groomed": False, "difficulty": "double_black", "area": "Summit"},
    {"name": "Upper Bowl", "open": True, "groomed": None, "difficulty": "black", "area": "Summit"},
    {"name": "Easy Street", "open": True, "groomed": True, "difficulty": "green", "area": "Base"},
    {"name": "Jump Line", "open": True, "groomed": False, "difficulty": "park", "area": "Base"},
    {"name": "Middle Road", "open": False, "groomed": False, "difficulty": "blue", "area": "Base"},
    {"name": "Steep Chutes", "open": False, "groomed": False, "difficulty": "extreme", "area": "Base"},
]
LIFT_CODES = {"closed": (0, "Closed"), "open": (1, "Open"), "hold": (2, "OnHold"), "scheduled": (3, "Scheduled"),
              "unknown": (4, "Unknown")}
RUN_CODES = {"green": (1, "Green"), "blue": (2, "Blue"), "black": (3, "Black"), "double_black": (4, "DoubleBlack"),
             "park": (5, "TerrainPark"), "extreme": (7, "Extreme")}
LIFT_STATUSES = ("open", "closed", "hold", "scheduled", "unknown")
DIFFICULTIES = ("green", "blue", "black", "double_black", "park", "unknown")
statuses = {}     # resort id -> ResortStatus kept (newest by source_time)
status_posts = []  # every report, in order


def page_feed(named, as_of_ms):
    """FR.TerrainStatusFeed as a Vail Resorts page has it: numbers and /Date(ms)/, or names and ISO."""
    if named:
        local = datetime.fromtimestamp(as_of_ms / 1000, ZoneInfo(TZ))
        off = local.strftime("%z")
        date = local.strftime("%Y-%m-%dT%H:%M:%S.") + f"{local.microsecond:06d}0" + f"{off[:3]}:{off[3:]}"
    else:
        date = f"/Date({as_of_ms})/"
    pick = 1 if named else 0
    areas = []
    for area in ("Summit", "Base"):
        lifts = [{"Id": 100 + i, "Name": l["name"], "Status": LIFT_CODES[l["status"]][pick], "Type": "quad",
                  "SortOrder": i, "Mountain": l["area"], "WaitTimeInMinutes": None, "Capacity": 4,
                  "OpenTime": "08:30", "CloseTime": "16:00"}
                 for i, l in enumerate(PAGE_LIFTS) if l["area"] == area]
        trails = [{"Id": 200 + i, "Name": r["name"], "Difficulty": RUN_CODES[r["difficulty"]][pick], "IsOpen": r["open"],
                   "IsGroomed": r["groomed"], "TrailInfo": "", "TrailLength": "0 (ft)",
                   "TrailType": "Skiing" if named else 1, "IsTrailWork": r["groomed"]}
                  for i, r in enumerate(PAGE_RUNS) if r["area"] == area]
        areas.append({"Id": len(areas) + 1, "Name": area, "Trails": trails, "Lifts": lifts})
    return {"Date": date, "ResortId": 1, "GroomingAreas": [{"Id": 0, "Name": "All Summer Terrain", "Trails": [], "Lifts": []}]
            + areas, "Lifts": [l for a in areas for l in a["Lifts"]], "ErrorDetails": None, "IsSuccessful": True}


def page_expected():
    """What the app should send for the status page (null groomed is false; extreme is double black)."""
    lifts = [dict(l) for l in PAGE_LIFTS]
    runs = [dict(r, groomed=bool(r["groomed"]),
                 difficulty="double_black" if r["difficulty"] == "extreme" else r["difficulty"]) for r in PAGE_RUNS]
    return lifts, runs


def status_page_html(as_of_ms):
    def esc(s):
        return s.replace("&", "&amp;").replace("<", "&lt;")
    lift_rows = "".join(f"<li class='{l['status']}'>{esc(l['name'])} <small>{l['status']}</small></li>" for l in PAGE_LIFTS)
    run_rows = "".join(f"<li class='{'open' if r['open'] else 'closed'}'>{esc(r['name'])} <small>{r['difficulty']}"
                       f"{', groomed' if r['groomed'] else ''}</small></li>" for r in PAGE_RUNS)
    # The first copy escapes its slashes ("\/Date(...)\/"), as the real pages do.
    numbers = json.dumps(page_feed(False, as_of_ms)).replace("/", "\\/")
    names = json.dumps(page_feed(True, as_of_ms))
    return f"""<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Test Peak terrain and lift status</title>
<style>body{{font-family:-apple-system,sans-serif;margin:16px;color:#222}} h1{{font-size:24px}}
li{{margin:6px 0}} .open{{color:#1b5e20}} .closed{{color:#888}} small{{color:#666}}</style>
<script>window.FR = window.FR || {{}};</script></head>
<body><h1>Test Peak</h1><p>Terrain and lift status (made up for tests). <a href="/test/status-other">Trail map</a></p>
<h2>Lifts</h2><ul>{lift_rows}</ul><h2>Runs</h2><ul>{run_rows}</ul>
<script type="module">
    FR.TerrainStatusFeed = {numbers};
</script>
<script type="module">
    FR.TerrainStatusFeed = {names};
</script>
</body></html>"""


def check_status_report(body):
    """Contract ResortStatusIn, plus: does it say what the page says?"""
    problems = []
    if not isinstance(body, dict):
        return ["not an object"]
    for k in set(body) - {"source_time", "source_url", "lifts", "runs"}:
        problems.append(f"unknown field {k}")
    if not isinstance(body.get("source_time"), int) or isinstance(body.get("source_time"), bool):
        problems.append("source_time missing or not an integer")
    if "source_url" in body and not isinstance(body["source_url"], str):
        problems.append("source_url not a string (omit instead of null)")
    lifts, runs = body.get("lifts"), body.get("runs")
    if not isinstance(lifts, list) or not isinstance(runs, list):
        return problems + ["lifts and runs must be lists"]
    if len(lifts) > 500 or len(runs) > 2000:
        problems.append(f"too many: {len(lifts)} lifts, {len(runs)} runs")

    def text(item, key, required, where):
        v = item.get(key)
        if v is None:
            if key in item or required:
                problems.append(f"{where}: {key} {'null' if key in item else 'missing'}")
            return
        if not isinstance(v, str) or not v or len(v) > 120:
            problems.append(f"{where}: bad {key} {v!r}")

    for i, l in enumerate(lifts):
        where = f"lift {i}"
        if not isinstance(l, dict):
            problems.append(f"{where}: not an object")
            continue
        for k in set(l) - {"name", "status", "area"}:
            problems.append(f"{where}: unknown field {k}")
        text(l, "name", True, where)
        text(l, "area", False, where)
        if l.get("status") not in LIFT_STATUSES:
            problems.append(f"{where}: bad status {l.get('status')!r}")
    for i, r in enumerate(runs):
        where = f"run {i}"
        if not isinstance(r, dict):
            problems.append(f"{where}: not an object")
            continue
        for k in set(r) - {"name", "open", "groomed", "difficulty", "area"}:
            problems.append(f"{where}: unknown field {k}")
        text(r, "name", True, where)
        text(r, "area", False, where)
        if not isinstance(r.get("open"), bool):
            problems.append(f"{where}: open missing or not true/false")
        if "groomed" in r and not isinstance(r["groomed"], bool):
            problems.append(f"{where}: groomed not true/false")
        if "difficulty" in r and r["difficulty"] not in DIFFICULTIES:
            problems.append(f"{where}: bad difficulty {r['difficulty']!r}")
    return problems


def resorts():
    """Every resort with a map (0.5.0): Test Peak, and Far Peak a degree north."""
    return [
        {"resort": resort_summary(), "boundary": {"type": "Polygon", "coordinates": [boundary_ring()]}},
        {"resort": resort_summary(FAR_RESORT_ID, "Far Peak"),
         "boundary": {"type": "Polygon", "coordinates": [boundary_ring(CENTER_LAT + 1.0)]}},
    ]


def check_resort_id(item, what):
    rid = item.get("resort_id")
    if rid is None:
        return [f"{what} without resort_id"]
    if rid not in (RESORT_ID, FAR_RESORT_ID):
        return [f"{what} with resort_id {rid}, not a resort this server has"]
    return []


def outside_by(lat, lon):
    """Meters outside the nearer square (0 inside), using the same flat approximation as the app."""
    center = CENTER_LAT + 1.0 if lat > CENTER_LAT + 0.5 else CENTER_LAT
    dn = (lat - center) * M_PER_DEG_LAT
    de = (lon - CENTER_LON) * m_per_deg_lon(lat)
    ox = max(0.0, abs(de) - HALF_M)
    oy = max(0.0, abs(dn) - HALF_M)
    return math.hypot(ox, oy)


def inside(lat, lon):
    return outside_by(lat, lon) <= BUFFER_M + 0.5


def today():
    return datetime.now(ZoneInfo(TZ)).date()


def trip():
    """The trip the server built from ride days (0.5.1): yesterday and today at Test Peak."""
    d = today()
    days = [(d - timedelta(days=1)).isoformat(), d.isoformat()]
    return {"id": TRIP_ID, "group_id": GROUP_ID, "status": "current", "start_date": days[0], "end_date": days[-1],
            "days": days, "resort": resort_summary()}


def group():
    return {"id": GROUP_ID, "name": "Test Group", "palette": PALETTE, "riders": list(riders.values())}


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
        if u.path == "/api/me":
            rid = self.rider_for_token()
            if not rid:
                return self.error(401, "unauthorized")
            dev = next((d for d, (r, _) in devices.items() if r == rid), None)
            write_log({"method": "GET", "path": u.path, "status": 200})
            return self.reply(200, {"rider": riders[rid], "device_id": dev, "platform": "ios", "group": group(),
                                    "group_code": CODE})
        if u.path == "/api/group":
            write_log({"method": "GET", "path": u.path, "status": 200})
            return self.reply(200, group())
        if u.path.startswith("/api/avatars/"):
            rid = u.path.rsplit("/", 1)[-1].split(".")[0]
            if rid not in avatars:
                return self.error(404, "not_found")
            data = avatars[rid][0]
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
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
            body = {"rider_id": rid, "server_time": int(time.time() * 1000), "resorts": resorts(), "trip": trip(),
                    "tunables": TUNABLES}
            write_log({"method": "GET", "path": u.path, "status": 200})
            return self.reply(200, body)
        mt = STATUS_PATH.match(u.path)
        if mt:
            with lock:
                kept = statuses.get(mt.group(1))
            if not kept:
                return self.error(404, "not_found")
            write_log({"method": "GET", "path": u.path, "status": 200})
            return self.reply(200, kept)
        if u.path == "/test/status-page":
            as_of = int(time.time() * 1000) - 60_000
            write_log({"method": "GET", "path": u.path, "status": 200, "as_of": as_of,
                       "user_agent": self.headers.get("User-Agent")})
            return self.html(status_page_html(as_of))
        if u.path == "/test/status-other":
            write_log({"method": "GET", "path": u.path, "status": 200})
            return self.html("<!doctype html><html><head><meta name='viewport' content='width=device-width'>"
                             "<script>window.FR = window.FR || {}; FR.TerrainStatusFeed = {\"GroomingAreas\": "
                             "[{\"Name\": \"Elsewhere\", \"Trails\": [{\"Name\": \"Not This Run\", \"IsOpen\": true}]}]};"
                             "</script></head><body><h1>Trail map</h1><a href='/test/status-page'>Back to status</a>"
                             "</body></html>")
        if u.path == "/":
            return self.html("<html><body><h1>Test Peak map</h1></body></html>")
        return self.error(404, "not_found")

    def html(self, text):
        data = text.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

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
            return self.reply(200, {"token": tok, "rider": riders[rid], "device_id": dev, "group": group(),
                                    "group_code": CODE})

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
            if st not in ("riding", "paused", "stopped", "waiting"):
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
            if st == "waiting":
                # 0.8.0: no fix and no resort while waiting.
                if "fix" in ping:
                    problems.append("waiting ping with a fix")
                if "resort_id" in ping:
                    problems.append("waiting ping with a resort_id")
            elif st == "stopped" and "resort_id" not in ping:
                pass  # a stop from Waiting names no resort
            else:
                problems += check_resort_id(ping, "ping")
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
                problems += check_resort_id(e, f"{e.get('type')} event")
                if e.get("type") == "jump":
                    air = e.get("airtime_ms")
                    if not isinstance(air, int) or air < TUNABLES["jump_min_airtime_ms"] or "state" in e:
                        rej += 1
                        problems.append(f"bad jump {e}")
                        continue
                    events_seen.add(e["id"])
                    acc += 1
                    continue
                if e.get("type") != "state" or e.get("state") not in ("riding", "paused", "stopped", "waiting"):
                    rej += 1
                    problems.append(f"bad event {e}")
                    continue
                if e.get("state") == "waiting" and "resort_id" not in e:
                    problems.append(f"waiting state event that is not a drive-by's: {e}")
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

        if u.path == "/api/media":
            return self.media_create(rid, raw)

        mt = STATUS_PATH.match(u.path)
        if mt:
            return self.status_report(rid, mt.group(1), raw)

        return self.error(404, "not_found")

    # ------------------------------------------------------------------ run and lift status

    def status_report(self, rid, resort_id, raw):
        if resort_id not in (RESORT_ID, FAR_RESORT_ID):
            return self.error(404, "not_found", "no such resort")
        try:
            body = json.loads(raw)
        except ValueError:
            return self.error(422, "invalid")
        problems = check_status_report(body)
        entry = {"method": "POST", "path": self.path, "status": 422 if problems else 200, "body": body}
        if problems:
            entry["violation"] = problems
            write_log(entry)
            return self.reply(422, {"error": "invalid", "message": "; ".join(problems[:3])})
        lifts, runs = page_expected()
        entry["matches_page"] = body["lifts"] == lifts and body["runs"] == runs
        if resort_id == RESORT_ID and STATUS_URL and "/test/status-page" in STATUS_URL and not entry["matches_page"]:
            entry["violation"] = ["the report does not say what Test Peak's status page says"]
        now = int(time.time() * 1000)
        kept = {"resort_id": resort_id, "source_time": body["source_time"], "received_at": now, "shared_by": rid,
                "lifts": [dict(l, osm_ids=[]) for l in body["lifts"]],
                "runs": [dict(r, osm_ids=[]) for r in body["runs"]]}
        with lock:
            old = statuses.get(resort_id)
            newer = old is None or body["source_time"] >= old["source_time"]
            if newer:
                statuses[resort_id] = kept
            status_posts.append(entry)
            out = statuses[resort_id]
        entry["kept"] = newer
        write_log(entry)
        return self.reply(200, out)

    # ------------------------------------------------------------------ media

    def media_status(self, m):
        out = {"media": {"id": m["id"], "rider_id": m["rider"], "trip_id": TRIP_ID, "kind": m["kind"],
                         "taken_at": m["taken_at"], "lat": m.get("lat"), "lon": m.get("lon"),
                         "position_source": "exif" if m.get("lat") is not None else "track",
                         "public": True, "preview_url": None, "original_url": None}}
        for v in ("preview", "original"):
            spec = m["spec"].get(v)
            if spec:
                have = len(m["data"][v])
                out[v] = {"offset": have, "bytes": spec["bytes"], "complete": m["done"][v]}
                if m["done"][v]:
                    out["media"][f"{v}_url"] = f"/api/media/{m['id']}/{v}"
        return out

    def media_create(self, rid, raw):
        try:
            body = json.loads(raw)
        except ValueError:
            return self.error(422, "invalid")
        problems = []
        mid = str(body.get("id", "")).lower()
        if not re.match(r"^[0-9a-f-]{36}$", mid) or body.get("kind") not in ("photo", "video"):
            return self.error(422, "invalid", where=body)
        if not isinstance(body.get("taken_at"), int):
            return self.error(422, "invalid", "taken_at", where=body)
        for v in ("preview", "original"):
            spec = body.get(v)
            if spec is None:
                continue
            if not (isinstance(spec.get("bytes"), int) and spec["bytes"] >= 1 and isinstance(spec.get("mime"), str)
                    and re.match(r"^[0-9a-f]{64}$", str(spec.get("sha256", "")))):
                return self.error(422, "invalid", f"bad {v} spec", where=body)
        if "preview" not in body:
            return self.error(422, "invalid", "preview required", where=body)
        for k in ("lat", "lon", "duration_ms", "width", "height", "file_name"):
            if k in body and body[k] is None:
                problems.append(f"null {k} (omit instead)")
        day_start = datetime.combine(today() - timedelta(days=1), datetime.min.time(), ZoneInfo(TZ)).timestamp() * 1000
        day_end = datetime.combine(today() + timedelta(days=3), datetime.min.time(), ZoneInfo(TZ)).timestamp() * 1000
        if not day_start <= body["taken_at"] < day_end:
            write_log({"method": "POST", "path": "/api/media", "status": 422, "error": "outside_trip", "media": mid})
            return self.reply(422, {"error": "outside_trip", "message": "taken outside every trip"})
        with lock:
            m = media.get(mid)
            if m is None:
                m = {"id": mid, "rider": rid, "kind": body["kind"], "taken_at": body["taken_at"],
                     "lat": body.get("lat"), "lon": body.get("lon"), "spec": {}, "data": {}, "done": {},
                     "sha_resets": 0}
                for v in ("preview", "original"):
                    if v in body:
                        m["spec"][v] = body[v]
                        m["data"][v] = bytearray()
                        m["done"][v] = False
                media[mid] = m
                first = True
            else:
                first = False
                if m["rider"] != rid:
                    return self.error(409, "spec_conflict", "id used by someone else")
                for v in ("preview", "original"):
                    if v in body:
                        if v in m["spec"] and m["spec"][v] != body[v]:
                            write_log({"method": "POST", "path": "/api/media", "status": 409, "media": mid,
                                       "violation": [f"{v} declared differently for the same id"]})
                            return self.reply(409, {"error": "spec_conflict", "message": f"{v} differs"})
                        if v not in m["spec"]:
                            m["spec"][v] = body[v]
                            m["data"][v] = bytearray()
                            m["done"][v] = False
            out = self.media_status(m)
        entry = {"method": "POST", "path": "/api/media", "status": 200, "media": mid, "first": first,
                 "kind": body["kind"], "taken_at": body["taken_at"], "lat": body.get("lat"), "lon": body.get("lon"),
                 "duration_ms": body.get("duration_ms"), "width": body.get("width"), "height": body.get("height"),
                 "file_name": body.get("file_name"), "declares": [v for v in ("preview", "original") if v in body],
                 "preview_spec": body.get("preview"), "original_spec": body.get("original")}
        if problems:
            entry["violation"] = problems
        write_log(entry)
        return self.reply(200, out)

    def media_target(self):
        u = urlparse(self.path)
        mt = MEDIA_PATH.match(u.path)
        if not mt:
            return None, None
        return mt.group(1), mt.group(2)

    def do_HEAD(self):
        rid = self.rider_for_token()
        mid, v = self.media_target()
        if not rid:
            return self.error(401, "unauthorized")
        with lock:
            m = media.get(mid or "")
            if not m or m["rider"] != rid or v not in m["spec"]:
                return self.reply(404, None)
            have = len(m["data"][v])
        write_log({"method": "HEAD", "path": self.path, "status": 200, "offset": have})
        return self.reply(200, None, {"Upload-Offset": str(have)})

    # ------------------------------------------------------------------ the rider's own details

    def me_update(self, rid, raw):
        try:
            body = json.loads(raw)
        except ValueError:
            return self.error(422, "invalid")
        problems = []
        if not isinstance(body, dict) or not body or set(body) - {"name", "color", "media_public"}:
            problems.append(f"bad RiderUpdate {body}")
            write_log({"method": "PATCH", "path": "/api/me", "status": 422, "body": body, "violation": problems})
            return self.reply(422, {"error": "invalid", "message": "bad update"})
        name = body.get("name")
        if name is not None:
            name = name.strip()
            if not name or len(name) > 32:
                write_log({"method": "PATCH", "path": "/api/me", "status": 422, "body": body})
                return self.reply(422, {"error": "invalid", "message": "Name is empty."})
        color = body.get("color")
        if color is not None and color not in PALETTE:
            write_log({"method": "PATCH", "path": "/api/me", "status": 422, "body": body})
            return self.reply(422, {"error": "invalid", "message": "Pick one of the group colors."})
        with lock:
            others = [r for i, r in riders.items() if i != rid]
            if name is not None and any(r["name"].lower() == name.lower() for r in others):
                write_log({"method": "PATCH", "path": "/api/me", "status": 409, "body": body, "error": "name_taken"})
                return self.reply(409, {"error": "name_taken", "message": "Someone already has that name."})
            if color is not None and any(r["color"] == color for r in others):
                write_log({"method": "PATCH", "path": "/api/me", "status": 409, "body": body, "error": "color_taken"})
                return self.reply(409, {"error": "color_taken", "message": "Someone already has that color."})
            r = riders[rid]
            if name is not None:
                r["name"] = name
            if color is not None:
                r["color"] = color
            if "media_public" in body:
                r["media_public"] = bool(body["media_public"])
            out = dict(r)
        write_log({"method": "PATCH", "path": "/api/me", "status": 200, "body": body, "rider": out})
        return self.reply(200, out)

    def do_PUT(self):
        raw = self.body()
        rid = self.rider_for_token()
        if not rid:
            return self.error(401, "unauthorized")
        u = urlparse(self.path)
        if u.path != "/api/me/avatar":
            return self.error(404, "not_found")
        ctype = self.headers.get("Content-Type", "")
        problems = []
        if ctype not in ("image/jpeg", "image/png", "image/webp"):
            problems.append(f"avatar sent as {ctype}")
        if not raw.startswith(b"\xff\xd8") and ctype == "image/jpeg":
            problems.append("avatar body is not a JPEG")
        if not raw:
            return self.error(422, "invalid", "Send a JPEG, PNG or WebP image.")
        with lock:
            version = avatars.get(rid, (b"", 0))[1] + 1
            avatars[rid] = (raw, version)
            riders[rid]["avatar_url"] = f"/api/avatars/{rid}.jpg?v={version}"
            out = dict(riders[rid])
        entry = {"method": "PUT", "path": u.path, "status": 200, "bytes": len(raw), "content_type": ctype}
        if problems:
            entry["violation"] = problems
        write_log(entry)
        return self.reply(200, out)

    def do_DELETE(self):
        rid = self.rider_for_token()
        if not rid:
            return self.error(401, "unauthorized")
        u = urlparse(self.path)
        if u.path != "/api/me/avatar":
            return self.error(404, "not_found")
        with lock:
            avatars.pop(rid, None)
            riders[rid]["avatar_url"] = None
        write_log({"method": "DELETE", "path": u.path, "status": 204})
        return self.reply(204)

    def do_PATCH(self):
        raw = self.body()
        rid = self.rider_for_token()
        if not rid:
            return self.error(401, "unauthorized")
        if urlparse(self.path).path == "/api/me":
            return self.me_update(rid, raw)
        mid, v = self.media_target()
        if not mid:
            return self.error(404, "not_found")
        if CHUNK_DELAY_S:
            time.sleep(CHUNK_DELAY_S)
        header = self.headers.get("Upload-Offset", "")
        if not header.isdigit():
            return self.error(422, "invalid", "Upload-Offset header is required")
        offset = int(header)
        problems = []
        with lock:
            m = media.get(mid)
            if not m or m["rider"] != rid or v not in m["spec"]:
                write_log({"method": "PATCH", "path": self.path, "status": 404, "media": mid, "variant": v})
                return self.reply(404, {"error": "not_found", "message": "not declared"})
            have = len(m["data"][v])
            spec = m["spec"][v]
            if v == "original" and not m["done"].get("preview"):
                problems.append("original sent before its preview was complete")
            if offset != have:
                write_log({"method": "PATCH", "path": self.path, "status": 409, "media": mid, "variant": v,
                           "offset": offset, "have": have})
                return self.reply(409, {"error": "offset_mismatch", "message": "offset"}, {"Upload-Offset": str(have)})
            if len(raw) > TUNABLES["max_chunk_bytes"]:
                write_log({"method": "PATCH", "path": self.path, "status": 413, "media": mid, "variant": v,
                           "len": len(raw), "violation": [f"chunk of {len(raw)} bytes over max_chunk_bytes"]})
                return self.reply(413, {"error": "too_large", "message": "chunk too large"})
            if have + len(raw) > spec["bytes"]:
                write_log({"method": "PATCH", "path": self.path, "status": 413, "media": mid, "variant": v,
                           "violation": ["chunk past the declared size"]})
                return self.reply(413, {"error": "too_large", "message": "past the declared size"})
            m["data"][v].extend(raw)
            have = len(m["data"][v])
            status = 200
            if have == spec["bytes"] and not m["done"][v]:
                if hashlib.sha256(bytes(m["data"][v])).hexdigest() != spec["sha256"]:
                    m["data"][v] = bytearray()
                    m["sha_resets"] += 1
                    write_log({"method": "PATCH", "path": self.path, "status": 422, "media": mid, "variant": v,
                               "error": "checksum_mismatch"})
                    return self.reply(422, {"error": "checksum_mismatch", "message": "start again"}, {"Upload-Offset": "0"})
                m["done"][v] = True
            out = self.media_status(m)
            complete = m["done"][v]
        entry = {"method": "PATCH", "path": self.path, "status": status, "media": mid, "variant": v,
                 "offset": offset, "len": len(raw), "have": have, "complete": complete}
        if problems:
            entry["violation"] = problems
        write_log(entry)
        return self.reply(200, out, {"Upload-Offset": str(have)})


def main():
    global log_file
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--log", default=None)
    ap.add_argument("--max-chunk", type=int, default=None, help="max_chunk_bytes to hand out (default 8 MiB)")
    ap.add_argument("--chunk-delay", type=float, default=0.0, help="seconds to wait on each media chunk")
    ap.add_argument("--seed-rider", action="append", default=[],
                    help='another rider already in the group, "Name|#color" (repeat for more)')
    ap.add_argument("--status-url", default=None,
                    help='Test Peak\'s status page (default: the made-up one served here; "none" leaves it unset)')
    args = ap.parse_args()
    global STATUS_URL
    if args.status_url is None:
        STATUS_URL = f"http://{args.host}:{args.port}/test/status-page"
    elif args.status_url != "none":
        STATUS_URL = args.status_url
    for seed in args.seed_rider:
        name, color = seed.split("|")
        sid = str(uuid.uuid4())
        riders[sid] = {"id": sid, "name": name, "color": color, "avatar_url": None, "media_public": True}
    global CHUNK_DELAY_S
    CHUNK_DELAY_S = args.chunk_delay
    if args.max_chunk:
        TUNABLES["max_chunk_bytes"] = args.max_chunk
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
