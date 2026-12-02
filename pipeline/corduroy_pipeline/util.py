"""Small shared helpers: logging, downloads, hashing, web mercator tile math."""

from __future__ import annotations

import hashlib
import json
import math
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

USER_AGENT = "corduroy-pipeline/0.1 (+self-hosted ski map builder)"

# Web mercator (EPSG:3857) constants.
ORIGIN = 20037508.342789244
WORLD = 2 * ORIGIN


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", file=sys.stderr, flush=True)


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    log("$ " + " ".join(str(c) for c in cmd))
    return subprocess.run([str(c) for c in cmd], check=True, **kw)


def http_json(url: str, data: dict | None = None, timeout: int = 120) -> dict:
    body = None
    headers = {"User-Agent": USER_AGENT}
    if data is not None:
        body = json.dumps(data).encode()
        headers["Content-Type"] = "application/json"
    last = None
    for attempt in range(5):
        try:
            req = urllib.request.Request(url, data=body, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except Exception as e:  # network blips: retry a few times
            last = e
            log(f"  retry {attempt + 1} for {url.split('?')[0]}: {e}")
            time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"request failed: {url}: {last}")


def download(url: str, dest: Path, max_age_s: float | None = None) -> Path:
    """Download url to dest (atomic). Reuse dest if it is younger than max_age_s
    (None: reuse whenever it exists)."""
    if dest.exists():
        age = time.time() - dest.stat().st_mtime
        if max_age_s is None or age < max_age_s:
            log(f"cached: {dest.name} ({age / 3600:.1f} h old)")
            return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    try:
        run(["curl", "-fL", "--retry", "5", "--retry-delay", "5", "-A", USER_AGENT,
             "-o", part, url])
    except subprocess.CalledProcessError as e:
        part.unlink(missing_ok=True)
        if dest.exists():
            log(f"WARNING: could not refresh {dest.name} ({e}); using the cached copy")
            return dest
        raise SystemExit(f"download failed: {url}")
    part.replace(dest)
    return dest


def cache_file(folder: Path, name: str) -> Path:
    """folder/name, taking over a file of that name from the older flat
    layout (folder's parent) so an existing cache keeps working."""
    path = folder / name
    old = folder.parent / name
    if not path.exists() and old.is_file():
        folder.mkdir(parents=True, exist_ok=True)
        old.replace(path)
    return path


def prune(folder: Path, keep: list[Path]) -> None:
    """Delete files in folder that this build did not use (older generations)."""
    names = {k.name for k in keep}
    if not folder.is_dir():
        return
    for f in folder.iterdir():
        if f.is_file() and f.name not in names:
            log(f"cache: removing old {f.name}")
            f.unlink()


def cached_answer(cache: Path, kind: str, key, fetch):
    """Ask a catalog (fetch() returns JSON-able data, raising on a bad answer)
    and keep the answer. When the catalog is down, use the last good answer
    for the same question, with a warning."""
    path = cache / "catalog" / f"{kind}_{short_hash(key)}.json"
    try:
        data = fetch()
    except Exception as e:
        if path.exists():
            log(f"WARNING: {kind} catalog failed ({e}); using the answer saved "
                f"{(time.time() - path.stat().st_mtime) / 3600:.0f} h ago")
            return json.loads(path.read_text())
        raise SystemExit(f"{kind} catalog failed and no saved answer: {e}")
    write_json(path, data, compact=True)
    return data


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def short_hash(obj) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True).encode()).hexdigest()[:12]


def write_json(path: Path, obj, compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w") as f:
        if compact:
            json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)
        else:
            json.dump(obj, f, indent=2, ensure_ascii=False)
        f.write("\n")
    tmp.replace(path)


# ---------------------------------------------------------------- tile math

def lonlat_to_merc(lon: float, lat: float) -> tuple[float, float]:
    x = lon * ORIGIN / 180.0
    lat = max(min(lat, 85.05112878), -85.05112878)
    y = math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * ORIGIN / math.pi
    return x, y


def merc_to_lonlat(x: float, y: float) -> tuple[float, float]:
    lon = x * 180.0 / ORIGIN
    lat = math.degrees(2 * math.atan(math.exp(y * math.pi / ORIGIN)) - math.pi / 2)
    return lon, lat


def merc_to_bbox(b) -> list[float]:
    w, s = merc_to_lonlat(b[0], b[1])
    e, n = merc_to_lonlat(b[2], b[3])
    return [w, s, e, n]


def bbox_to_merc(bbox: list[float]) -> tuple[float, float, float, float]:
    x0, y0 = lonlat_to_merc(bbox[0], bbox[1])
    x1, y1 = lonlat_to_merc(bbox[2], bbox[3])
    return x0, y0, x1, y1


def tile_size_m(z: int) -> float:
    return WORLD / (1 << z)


def tile_bounds(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    """XYZ tile (y down) to EPSG:3857 bounds (minx, miny, maxx, maxy)."""
    s = tile_size_m(z)
    minx = -ORIGIN + x * s
    maxy = ORIGIN - y * s
    return minx, maxy - s, minx + s, maxy


def tile_range(z: int, merc_bounds) -> tuple[int, int, int, int]:
    """Inclusive XYZ tile range (x0, y0, x1, y1) covering 3857 bounds."""
    minx, miny, maxx, maxy = merc_bounds
    s = tile_size_m(z)
    n = (1 << z) - 1
    x0 = max(0, int(math.floor((minx + ORIGIN) / s)))
    x1 = min(n, int(math.floor((maxx + ORIGIN) / s - 1e-9)))
    y0 = max(0, int(math.floor((ORIGIN - maxy) / s)))
    y1 = min(n, int(math.floor((ORIGIN - miny) / s - 1e-9)))
    return x0, y0, x1, y1


def aligned_bounds(z: int, merc_bounds) -> tuple[float, float, float, float]:
    """3857 bounds expanded to whole tiles at zoom z."""
    x0, y0, x1, y1 = tile_range(z, merc_bounds)
    a = tile_bounds(z, x0, y0)
    b = tile_bounds(z, x1, y1)
    return a[0], b[1], b[2], a[3]


def pixel_size(z: int, tile_px: int) -> float:
    return tile_size_m(z) / tile_px


def ground_res(z: int, tile_px: int, lat: float) -> float:
    return pixel_size(z, tile_px) * math.cos(math.radians(lat))


def human_bytes(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.1f} {unit}" if unit != "B" else f"{n} B"
        n /= 1024
    return f"{n} B"


def env_threads() -> int:
    try:
        return max(1, int(os.environ.get("GDAL_NUM_THREADS", "2")))
    except ValueError:
        return 2
