#!/usr/bin/env python3
"""Fake Corduroy server for testing the Android app.

It speaks the tracker side of schema/openapi.yaml (0.3.0): join, config, live
pings, point batches and events, plus resumable media uploads and push
targets. It keeps everything in memory (media bytes go to a temp folder that is
deleted on exit) and uses only the Python 3 standard library.

    python3 android/tools/fake_server.py [--config PATH] [--port N]

The config is fake-config.json next to this file unless --config says
otherwise. The server binds 0.0.0.0.

    GET  /               test page: riders, last ping, WebView bridge check
    GET  /debug/state    JSON for test assertions
    POST /debug/reset    clear pings, points, events, batches, media, push
    GET  /status-page    a resort status page carrying FR.TerrainStatusFeed (the test fixtures);
                         the first resort's status_url points here
    POST /debug/release?path=APK&code=N&name=X
                         serve that APK as the newest app (GET /api/app/android,
                         GET /corduroy.apk); no path = no app (404)
                         targets and injected failures (riders and their
                         tokens stay)
    POST /debug/fail?path=/api/points/batch&count=2&status=503
                         the next N requests to that path answer with that
                         status (count=0 removes the rule)
"""

import argparse
import gzip
import hashlib
import html
import json
import math
import os
import re
import secrets
import shutil
import signal
import sys
import tempfile
import threading
import time
import traceback
import uuid
from collections import Counter, deque
from datetime import datetime, timedelta
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from zoneinfo import ZoneInfo

VERSION = "0.3.0"
PACKAGE_VERSION = "test-1"
MAX_BODY = 100 * 1024 * 1024  # the proxy limit from the project notes
DEFAULT_MAX_CHUNK = 8 * 1024 * 1024  # max_chunk_bytes when the config has no usable one
STATES = ("riding", "paused", "stopped", "waiting")  # waiting: contract 0.8.0
REASONS = ("boundary", "day_over", "user", "low_battery")
FAULTS = ("location_off", "no_permission", "approximate_location", "background_restricted",
          "restart_blocked", "app_closed")
PLATFORMS = ("android", "ios", "web")
MEDIA_KINDS = ("photo", "video")
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
COLOR_RE = re.compile(r"#[0-9a-f]{6}")
HHMM_RE = re.compile(r"([01][0-9]|2[0-3]):[0-5][0-9]")
SHA256_RE = re.compile(r"[0-9a-f]{64}")
# type/subtype with optional parameters, printable ASCII only (it goes into a Content-Type header)
MIME_RE = re.compile(r"[\w.+-]+/[\w.+-]+(?:[ ]*;[\x20-\x7e]*)?", re.ASCII)
MEDIA_FILE_RE = re.compile(r"/api/media/([^/]+)/([^/]+)")
MEDIA_ID_IN_PATH = re.compile(r"(?<=/api/media/)([0-9a-fA-F]{8})(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
ERROR_FOR_STATUS = {
    401: "unauthorized", 403: "forbidden", 404: "not_found",
    413: "too_large", 422: "invalid", 429: "rate_limited",
}
TUNABLE_KEYS = (
    "fix_interval_ms", "pause_after_still_s", "outside_stop_s", "outside_min_accuracy_m",
    "day_over_after_min", "live_interval_s", "stale_after_s", "battery_low_pct",
    "battery_low_fix_interval_ms", "battery_stop_pct", "jump_min_airtime_ms",
    "batch_max_points", "max_chunk_bytes",
)

S = None  # the State, built in main()
LOG_LOCK = threading.Lock()


# ---------------------------------------------------------------- helpers

def log(line):
    with LOG_LOCK:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def now_ms():
    return int(time.time() * 1000)


def is_int(v):
    """JSON Schema integer: 5 and 5.0 pass, true and 5.5 do not."""
    if isinstance(v, bool):
        return False
    return isinstance(v, int) or (isinstance(v, float) and math.isfinite(v) and v.is_integer())


def is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def is_time(v):
    return is_int(v) and v >= 0


def norm_uuid(v):
    """Lowercase canonical UUID, or None."""
    return v.lower() if isinstance(v, str) and UUID_RE.fullmatch(v) else None


def no_constant(name):
    raise ValueError(name)  # json.loads would otherwise accept NaN and Infinity


def jr(obj, status=200, headers=None, indent=None):
    """A JSON response: (status, content type, body bytes, extra headers)."""
    body = json.dumps(obj, separators=None if indent else (",", ":"), indent=indent)
    return status, "application/json", body.encode("utf-8"), headers or {}


def no_content():
    return 204, "", b"", {}


class ApiError(Exception):
    """Becomes an Error body. `note` goes to the log, `close` drops the connection."""

    def __init__(self, status, code, message, details=None, headers=None, note="", close=False):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message
        self.details, self.headers, self.note, self.close = details, headers or {}, note, close


def invalid(details, message="body failed validation"):
    return ApiError(422, "invalid", message, details)


def error_response(e):
    body = {"error": e.code, "message": e.message}
    if e.details:
        body["details"] = e.details
    return jr(body, e.status, e.headers)


def bearer_token(headers):
    scheme, _, value = (headers.get("Authorization") or "").partition(" ")
    return value.strip() or None if scheme.lower() == "bearer" else None


def short_path(path):
    """A request path for the log: a media id is cut to its first 8 characters."""
    return MEDIA_ID_IN_PATH.sub(r"\1", path)


# ---------------------------------------------------------------- config + state

def load_config(path):
    def need(ok, what):
        if not ok:
            raise ValueError(f"{what} is missing or wrong")

    try:
        with open(path, encoding="utf-8") as f:
            cfg = json.load(f)
        need(is_int(cfg["port"]) and 0 < cfg["port"] < 65536, "port")
        need(isinstance(cfg["group_code"], str) and cfg["group_code"].strip(), "group_code")
        need(isinstance(cfg["group_name"], str), "group_name")
        need(isinstance(cfg["palette"], list) and cfg["palette"]
             and all(isinstance(c, str) and COLOR_RE.fullmatch(c.lower()) for c in cfg["palette"]), "palette")
        r = cfg["resort"]
        need(isinstance(r["name"], str) and isinstance(r["lifts_close"], str)
             and HHMM_RE.fullmatch(r["lifts_close"]) and is_num(r["buffer_m"]) and r["buffer_m"] >= 0, "resort")
        ZoneInfo(r["timezone"])
        need(is_int(cfg["trip"]["start_offset_days"]) and is_int(cfg["trip"]["end_offset_days"]), "trip")
        need(cfg["boundary"]["type"] in ("Polygon", "MultiPolygon")
             and isinstance(cfg["boundary"]["coordinates"], list), "boundary")
        need(isinstance(cfg["tunables"], dict), "tunables")
    except (OSError, ValueError, KeyError, TypeError) as e:
        sys.exit(f"fake_server: bad config {path}: {type(e).__name__}: {e}")
    missing = [k for k in TUNABLE_KEYS if k not in cfg["tunables"]]
    if missing:
        print(f"fake_server: warning: tunables lack {', '.join(missing)} (sent as they are)", file=sys.stderr)
    return cfg


class State:
    """All server state. Handlers run under `lock`, so none of this needs its own."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.lock = threading.RLock()
        self.tz = ZoneInfo(cfg["resort"]["timezone"])
        today = datetime.now(self.tz).date()
        self.trip_start = today + timedelta(days=int(cfg["trip"]["start_offset_days"]))
        self.trip_end = today + timedelta(days=int(cfg["trip"]["end_offset_days"]))
        # Ids derived from the config: the same for the whole run and across restarts.
        def make_id(kind, name):
            return str(uuid.uuid5(uuid.NAMESPACE_URL, f"corduroy-fake/{kind}/{name}"))
        resort = cfg["resort"]
        self.group_id = make_id("group", cfg["group_code"])
        self.trip_id = make_id("trip", cfg["group_code"] + "/" + resort["name"])
        self.resort = {
            "id": make_id("resort", resort["name"]),
            "name": resort["name"],
            "timezone": resort["timezone"],
            "lifts_close": resort["lifts_close"],
            "buffer_m": resort["buffer_m"],
            "package_version": PACKAGE_VERSION,
        }
        # Contract 0.5: every resort with a map goes to the tracker; START picks the one it is in.
        self.resorts = [{"resort": self.resort, "boundary": cfg["boundary"]}]
        for extra in cfg.get("extra_resorts", []):
            self.resorts.append({
                "resort": {
                    "id": make_id("resort", extra["name"]),
                    "name": extra["name"],
                    "timezone": extra["timezone"],
                    "lifts_close": extra["lifts_close"],
                    "buffer_m": extra["buffer_m"],
                    "package_version": PACKAGE_VERSION,
                },
                "boundary": extra["boundary"],
            })
        self.code_key = cfg["group_code"].strip().casefold()
        self.palette = [c.lower() for c in cfg["palette"]]
        self.riders = {}   # rider id -> Rider body, in join order
        self.devices = {}  # device id -> {device_id, token, rider_id, platform, device_name}
        self.tokens = {}   # token -> device
        self.media_root = None  # temp folder for media bytes, made when the first item arrives
        self.clear()

    def clear(self):
        """Everything /debug/reset drops. Riders, devices and tokens stay."""
        self.pings = deque(maxlen=500)  # last 500 live pings, oldest first
        self.ping_total = 0             # every ping accepted since the last reset
        self.last_ping = {}             # rider id -> latest ping
        self.points = {}                # (rider id, t) -> stored point
        self.recent_points = deque(maxlen=20)
        self.point_sources = Counter()  # "live" / "batch" -> stored points
        self.rider_points = Counter()
        self.events = {}                # (rider id, event id) -> Event
        self.batches = {}               # (rider id, batch id) -> first result
        self.batch_requests = 0         # every batch request, repeats included
        self.batch_log = deque(maxlen=5)
        self.failures = {}              # path -> {"count": n, "status": s}
        self.media = {}                 # media id -> item (see h_media_create), in registration order
        self.push_targets = {}          # device id -> stored PushTarget
        self.resort_status = []         # every POST /api/resorts/{id}/status, oldest first
        self.drop_media_files()

    def media_path(self, media_id, variant):
        """Where one variant's bytes live. The temp folder is made on first use."""
        if self.media_root is None:
            self.media_root = tempfile.mkdtemp(prefix="corduroy-fake-media-")
        return os.path.join(self.media_root, f"{media_id}.{variant}")

    def drop_media_files(self):
        if self.media_root is not None:
            shutil.rmtree(self.media_root, ignore_errors=True)
            self.media_root = None

    def in_trip(self, t_ms):
        """True when t_ms is on a local date from the trip's start to its end, both included."""
        try:
            day = datetime.fromtimestamp(t_ms / 1000, self.tz).date()
        except (OverflowError, OSError, ValueError):  # a year this platform cannot hold
            return False
        return self.trip_start <= day <= self.trip_end

    def trip(self):
        today = datetime.now(self.tz).date()
        status = "past" if today > self.trip_end or today < self.trip_start else "current"
        return {
            "id": self.trip_id, "group_id": self.group_id, "resort": self.resort,
            "start_date": self.trip_start.isoformat(), "end_date": self.trip_end.isoformat(),
            "status": status,
        }

    def group(self):
        return {"id": self.group_id, "name": self.cfg["group_name"], "riders": list(self.riders.values())}

    def store_point(self, rider_id, point, source):
        """True when stored, False when this rider already has a point at that t."""
        key = (rider_id, point["t"])
        if key in self.points:
            return False
        rec = {"rider_id": rider_id, "source": source, **point}
        self.points[key] = rec
        self.recent_points.append(rec)
        self.point_sources[source] += 1
        self.rider_points[rider_id] += 1
        return True


class Variant:
    """One file of a media item, preview or original: the size and sha256 it was declared with,
    the bytes held so far (on disk, with a running sha256) and whether it is complete."""

    def __init__(self, path, spec):
        self.path = path
        self.bytes, self.mime, self.sha256 = spec["bytes"], spec["mime"], spec["sha256"]
        self.reset()

    def reset(self):
        """Back to offset 0 with an empty file."""
        self.offset, self.complete, self.digest = 0, False, hashlib.sha256()
        with open(self.path, "wb"):
            pass

    def append(self, data):
        with open(self.path, "ab") as f:
            f.write(data)
        self.digest.update(data)
        self.offset += len(data)

    def status(self):
        """A VariantStatus."""
        return {"offset": self.offset, "bytes": self.bytes, "complete": self.complete}


class Req:
    """What a route handler sees."""

    def __init__(self, method, path, query, headers, body):
        self.method, self.path, self.query, self.headers, self.body = method, path, query, headers, body
        self.args = ()   # the groups of a path pattern, such as the media id and variant
        self.dev = None  # the calling device, for token routes and after a join
        self.who = ""    # that rider's name, for the log
        self.log = ""    # extra words for the log line

    def set_dev(self, dev):
        self.dev = dev
        self.who = S.riders[dev["rider_id"]]["name"]

    def q(self, name):
        values = self.query.get(name)
        return values[0] if values else None

    def json_object(self):
        try:
            obj = json.loads(self.body.decode("utf-8"), parse_constant=no_constant)
        except (ValueError, RecursionError):  # also covers UnicodeDecodeError
            raise invalid({"body": "not valid JSON"}, "body is not valid JSON")
        if not isinstance(obj, dict):
            raise invalid({"body": "must be a JSON object"}, "body must be a JSON object")
        return obj


# ---------------------------------------------------------------- validation

def parse_point(obj, prefix=""):
    """Validate a Point. Returns (clean point or None, details)."""
    if not isinstance(obj, dict):
        return None, {(prefix.rstrip(".") or "point"): "must be an object"}
    d = {}
    if not is_time(obj.get("t")):
        d[prefix + "t"] = "required integer >= 0, UTC milliseconds"
    if not (is_num(obj.get("lat")) and -90 <= obj["lat"] <= 90):
        d[prefix + "lat"] = "required number from -90 to 90"
    if not (is_num(obj.get("lon")) and -180 <= obj["lon"] <= 180):
        d[prefix + "lon"] = "required number from -180 to 180"
    for key, ok, rule in (
        ("alt", lambda v: True, "must be a number"),
        ("p", lambda v: v > 0, "must be a number > 0"),
        ("spd", lambda v: v >= 0, "must be a number >= 0"),
        ("acc", lambda v: v >= 0, "must be a number >= 0"),
    ):
        if key in obj and not (is_num(obj[key]) and ok(obj[key])):
            d[prefix + key] = rule + " (omit it when unknown)"
    if d:
        return None, d
    point = {"t": int(obj["t"]), "lat": obj["lat"], "lon": obj["lon"]}
    for key in ("alt", "p", "spd", "acc"):
        if key in obj:
            point[key] = obj[key]
    return point, {}


def parse_point_line(raw):
    try:
        obj = json.loads(raw.decode("utf-8"), parse_constant=no_constant)
    except (ValueError, RecursionError):
        return None
    return parse_point(obj)[0]


def parse_event(obj, rider_id):
    """Validate an EventIn. Returns the stored Event, or None when it is invalid."""
    if not isinstance(obj, dict):
        return None
    event_id = norm_uuid(obj.get("id"))
    kind = obj.get("type")
    if event_id is None or not is_time(obj.get("t")) or kind not in ("jump", "state"):
        return None
    ev = {"id": event_id, "rider_id": rider_id, "t": int(obj["t"]), "type": kind}
    if "resort_id" in obj:
        if norm_uuid(obj.get("resort_id")) is None:
            return None
        ev["resort_id"] = obj["resort_id"]
    if kind == "jump":
        if not (is_int(obj.get("airtime_ms")) and obj["airtime_ms"] >= 0):
            return None
        ev["airtime_ms"] = int(obj["airtime_ms"])
    else:
        if obj.get("state") not in STATES:
            return None
        ev["state"] = obj["state"]
        if "reason" in obj:
            if obj["reason"] not in REASONS:
                return None
            ev["reason"] = obj["reason"]
        if "low_power" in obj:
            if not isinstance(obj["low_power"], bool):
                return None
            ev["low_power"] = obj["low_power"]
        if "fault" in obj:
            if obj["fault"] not in FAULTS:
                return None
            ev["fault"] = obj["fault"]
    return ev


def parse_variant_spec(obj, prefix):
    """Validate a VariantSpec. Returns (clean spec or None, details)."""
    if not isinstance(obj, dict):
        return None, {prefix.rstrip("."): "must be an object with bytes, mime and sha256"}
    d = {}
    if not (is_int(obj.get("bytes")) and obj["bytes"] >= 1):
        d[prefix + "bytes"] = "required integer >= 1"
    if not (isinstance(obj.get("mime"), str) and MIME_RE.fullmatch(obj["mime"])):
        d[prefix + "mime"] = "required MIME type such as image/jpeg"
    if not (isinstance(obj.get("sha256"), str) and SHA256_RE.fullmatch(obj["sha256"])):
        d[prefix + "sha256"] = "required, 64 lowercase hex characters"
    if d:
        return None, d
    return {"bytes": int(obj["bytes"]), "mime": obj["mime"], "sha256": obj["sha256"]}, {}


def parse_push_target(obj):
    """Validate a PushTarget. Returns (clean target or None, details)."""
    kind = obj.get("kind")
    d = {}
    if kind == "fcm":
        if not (isinstance(obj.get("token"), str) and obj["token"].strip()):
            d["token"] = "required non-empty string when kind is fcm"
    elif kind == "webpush":
        sub = obj.get("subscription")
        if not isinstance(sub, dict):
            d["subscription"] = "required object when kind is webpush"
        else:
            endpoint = sub.get("endpoint")
            try:
                ok = isinstance(endpoint, str) and all(urlsplit(endpoint)[:2])  # scheme and host
            except ValueError:
                ok = False
            if not ok:
                d["subscription.endpoint"] = "required URL"
            keys = sub.get("keys")
            for name in ("p256dh", "auth"):
                if not (isinstance(keys, dict) and isinstance(keys.get(name), str) and keys[name].strip()):
                    d["subscription.keys." + name] = "required non-empty string"
    else:
        d["kind"] = "required: fcm or webpush"
    if d:
        return None, d
    if kind == "fcm":
        return {"kind": kind, "token": obj["token"]}, {}
    return {"kind": kind, "subscription": obj["subscription"]}, {}


def check_code(code):
    if not isinstance(code, str) or code.strip().casefold() != S.code_key:
        raise ApiError(403, "bad_code", "wrong group code")


# ---------------------------------------------------------------- handlers

def h_health(req):
    return jr({"ok": True, "version": VERSION})


def h_group_riders(req):
    check_code(req.q("code"))
    holder = {r["color"]: r["id"] for r in S.riders.values()}
    return jr({
        "group": S.group(),
        "palette": [{"color": c, "taken_by": holder.get(c)} for c in S.palette],
    })


def join_response(dev):
    return jr({
        "token": dev["token"],
        "rider": S.riders[dev["rider_id"]],
        "device_id": dev["device_id"],
        "group": S.group(),
    })


def h_join(req):
    b = req.json_object()
    if not isinstance(b.get("code"), str):
        raise invalid({"code": "required string"})
    check_code(b["code"])
    d = {}
    platform = b.get("platform")
    if platform not in PLATFORMS:
        d["platform"] = "required: android, ios or web"
    device_id = norm_uuid(b.get("device_id"))
    if device_id is None:
        d["device_id"] = "required UUID"
    device_name = b.get("device_name")
    if "device_name" in b and not (isinstance(device_name, str) and len(device_name) <= 64):
        d["device_name"] = "must be a string of at most 64 characters"
    existing = "rider_id" in b
    name = color = rider_id = None
    if existing:
        rider_id = norm_uuid(b["rider_id"])
        if "name" in b or "color" in b:
            d["rider_id"] = "send rider_id alone, or name and color, not both"
        elif rider_id is None:
            d["rider_id"] = "must be a UUID"
    else:
        name, color = b.get("name"), b.get("color")
        if not (isinstance(name, str) and 1 <= len(name.strip()) <= 32):
            d["name"] = "required string, 1 to 32 characters (or send rider_id)"
        if not (isinstance(color, str) and COLOR_RE.fullmatch(color)):
            d["color"] = "required lowercase hex color like #e6194b (or send rider_id)"
        elif color not in S.palette:
            d["color"] = "not one of the group's palette colors"
    if d:
        raise invalid(d)

    dev = S.devices.get(device_id)
    if dev:  # a retry from the same device: same rider, same token
        req.set_dev(dev)
        req.log = "same device again"
        return join_response(dev)

    if existing:
        if rider_id not in S.riders:
            raise invalid({"rider_id": "no such rider"})
        rider = S.riders[rider_id]
        req.log = "new device for existing rider"
    else:
        name = name.strip()
        if any(r["name"].casefold() == name.casefold() for r in S.riders.values()):
            raise ApiError(409, "name_taken", "another rider already has that name")
        if any(r["color"] == color for r in S.riders.values()):
            raise ApiError(409, "color_taken", "another rider already has that color")
        rider = {"id": str(uuid.uuid4()), "name": name, "color": color, "avatar_url": None, "media_public": False}
        S.riders[rider["id"]] = rider
        req.log = "new rider"
    dev = {
        "device_id": device_id, "token": secrets.token_urlsafe(32), "rider_id": rider["id"],
        "platform": platform, "device_name": device_name,
    }
    S.devices[device_id] = dev
    S.tokens[dev["token"]] = dev
    req.set_dev(dev)
    return join_response(dev)


def h_me(req):
    return jr({
        "rider": S.riders[req.dev["rider_id"]],
        "device_id": req.dev["device_id"],
        "platform": req.dev["platform"],
        "group": S.group(),
    })


def with_status_url(req):
    """S.resorts, the first one with a status_url on this server (contract 0.7.0) as the caller reaches it."""
    host = req.headers.get("Host") or "127.0.0.1:7490"
    return [dict(r, resort=dict(r["resort"], status_url=f"http://{host}/status-page")) if i == 0 else r
            for i, r in enumerate(S.resorts)]


def h_config(req):
    # Contract 0.5.1: every resort with its boundary; `trip` only informational (the trip ridden today).
    out = {"rider_id": req.dev["rider_id"], "server_time": now_ms(), "resorts": with_status_url(req)}
    trip = S.trip()
    if trip["status"] == "current":
        out["trip"] = dict(trip, days=[datetime.now(S.tz).date().isoformat()])
    out["tunables"] = S.cfg["tunables"]
    return jr(out)


def h_live(req):
    b = req.json_object()
    req.log = (f"state={str(b.get('state'))[:12]} fix={'yes' if 'fix' in b else 'no'}"
               + (f" fault={str(b['fault'])[:24]}" if "fault" in b else ""))
    d = {}
    if not is_time(b.get("t")):
        d["t"] = "required integer >= 0, UTC milliseconds"
    if not (is_int(b.get("batt")) and 0 <= b["batt"] <= 100):
        d["batt"] = "required integer from 0 to 100"
    state = b.get("state")
    if state not in STATES:
        d["state"] = "required: riding, paused, stopped or waiting"
    if state == "waiting":  # contract 0.8.0: no fix and no resort while waiting
        if "fix" in b:
            d["fix"] = "never sent while waiting"
        if "resort_id" in b:
            d["resort_id"] = "never sent while waiting"
    if "reason" in b:
        if state != "stopped":
            d["reason"] = "only allowed when state is stopped"
        elif b["reason"] not in REASONS:
            d["reason"] = "must be boundary, day_over, user or low_battery"
    if "low_power" in b and not isinstance(b["low_power"], bool):
        d["low_power"] = "must be a boolean"
    if "fault" in b and b["fault"] not in FAULTS:
        d["fault"] = "must be one of " + ", ".join(FAULTS)
    fix = None
    if "fix" in b:
        fix, fix_problems = parse_point(b["fix"], "fix.")
        d.update(fix_problems)
    elif state == "riding":
        d["fix"] = "required while state is riding"
    if d:
        raise invalid(d)
    rider_id = req.dev["rider_id"]
    ping = {"rider_id": rider_id, "received_at": now_ms(), "t": int(b["t"]), "batt": int(b["batt"]), "state": state}
    for key in ("reason", "low_power", "fault", "resort_id"):
        if key in b:
            ping[key] = b[key]
    if fix:
        ping["fix"] = fix
        S.store_point(rider_id, fix, "live")  # a later batch repeating it counts as a duplicate
    S.pings.append(ping)
    S.ping_total += 1
    S.last_ping[rider_id] = ping
    return no_content()


def h_batch(req):
    batch_id = norm_uuid(req.headers.get("X-Batch-Id"))
    if batch_id is None:
        raise invalid({"X-Batch-Id": "required UUID header"})
    if (req.headers.get("Content-Encoding") or "").strip().lower() != "gzip":
        raise invalid({"Content-Encoding": "must be gzip"})
    try:
        if not req.body:
            raise ValueError("empty body")
        text = gzip.decompress(req.body)
    except Exception:
        raise invalid({"body": "not a gzip stream"}, "body is not gzip")
    lines = [ln for ln in text.splitlines() if ln.strip()]
    rider_id = req.dev["rider_id"]
    result = {"accepted": 0, "duplicates": 0, "dropped": 0, "rejected": 0}
    key = (rider_id, batch_id)
    repeat = key in S.batches
    if repeat:  # same X-Batch-Id again: store nothing, every line is a duplicate
        result["duplicates"] = len(lines)
    else:
        for ln in lines:
            point = parse_point_line(ln)
            if point is None:
                result["rejected"] += 1
            elif S.store_point(rider_id, point, "batch"):
                result["accepted"] += 1
            else:
                result["duplicates"] += 1
        S.batches[key] = dict(result)
    S.batch_requests += 1
    S.batch_log.append({
        "batch_id": batch_id, "rider_id": rider_id, "received_at": now_ms(),
        "repeat": repeat, "lines": len(lines), **result,
    })
    req.log = (f"lines={len(lines)} accepted={result['accepted']} duplicates={result['duplicates']} "
               f"rejected={result['rejected']}" + (" repeat" if repeat else ""))
    return jr(result)


def h_events(req):
    b = req.json_object()
    events = b.get("events")
    if not (isinstance(events, list) and 1 <= len(events) <= 1000):
        raise invalid({"events": "required array of 1 to 1000 events"})
    rider_id = req.dev["rider_id"]
    result = {"accepted": 0, "duplicates": 0, "dropped": 0, "rejected": 0}
    for raw in events:
        ev = parse_event(raw, rider_id)
        if ev is None:
            result["rejected"] += 1
        elif (rider_id, ev["id"]) in S.events:
            result["duplicates"] += 1
        else:
            S.events[(rider_id, ev["id"])] = ev
            result["accepted"] += 1
    req.log = f"accepted={result['accepted']} duplicates={result['duplicates']} rejected={result['rejected']}"
    return jr(result)


def max_chunk_bytes():
    value = S.cfg["tunables"].get("max_chunk_bytes")
    return int(value) if is_int(value) and value > 0 else DEFAULT_MAX_CHUNK


def media_json(item):
    """A Media. A URL stays null until that variant is complete."""
    def url(name):
        v = item["variants"].get(name)
        return f"/api/media/{item['id']}/{name}" if v and v.complete else None

    return {
        "id": item["id"], "rider_id": item["rider_id"], "trip_id": S.trip_id, "kind": item["kind"],
        "taken_at": item["taken_at"], "lat": item["lat"], "lon": item["lon"],
        "position_source": item["position_source"], "duration_ms": item["duration_ms"],
        "width": item["width"], "height": item["height"], "file_name": item["file_name"],
        "public": item["public"], "preview_url": url("preview"), "original_url": url("original"),
    }


def media_upload(item):
    """A MediaUpload: the item plus how much of each declared variant the server holds."""
    out = {"media": media_json(item)}
    for name, v in item["variants"].items():  # preview first, the original once it is declared
        out[name] = v.status()
    return out


def h_media_create(req):
    b = req.json_object()
    req.log = f"id={str(b.get('id'))[:8]} kind={str(b.get('kind'))[:5]}"
    d = {}
    media_id = norm_uuid(b.get("id"))
    if media_id is None:
        d["id"] = "required UUID"
    if b.get("kind") not in MEDIA_KINDS:
        d["kind"] = "required: photo or video"
    if not is_time(b.get("taken_at")):
        d["taken_at"] = "required integer >= 0, UTC milliseconds"
    specs = {}  # variant name -> clean VariantSpec, preview first
    for name in ("preview", "original"):
        if name in b:
            specs[name], problems = parse_variant_spec(b[name], name + ".")
            d.update(problems)
        elif name == "preview":
            d["preview"] = "required object with bytes, mime and sha256"
    for key, low, high in (("lat", -90, 90), ("lon", -180, 180)):
        if key in b and not (is_num(b[key]) and low <= b[key] <= high):
            d[key] = f"must be a number from {low} to {high} (omit it when unknown)"
    if ("lat" in b) != ("lon" in b):
        d["lon" if "lat" in b else "lat"] = "lat and lon go together: send both or neither"
    for key in ("duration_ms", "width", "height"):
        if key in b and not (is_int(b[key]) and b[key] >= 0):
            d[key] = "must be an integer >= 0 (omit it when unknown)"
    if "file_name" in b and not isinstance(b["file_name"], str):
        d["file_name"] = "must be a string (omit it when unknown)"
    if "public" in b and not isinstance(b["public"], bool):
        d["public"] = "must be a boolean (omit it to follow the rider's media_public)"
    if d:
        raise invalid(d)

    rider = S.riders[req.dev["rider_id"]]
    item = S.media.get(media_id)
    repeat, added = item is not None, False
    if repeat:  # same id again: the stored record answers, and a variant not declared before may be added
        if item["rider_id"] != rider["id"]:
            raise ApiError(403, "forbidden", "that media id belongs to another rider")
        conflicts = {}
        for name, spec in specs.items():
            held = item["variants"].get(name)
            differs = [k for k in ("bytes", "mime", "sha256") if held and spec[k] != getattr(held, k)]
            if differs:
                conflicts[name] = "declared differently before: " + ", ".join(differs)
        if conflicts:
            raise ApiError(409, "spec_conflict", "a variant was declared differently before", conflicts)
        for name, spec in specs.items():
            if name not in item["variants"]:
                item["variants"][name] = Variant(S.media_path(media_id, name), spec)
                added = True
    else:
        taken_at = int(b["taken_at"])
        if not S.in_trip(taken_at):
            raise ApiError(422, "outside_trip",
                           f"taken_at is outside the trip ({S.trip_start} to {S.trip_end}, {S.resort['timezone']})",
                           note=f"(taken_at {taken_at}, trip {S.trip_start} to {S.trip_end})")
        item = {
            "id": media_id, "rider_id": rider["id"], "kind": b["kind"], "taken_at": taken_at,
            "lat": b.get("lat"), "lon": b.get("lon"), "position_source": "exif" if "lat" in b else "none",
            "file_name": b.get("file_name"),
            "public": b["public"] if "public" in b else rider["media_public"],
            "variants": {name: Variant(S.media_path(media_id, name), spec) for name, spec in specs.items()},
        }
        for key in ("duration_ms", "width", "height"):
            item[key] = int(b[key]) if key in b else None
        S.media[media_id] = item
    v = item["variants"]
    req.log = (f"id={media_id[:8]} kind={item['kind']} preview={v['preview'].offset}/{v['preview'].bytes}"
               + (f" original={v['original'].offset}/{v['original'].bytes}" if "original" in v else "")
               + (" repeat" if repeat else "") + (" original added" if added else ""))
    return jr(media_upload(item))


def find_variant(req):
    """(item, Variant) that /api/media/{id}/{variant} names. 404 when there is no such media or the
    variant was not declared."""
    media_id = norm_uuid(req.args[0])
    item = S.media.get(media_id) if media_id else None
    variant = item["variants"].get(req.args[1]) if item else None
    if variant is None:
        raise ApiError(404, "not_found", "no such media, or that variant is not declared")
    return item, variant


def offset_log(v):
    return f"offset={v.offset}/{v.bytes}" + (" complete" if v.complete else "")


def h_media_head(req):
    _, v = find_variant(req)
    req.log = offset_log(v)
    return 200, "application/octet-stream", b"", {"Upload-Offset": str(v.offset)}


def h_media_patch(req):
    item, v = find_variant(req)
    if item["rider_id"] != req.dev["rider_id"]:
        raise ApiError(403, "forbidden", "only the rider who created this media can upload it")
    req.log = offset_log(v)
    raw = (req.headers.get("Upload-Offset") or "").strip()
    if not (raw.isascii() and raw.isdigit()):
        raise invalid({"Upload-Offset": "required integer >= 0, the bytes the client thinks the server holds"})
    offset, size = int(raw), len(req.body)
    if offset != v.offset:
        raise ApiError(409, "offset_mismatch", "Upload-Offset is not what the server holds",
                       headers={"Upload-Offset": str(v.offset)}, note=f"(client {offset}, server {v.offset})")
    limit = max_chunk_bytes()
    if size > limit:
        raise ApiError(413, "too_large", f"chunk is over max_chunk_bytes ({limit})",
                       note=f"({size} > max_chunk_bytes {limit})")
    if offset + size > v.bytes:
        raise ApiError(413, "too_large", "chunk goes past the declared size",
                       note=f"({offset} + {size} > {v.bytes})")
    if size:
        v.append(req.body)
    if v.offset == v.bytes:  # the chunk that reaches the declared size: check the whole file
        if v.digest.hexdigest() != v.sha256:
            v.reset()
            req.log = offset_log(v)
            raise ApiError(422, "checksum_mismatch",
                           "sha256 of the whole variant is not the declared one; start again at offset 0")
        v.complete = True
    req.log = offset_log(v)
    return jr(media_upload(item), headers={"Upload-Offset": str(v.offset)})


def h_media_file(req):
    _, v = find_variant(req)
    if not v.complete:
        raise ApiError(404, "not_found", "that variant is not complete yet")
    with open(v.path, "rb") as f:
        data = f.read()
    req.log = f"{len(data)} bytes"
    return 200, v.mime, data, {}


def h_push_set(req):
    target, problems = parse_push_target(req.json_object())
    if problems:
        raise invalid(problems)
    S.push_targets[req.dev["device_id"]] = target
    req.log = f"kind={target['kind']}"
    return no_content()


def h_push_clear(req):
    had = S.push_targets.pop(req.dev["device_id"], None)
    req.log = "cleared" if had else "had none"
    return no_content()


# ------------------------------------------------------------ profile (PATCH /api/me, avatar, group)

AVATARS = {}  # rider id -> (mime, bytes)


def h_me_patch(req):
    b = req.json_object()
    rider = S.riders[req.dev["rider_id"]]
    if not b or any(k not in ("name", "color", "media_public") for k in b):
        raise invalid({"body": "send name, color and/or media_public"})
    d = {}
    if "name" in b and not (isinstance(b["name"], str) and 1 <= len(b["name"].strip()) <= 32):
        d["name"] = "1 to 32 characters"
    if "color" in b and (not isinstance(b["color"], str) or b["color"] not in S.palette):
        d["color"] = "not one of the group's palette colors"
    if "media_public" in b and not isinstance(b["media_public"], bool):
        d["media_public"] = "must be a boolean"
    if d:
        raise invalid(d)
    others = [r for r in S.riders.values() if r["id"] != rider["id"]]
    if "name" in b and any(r["name"].casefold() == b["name"].strip().casefold() for r in others):
        raise ApiError(409, "name_taken", "another rider already has that name")
    if "color" in b and any(r["color"] == b["color"] for r in others):
        raise ApiError(409, "color_taken", "another rider already has that color")
    if "name" in b:
        rider["name"] = b["name"].strip()
    if "color" in b:
        rider["color"] = b["color"]
    if "media_public" in b:
        rider["media_public"] = b["media_public"]
    req.log = " ".join(f"{k}={b[k]}" for k in b)
    return jr(rider)


def h_avatar_put(req):
    ctype = (req.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    if ctype not in ("image/jpeg", "image/png", "image/webp"):
        raise invalid({"Content-Type": "image/jpeg, image/png or image/webp"})
    if not req.body:
        raise invalid({"body": "empty"})
    if len(req.body) > 10 * 1024 * 1024:
        raise ApiError(413, "too_large", "picture over 10 MB")
    rider = S.riders[req.dev["rider_id"]]
    AVATARS[rider["id"]] = (ctype, bytes(req.body))
    rider["avatar_url"] = f"/api/avatars/{rider['id']}?v={now_ms()}"
    req.log = f"{len(req.body)} bytes {ctype}"
    return jr(rider)


def h_avatar_delete(req):
    rider = S.riders[req.dev["rider_id"]]
    AVATARS.pop(rider["id"], None)
    rider["avatar_url"] = None
    return no_content()


STATUS_FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app", "src", "test", "resources", "status")


def h_resorts(req):
    return jr({"resorts": [r["resort"] for r in with_status_url(req)]})


def h_status_page(req):
    """A resort status page like the real ones: the feed set twice (numbers, then words), and a list to look at."""
    with open(os.path.join(STATUS_FIXTURES, "feed-numeric.json")) as f:
        numbers = json.load(f)
    with open(os.path.join(STATUS_FIXTURES, "feed-strings.json")) as f:
        words = json.load(f)
    rows = "".join(f"<li>{html.escape(t['Name'])}: {'open' if t['IsOpen'] else 'closed'}</li>"
                   for g in words["GroomingAreas"] for t in g["Trails"])
    page = ("<!doctype html><html><head><meta name=viewport content='width=device-width'><title>Terrain status</title></head>"
            "<body style='font-family:sans-serif'><h1>Terrain and lift status</h1><ul>" + rows + "</ul>"
            "<script>window.FR = window.FR || {}; FR.TerrainStatusFeed = " + json.dumps(numbers) + ";</script>"
            "<script type='module'>FR.TerrainStatusFeed = " + json.dumps(words) + ";</script></body></html>")
    return 200, "text/html; charset=utf-8", page.encode("utf-8"), {}


def h_resort_status(req):
    """POST /api/resorts/{id}/status: keep what the app read from the status page."""
    rid = req.args[0]
    if rid not in {r["resort"]["id"] for r in S.resorts}:
        raise ApiError(404, "not_found", "no such resort")
    b = req.json_object()
    d = {}
    if not is_time(b.get("source_time")):
        d["source_time"] = "required integer >= 0, UTC milliseconds"
    lifts, runs = b.get("lifts"), b.get("runs")
    if not isinstance(lifts, list) or len(lifts) > 500:
        d["lifts"] = "required array, at most 500"
    if not isinstance(runs, list) or len(runs) > 2000:
        d["runs"] = "required array, at most 2000"
    lift_ok = {"open", "closed", "hold", "scheduled", "unknown"}
    run_ok = {"green", "blue", "black", "double_black", "park", "unknown"}
    if isinstance(lifts, list) and any(not isinstance(x, dict) or not isinstance(x.get("name"), str) or x.get("status") not in lift_ok
                                       for x in lifts):
        d["lifts[]"] = "each needs name and status (open, closed, hold, scheduled, unknown)"
    if isinstance(runs, list) and any(not isinstance(x, dict) or not isinstance(x.get("name"), str) or not isinstance(x.get("open"), bool)
                                      or ("difficulty" in x and x["difficulty"] not in run_ok) for x in runs):
        d["runs[]"] = "each needs name and open; difficulty from the contract's list"
    if d:
        raise invalid(d)
    received = now_ms()
    S.resort_status.append({"resort_id": rid, "rider_id": req.dev["rider_id"], "source_time": b["source_time"],
                            "source_url": b.get("source_url"), "received_at": received, "lifts": len(lifts), "runs": len(runs),
                            "open_runs": sum(1 for x in runs if x["open"])})
    req.log = f"{len(lifts)} lifts, {len(runs)} runs"
    return jr({"resort_id": rid, "source_time": b["source_time"], "received_at": received, "shared_by": req.dev["rider_id"],
               "lifts": [dict(x, osm_ids=[]) for x in lifts], "runs": [dict(x, osm_ids=[]) for x in runs]})


RELEASE = {}  # the APK /api/app/android announces; set with POST /debug/release, kept across /debug/reset


def h_app_android(req):
    """GET /api/app/android: the newest Android app, or 404 like a server without one."""
    if not RELEASE:
        raise ApiError(404, "not_found", "no Android app on this server yet")
    req.log = f"{RELEASE['version_name']} ({RELEASE['version_code']})"
    return jr({k: RELEASE[k] for k in ("version_code", "version_name", "url", "bytes", "sha256")})


def h_apk(req):
    if not RELEASE:
        raise ApiError(404, "not_found", "no Android app on this server yet")
    with open(RELEASE["path"], "rb") as f:
        data = f.read()
    req.log = f"{len(data)} bytes"
    return 200, "application/vnd.android.package-archive", data, {}


def h_debug_release(req):
    path = req.q("path") or ""
    if not path:
        RELEASE.clear()
        return jr({"release": None})
    try:
        code = int(req.q("code") or "")
    except ValueError:
        raise invalid({"code": "must be an integer"})
    if not os.path.isfile(path):
        raise invalid({"path": "no such file"})
    with open(path, "rb") as f:
        data = f.read()
    RELEASE.clear()
    RELEASE.update(path=path, version_code=code, version_name=req.q("name") or str(code), url=f"/corduroy.apk?v={code}",
                   bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
    req.log = f"{RELEASE['version_name']} ({code}) {len(data)} bytes"
    return jr({"release": {k: v for k, v in RELEASE.items() if k != "path"}})


def h_avatar_file(req):
    rid = req.path.rsplit("/", 1)[-1]
    if rid not in AVATARS:
        raise ApiError(404, "not_found", "no picture")
    mime, data = AVATARS[rid]
    return 200, mime, data, {}


def h_group(req):
    return jr(S.group())


PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hesh test map</title>
<style>
body { font: 15px/1.35 system-ui, sans-serif; margin: 12px; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 4px 6px; border-bottom: 1px solid #ccc; }
.sw { display: inline-block; width: 12px; height: 12px; border-radius: 50%; margin-right: 6px; }
button { min-height: 44px; margin: 2px 2px 2px 0; font-size: 14px; }
p { margin: 4px 0; }
</style>
</head>
<body>
<h1 style="font-size:20px;margin:0 0 4px">Hesh test map</h1>
<p>@SUMMARY@</p>
<!-- What the Android app's bridge says (window.CorduroyApp) and what it pushes (window.Corduroy). -->
<p id="app">App bridge: checking</p>
<p id="token">Token: checking</p>
<p id="tracker">Tracker: none yet</p>
<p id="detail"></p>
<p id="info"></p>
<p id="error"></p>
<div>
<button onclick="joinAsTester()">Join as a tester</button>
<button onclick="call('start')">Start skiing</button>
<button onclick="call('stop')">Stop</button>
<button onclick="call('startAnyway')">Start anyway</button>
<button onclick="call('openSetup')">Finish setting up</button>
<button onclick="call('openLocationSettings')">Turn on location</button>
<button onclick="call('allowPhotos')">Allow photos</button>
<button onclick="toggleCell()">Photos over cell</button>
<button onclick="call('share', 'Watch us ski: ' + location.origin + '/')">Share the mountain</button>
<button onclick="call('installUpdate')">Install update</button>
<button onclick="call('signOut')">Sign out</button>
<button id="status" onclick="call('openStatus', '@RESORT_ID@')">Lift status</button>
</div>
<p><label>Test picture: <input id="pic" type="file" accept="image/*"></label> <span id="picked"></span></p>
<table>
<tr><th>Rider</th><th>State</th><th>Position</th><th>Battery</th><th>Last ping</th></tr>
@ROWS@
</table>
<script>
var app = window.CorduroyApp || null;
var pushes = 0;
function $(id) { return document.getElementById(id); }
function stored() { try { return localStorage.getItem("corduroy.token"); } catch (e) { return null; } }
function keep(t) { try { if (t) localStorage.setItem("corduroy.token", t); else localStorage.removeItem("corduroy.token"); } catch (e) {} }
function showToken() { $("token").textContent = "Token: " + (stored() ? "present" : "none"); }
function showInfo() {
  if (!app || !app.appInfo) return;
  try {
    var i = JSON.parse(app.appInfo());
    $("info").textContent = "App: " + i.version_name + " (" + i.version_code + ") · " + (i.update_line || "no update news") +
      " · photos " + (i.photos_allowed ? "allowed" : "not allowed") + " · cell " + (i.cell_upload ? "on" : "off") +
      " · unsent " + i.unsent_points + " · set aside " + i.set_aside_points;
  } catch (e) { $("info").textContent = "App: unreadable " + e; }
}
function showState(json) {
  var t;
  try { t = typeof json === "string" ? JSON.parse(json) : json; } catch (e) { $("tracker").textContent = "Tracker: unreadable"; return; }
  $("tracker").textContent = "Tracker: " + t.state + (t.stop_reason ? " (" + t.stop_reason + ")" : "");
  $("detail").textContent = "Setup needed " + (t.setup_needed ? "yes" : "no") + " · battery " + t.battery_pct + "%" +
    (t.charging ? " charging" : "") + (t.low_power ? " · saver" : "") + " · resort " + (t.resort_id ? t.resort_id.slice(0, 8) : "none") +
    " · since " + (t.since_ms ? new Date(t.since_ms).toLocaleTimeString() : "none") + " · pushes " + pushes;
}
window.Corduroy = {
  setToken: function (t) { keep(t); showToken(); },
  clearToken: function () { keep(null); showToken(); },
  hasToken: function () { return !!stored(); },
  onTrackerState: function (json) { pushes++; showState(json); showInfo(); }
};
function call(name, arg) {
  if (!app || !app[name]) { $("error").textContent = "No app here for " + name; return; }
  try { arg === undefined ? app[name]() : app[name](arg); } catch (e) { $("error").textContent = name + " failed: " + e; }
}
// A JS boolean, the way the web passes it; the app gets "true" or "false".
function toggleCell() {
  if (!app || !app.appInfo) return;
  try { call('setCellUpload', !JSON.parse(app.appInfo()).cell_upload); } catch (e) { $("error").textContent = "cell: " + e; }
  showInfo();
}
function uuid() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    var r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16);
  });
}
// Like the web's join screens inside the app: this phone's own device id and name, then tell the app.
function joinAsTester() {
  var deviceId = app && app.deviceId ? app.deviceId() : uuid();
  var deviceName = app && app.deviceName ? app.deviceName() : "Browser";
  $("error").textContent = "Joining as " + deviceName;
  fetch("/api/group/riders?code=test").then(function (r) { return r.json(); }).then(function (g) {
    var free = g.palette.filter(function (p) { return !p.taken_by; })[0];
    return fetch("/api/join", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "test", platform: "android", device_id: deviceId, device_name: deviceName,
        name: "Tester" + Math.floor(Math.random() * 1000), color: free.color })
    });
  }).then(function (r) { return r.json().then(function (j) { return [r.ok, j]; }); }).then(function (x) {
    if (!x[0]) { $("error").textContent = "Join failed: " + JSON.stringify(x[1]); return; }
    keep(x[1].token); showToken();
    $("error").textContent = "Joined as " + x[1].rider.name;
    if (app && app.joined) app.joined(x[1].token, x[1].rider.id);
  }).catch(function (e) { $("error").textContent = "Join failed: " + e; });
}
(function () {
  var m = /(?:^|[#&])token=([^&]+)/.exec(location.hash.slice(1));
  if (m) { keep(decodeURIComponent(m[1])); history.replaceState(null, "", location.pathname + location.search); }
  $("app").textContent = "App bridge: " + (app ? "present" + (app.deviceName ? " on " + app.deviceName() : "") : "none");
  showToken();
  if (app && app.trackerState) { var s = app.trackerState(); if (s) showState(s); }
  showInfo();
  // A plain browser watches the riders table; inside the app the page stays put for the buttons.
  if (!app) setTimeout(function () { location.replace(location.pathname); }, 5000);
})();
$("pic").addEventListener("change", function (e) {
  $("picked").textContent = e.target.files.length ? "picked " + e.target.files[0].name : "none";
});
</script>
</body>
</html>
"""


def h_index(req):
    esc = html.escape
    now = now_ms()
    rows = []
    for r in S.riders.values():
        p = S.last_ping.get(r["id"])
        if p:
            state = p["state"] + (f" ({p['reason']})" if "reason" in p else "") + (", low power" if p.get("low_power") else "")
            if "fault" in p:
                state += f", fault {p['fault']}"
            fix = p.get("fix")
            pos = f"{fix['lat']:.5f}, {fix['lon']:.5f}" if fix else "no fix"
            tail = f"{p['batt']}%", f"{(now - p['received_at']) // 1000} s ago"
        else:
            state, pos, tail = "no ping yet", "", ("", "")
        rows.append(
            f'<tr><td><span class="sw" style="background:{esc(r["color"])}"></span>{esc(r["name"])}</td>'
            f"<td>{esc(state)}</td><td>{esc(pos)}</td><td>{esc(tail[0])}</td><td>{esc(tail[1])}</td></tr>"
        )
    if not rows:
        rows.append('<tr><td colspan="5">no riders yet</td></tr>')
    trip = S.trip()
    summary = (f"{esc(S.cfg['group_name'])} at {esc(S.resort['name'])}, trip {trip['start_date']} to "
               f"{trip['end_date']} ({trip['status']}).")
    page = PAGE.replace("@SUMMARY@", summary).replace("@ROWS@", "\n".join(rows)).replace("@RESORT_ID@", S.resort["id"])
    return 200, "text/html; charset=utf-8", page.encode("utf-8"), {}


def media_debug(item):
    """A media item for /debug/state: what the app sent and how far each variant got."""
    out = {"id": item["id"], "rider_id": item["rider_id"], "rider": S.riders[item["rider_id"]]["name"],
           "kind": item["kind"], "taken_at": item["taken_at"], "public": item["public"]}
    for key in ("lat", "lon", "duration_ms", "width", "height", "file_name"):
        if item[key] is not None:
            out[key] = item[key]
    for name, v in item["variants"].items():
        out[name] = {**v.status(), "mime": v.mime}
    return out


def h_debug_state(req):
    riders = []
    for r in S.riders.values():
        devices = [
            {"device_id": x["device_id"], "platform": x["platform"], "device_name": x["device_name"]}
            for x in S.devices.values() if x["rider_id"] == r["id"]
        ]
        riders.append({**r, "devices": devices, "points": S.rider_points[r["id"]],
                       "last_ping": S.last_ping.get(r["id"])})
    complete = Counter(name for m in S.media.values() for name, v in m["variants"].items() if v.complete)
    return jr({
        "server_time": now_ms(),
        "group": {"id": S.group_id, "name": S.cfg["group_name"], "code": S.cfg["group_code"]},
        "trip": S.trip(),
        "riders": riders,
        "counts": {
            "live_pings": S.ping_total,  # accepted since the last reset (only the last 500 are kept)
            "points": len(S.points),
            "points_by_source": {"live": S.point_sources["live"], "batch": S.point_sources["batch"]},
            "events": len(S.events),
            "batches": len(S.batches),  # distinct X-Batch-Id values
            "batch_requests": S.batch_requests,  # every batch request, repeats included
            "media": len(S.media),
            "media_previews_complete": complete["preview"],
            "media_originals_complete": complete["original"],
            "push_targets": len(S.push_targets),
        },
        "last_live_pings": list(S.pings)[-20:],  # oldest first, newest last
        "last_points": list(S.recent_points),
        "events": list(S.events.values()),       # arrival order
        "last_batches": list(S.batch_log),       # oldest first, repeats included
        "media": [media_debug(m) for m in S.media.values()],  # registration order
        "push_targets": [{"device_id": dev_id, "kind": t["kind"]}  # the kind only, never the token itself
                         for dev_id, t in S.push_targets.items()],
        "failing": S.failures,
        "resort_status": S.resort_status,
    }, indent=2)


def h_debug_reset(req):
    S.clear()
    req.log = "cleared pings, points, events, batches, media, push targets, injected failures"
    return jr({"ok": True})


def h_debug_fail(req):
    path = req.q("path") or ""
    d = {}
    try:
        count = int(req.q("count") or 1)
    except ValueError:
        count = -1
    try:
        status = int(req.q("status") or 503)
    except ValueError:
        status = 0
    if not path.startswith("/") or path.startswith("/debug/"):
        d["path"] = "required, an API path such as /api/live"
    if count < 0:
        d["count"] = "must be an integer >= 0 (0 removes the rule)"
    if not 400 <= status <= 599:
        d["status"] = "must be an integer from 400 to 599"
    if d:
        raise invalid(d)
    if count == 0:
        S.failures.pop(path, None)
    else:
        S.failures[path] = {"count": count, "status": status}
    req.log = f"{path} count={count} status={status}"
    return jr({"failing": S.failures})


ROUTES = {  # (method, path) -> (handler, needs a rider token)
    ("GET", "/api/health"): (h_health, False),
    ("GET", "/api/group/riders"): (h_group_riders, False),
    ("POST", "/api/join"): (h_join, False),
    ("GET", "/api/me"): (h_me, True),
    ("PATCH", "/api/me"): (h_me_patch, True),
    ("PUT", "/api/me/avatar"): (h_avatar_put, True),
    ("DELETE", "/api/me/avatar"): (h_avatar_delete, True),
    ("GET", "/api/group"): (h_group, False),
    ("GET", "/api/tracker/config"): (h_config, True),
    ("POST", "/api/live"): (h_live, True),
    ("POST", "/api/points/batch"): (h_batch, True),
    ("POST", "/api/events"): (h_events, True),
    ("POST", "/api/media"): (h_media_create, True),
    ("PUT", "/api/device/push"): (h_push_set, True),
    ("DELETE", "/api/device/push"): (h_push_clear, True),
    ("GET", "/"): (h_index, False),
    ("GET", "/api/app/android"): (h_app_android, False),
    ("GET", "/api/resorts"): (h_resorts, False),
    ("GET", "/status-page"): (h_status_page, False),
    ("GET", "/corduroy.apk"): (h_apk, False),
    ("POST", "/debug/release"): (h_debug_release, False),
    ("GET", "/debug/state"): (h_debug_state, False),
    ("POST", "/debug/reset"): (h_debug_reset, False),
    ("POST", "/debug/fail"): (h_debug_fail, False),
}

AVATAR_RE = re.compile(r"/api/avatars/([0-9a-f-]{36})")
RESORT_STATUS_RE = re.compile(r"/api/resorts/([0-9a-f-]{36})/status")

PATTERN_ROUTES = (  # (method, path pattern, handler, needs a rider token); the pattern's groups become req.args
    ("HEAD", MEDIA_FILE_RE, h_media_head, True),
    ("PATCH", MEDIA_FILE_RE, h_media_patch, True),
    ("GET", MEDIA_FILE_RE, h_media_file, False),
    ("GET", AVATAR_RE, h_avatar_file, False),
    ("POST", RESORT_STATUS_RE, h_resort_status, True),
)


def find_route(method, path):
    """(handler, needs a rider token, path arguments), or None. A HEAD with no route of its own gets the GET one."""
    for m in (method, "GET") if method == "HEAD" else (method,):
        if (m, path) in ROUTES:
            return (*ROUTES[(m, path)], ())
        for pattern_method, pattern, handler, needs_token in PATTERN_ROUTES:
            hit = pattern.fullmatch(path) if pattern_method == m else None
            if hit:
                return handler, needs_token, hit.groups()
    return None


# ---------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 300  # drops idle keep-alive connections (and stalled uploads)

    def log_message(self, fmt, *args):
        # Only the base class's own complaints land here (a bad request line, say an
        # https:// client on this plain http port). Normal requests are logged by handle_any.
        if not fmt.startswith("Request timed out"):  # an idle connection closing is normal
            log("fake_server: " + fmt % args)

    def read_body(self):
        """The whole request body, whether it came with Content-Length or chunked."""
        try:
            if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
                parts, total = [], 0
                while True:
                    size = int(self.rfile.readline(1024).split(b";", 1)[0].strip(), 16)
                    if size == 0:
                        while self.rfile.readline(1024).strip():  # trailers, then the blank line
                            pass
                        return b"".join(parts)
                    total += size
                    if total > MAX_BODY:
                        raise ApiError(413, "too_large", "body too large", close=True)
                    parts.append(self.rfile.read(size))
                    self.rfile.readline(1024)  # CRLF after the chunk
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ApiError(422, "invalid", "bad Content-Length or chunk size", close=True)
        if length < 0 or length > MAX_BODY:
            raise ApiError(413, "too_large", "body too large", close=True)
        return self.rfile.read(length) if length else b""

    def route(self, req):
        with S.lock:
            rule = None if req.path.startswith("/debug/") else S.failures.get(req.path)
            if rule:  # injected failure: answer before anything else looks at the request
                rule["count"] -= 1
                if rule["count"] <= 0:
                    del S.failures[req.path]
                raise ApiError(
                    rule["status"], ERROR_FOR_STATUS.get(rule["status"], "server_error"), "injected failure",
                    headers={"Retry-After": "1"} if rule["status"] == 429 else None,
                    note=f"(injected, {max(rule['count'], 0)} left)",
                )
            found = find_route(req.method, req.path)
            if found is None:
                raise ApiError(404, "not_found", f"the fake server has no {req.method} {req.path}")
            handler, needs_token, req.args = found
            if needs_token:
                dev = S.tokens.get(bearer_token(req.headers))
                if dev is None:
                    raise ApiError(401, "unauthorized", "missing or unknown token",
                                   headers={"WWW-Authenticate": "Bearer"})
                req.set_dev(dev)
            return handler(req)

    def respond(self, status, ctype, payload, headers):
        try:
            reason = HTTPStatus(status).phrase
        except ValueError:
            reason = "Status"
        head = [f"HTTP/1.1 {status} {reason}", f"Date: {self.date_time_string()}", "Cache-Control: no-store"]
        if status != 204:
            head += [f"Content-Type: {ctype}", f"Content-Length: {len(payload)}"]
        head += [f"{k}: {v}" for k, v in headers.items()]
        if self.close_connection:
            head.append("Connection: close")
        data = ("\r\n".join(head) + "\r\n\r\n").encode("latin-1")
        if status != 204 and self.command != "HEAD":
            data += payload
        self.wfile.write(data)  # headers and body in one write

    def handle_any(self):
        req, note = None, ""
        try:
            parts = urlsplit(self.path)
            body = self.read_body()
            req = Req(self.command, parts.path, parse_qs(parts.query, keep_blank_values=True), self.headers, body)
            result = self.route(req)
        except ApiError as e:
            result = error_response(e)
            more = f" ({'; '.join(f'{k}: {v}' for k, v in e.details.items())})" if e.details else ""
            note = e.code + more + (" " + e.note if e.note else "")
            self.close_connection = self.close_connection or e.close
        except (ConnectionError, TimeoutError):  # the client went quiet or dropped mid-request
            self.close_connection = True
            log(f"{self.command} {short_path(self.path)} no response (client went away or stalled)")
            return
        except Exception:
            traceback.print_exc()
            self.close_connection = True
            result = error_response(ApiError(500, "server_error", "bug in the fake server, see its stderr"))
            note = "server_error"
        try:
            self.respond(*result)
        except OSError:
            self.close_connection = True
            note = (note + " (client went away)").strip()
        words = [f"{self.command} {short_path(self.path)} {result[0]}", note, req.log if req else "",
                 f"rider={req.who}" if req and req.who else ""]
        log(" ".join(w for w in words if w))

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = handle_any


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            return  # a phone that dropped off mid-request is not worth a traceback
        super().handle_error(request, client_address)


def main():
    global S
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description="Fake Corduroy server for Android app tests.")
    ap.add_argument("--config", default=os.path.join(here, "fake-config.json"), help="default: fake-config.json next to this file")
    ap.add_argument("--port", type=int, help="overrides the port in the config")
    args = ap.parse_args()
    cfg = load_config(args.config)
    S = State(cfg)
    port = args.port if args.port is not None else int(cfg["port"])
    try:
        srv = Server(("0.0.0.0", port), Handler)
    except OSError as e:
        sys.exit(f"fake_server: cannot listen on port {port}: {e}")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    trip = S.trip()
    log(f"fake_server {VERSION}: http://0.0.0.0:{port}/  group code {cfg['group_code']!r}  "
        f"trip {trip['start_date']} to {trip['end_date']} ({trip['status']})  config {args.config}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
        S.drop_media_files()
        log("fake_server: stopped")


if __name__ == "__main__":
    main()
