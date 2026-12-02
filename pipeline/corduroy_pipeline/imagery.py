"""Imagery: USDA NAIP aerial photos to raster PMTiles (WebP, 512 px).

Source: Microsoft Planetary Computer's public NAIP collection (cloud-optimized
GeoTIFFs of the USDA quarter quads, found through its STAC catalog). No
account: the blob URLs need a short-lived read token that its open token
endpoint hands out. GDAL range-reads only the needed window and overview
level; the reprojected mosaic is cached.
"""

from __future__ import annotations

import math
import os
import shutil
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from osgeo import gdal, ogr, osr

from . import geo
from .tiles import build_pmtiles, encode, warp_tile
from .util import (aligned_bounds, bbox_to_merc, cache_file, cached_answer, env_threads, ground_res, http_json,
                   log, pixel_size, prune, short_hash)

gdal.UseExceptions()

STAC = "https://planetarycomputer.microsoft.com/api/stac/v1/search"
TOKEN = "https://planetarycomputer.microsoft.com/api/sas/v1/token/naip"
TILE_PX = 512


def naip_items(bbox: list[float], cache: Path) -> list[dict]:
    bbox = [round(v, 6) for v in bbox]

    def fetch():
        items, body = [], {"collections": ["naip"], "bbox": bbox, "limit": 250}
        url = STAC
        while url:
            page = http_json(url, body)
            if not isinstance(page.get("features"), list):
                raise RuntimeError(f"STAC answer without features: {str(page)[:200]}")
            items += page["features"]
            nxt = [l for l in page.get("links", []) if l.get("rel") == "next"]
            if not nxt:
                break
            url, body = nxt[0]["href"], nxt[0].get("body", body)
        return items

    return cached_answer(cache, "naip", {"b": bbox}, fetch)


def pick_year(items: list[dict], area: ogr.Geometry) -> tuple[list[dict], dict]:
    """The newest year's photos; where they leave a gap, photos from the
    next older year that cover it, and so on. Older photos go first in the
    list so newer ones are drawn on top."""
    by_year = defaultdict(list)
    for it in items:
        by_year[int(it["properties"].get("naip:year") or it["properties"]["datetime"][:4])].append(it)
    total = area.GetArea() or 1.0
    remaining = area.Clone()
    chosen, used, cover = [], [], {}
    for year in sorted(by_year, reverse=True):
        geoms = {it["id"]: geo.from_geojson(it["geometry"]) for it in by_year[year]}
        u = None
        for g in geoms.values():
            u = g if u is None else u.Union(g)
        cover[year] = round(u.Intersection(area).GetArea() / total, 4)
        if remaining.IsEmpty() or remaining.GetArea() / total < 0.001:
            continue
        picks = [it for it in by_year[year] if geoms[it["id"]].Intersects(remaining)]
        if not picks:
            continue
        chosen += picks
        used.append(year)
        for it in picks:
            remaining = remaining.Difference(geoms[it["id"]])
    chosen.sort(key=lambda i: i["properties"]["datetime"])
    info = {"years": sorted(used), "coverage_by_year": cover}
    if len(used) > 1:
        info["note"] = f"{used[0]} does not cover the whole area; older photos fill only the gap"
    gap = 0.0 if remaining.IsEmpty() else remaining.GetArea() / total
    if gap >= 0.001:
        info["uncovered_fraction"] = round(gap, 4)
    return chosen, info


def mosaic(folder: Path, extent: list[float], zmax: int, items: list[dict]) -> Path:
    merc = aligned_bounds(zmax, bbox_to_merc(extent))
    res = pixel_size(zmax, TILE_PX)
    key = short_hash({"b": [round(v, 2) for v in merc], "r": res, "i": [i["id"] for i in items]})
    out = cache_file(folder, f"naip_{key}.tif")
    if out.exists():
        log(f"cached: {out.name}")
        return out
    out.parent.mkdir(parents=True, exist_ok=True)
    srcs = fetch_windows(folder / "naip-src", extent, res, items)
    log(f"imagery: mosaicking {len(srcs)} pieces at {res:.2f} m (EPSG:3857)")
    tmp = out.with_suffix(".part.tif")
    gdal.Warp(str(tmp), srcs, format="GTiff", dstSRS="EPSG:3857", outputBounds=merc,
              xRes=res, yRes=res, resampleAlg="average", srcBands=[1, 2, 3], dstAlpha=True,
              outputType=gdal.GDT_Byte, multithread=True,
              warpOptions=[f"NUM_THREADS={env_threads()}"],
              creationOptions=["TILED=YES", "COMPRESS=WEBP", "WEBP_LEVEL=92", "BIGTIFF=IF_SAFER"])
    ds = gdal.Open(str(tmp), gdal.GA_Update)
    levels, n = [], 2
    while max(ds.RasterXSize, ds.RasterYSize) / n >= 256:
        levels.append(n)
        n *= 2
    gdal.SetConfigOption("COMPRESS_OVERVIEW", "WEBP")
    gdal.SetConfigOption("WEBP_LEVEL_OVERVIEW", "92")
    ds.BuildOverviews("AVERAGE", levels)
    ds = None
    tmp.replace(out)
    shutil.rmtree(folder / "naip-src", ignore_errors=True)  # the mosaic is the cache
    return out


def _window(ds: gdal.Dataset, extent: list[float]) -> tuple[int, int, int, int] | None:
    """Pixel window of a lon/lat bbox in a dataset, clipped to the raster."""
    srs = osr.SpatialReference(wkt=ds.GetProjection())
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    ct = osr.CoordinateTransformation(geo.wgs84(), srs)
    w, s, e, n = extent
    pts = [ct.TransformPoint(x, y)[:2] for x in (w, (w + e) / 2, e) for y in (s, (s + n) / 2, n)]
    gt = ds.GetGeoTransform()
    cols = [(x - gt[0]) / gt[1] for x, _ in pts]
    rows = [(y - gt[3]) / gt[5] for _, y in pts]
    x0 = max(0, int(min(cols)) - 2)
    y0 = max(0, int(min(rows)) - 2)
    x1 = min(ds.RasterXSize, int(max(cols)) + 3)
    y1 = min(ds.RasterYSize, int(max(rows)) + 3)
    if x1 <= x0 or y1 <= y0:
        return None
    return x0, y0, x1 - x0, y1 - y0


def fetch_windows(folder: Path, extent: list[float], res: float, items: list[dict]) -> list[str]:
    """Copy the part of each photo inside the extent, at the coarsest overview
    that is still at least as sharp as the tiles need, as local GeoTIFF pieces.
    Several pieces download at once: one stream from the blob store is slow.
    Pieces already on disk are skipped, so an interrupted build resumes."""
    folder.mkdir(parents=True, exist_ok=True)
    token = http_json(TOKEN)["token"]
    lat = (extent[1] + extent[3]) / 2
    need = res * math.cos(math.radians(lat))  # ground meters per tile pixel
    jobs = []
    for it in items:
        url = f"/vsicurl/{it['assets']['image']['href']}?{token}"
        ds = gdal.Open(url)
        full = abs(ds.GetGeoTransform()[1])
        nov = ds.GetRasterBand(1).GetOverviewCount()
        level, k = -1, 0  # -1: full resolution
        while k < nov and full * ds.RasterXSize / ds.GetRasterBand(1).GetOverview(k).XSize <= need:
            level, k = k, k + 1
        ods = gdal.OpenEx(url, open_options=[f"OVERVIEW_LEVEL={level}"] if level >= 0 else [])
        win = _window(ods, extent)
        if not win:
            continue
        x0, y0, w, h = win
        step = 2048
        for y in range(y0, y0 + h, step):
            for x in range(x0, x0 + w, step):
                sw, sh = min(step, x0 + w - x), min(step, y0 + h - y)
                name = f"{it['id']}_o{level}_{x}_{y}_{sw}_{sh}.tif"
                jobs.append((url, level, (x, y, sw, sh), folder / name))
    log(f"imagery: {len(jobs)} pieces from {len(items)} photos")

    def get(job):
        url, level, win, dest = job
        if dest.exists():
            return str(dest)
        ds = gdal.OpenEx(url, open_options=[f"OVERVIEW_LEVEL={level}"] if level >= 0 else [])
        tmp = dest.with_suffix(".part.tif")
        gdal.Translate(str(tmp), ds, srcWin=list(win), bandList=[1, 2, 3],
                       creationOptions=["TILED=YES", "COMPRESS=DEFLATE", "PREDICTOR=2"])
        tmp.replace(dest)
        return str(dest)

    done = 0
    out = []
    with ThreadPoolExecutor(max_workers=int(os.environ.get("CORDUROY_DOWNLOADS", "6"))) as pool:
        for path in pool.map(get, jobs):  # keeps item order: older photos first
            out.append(path)
            done += 1
            if done % 20 == 0 or done == len(jobs):
                log(f"  {done}/{len(jobs)} pieces")
    return out


def build(boundary: ogr.Geometry, extent: list[float], cache: Path, work: Path,
          out: Path, cfg: dict, slug: str) -> dict:
    folder = cache / "imagery" / slug
    lat = (extent[1] + extent[3]) / 2
    zmax = int(cfg.get("max_zoom", 16))
    zmin = int(cfg.get("min_zoom", 10))
    quality = int(cfg.get("quality", 70))
    area = geo.bbox_polygon(extent)

    log("imagery: searching NAIP on Planetary Computer")
    items = naip_items(extent, cache)
    if not items:
        raise SystemExit("no NAIP imagery for this area (NAIP is US-only)")
    chosen, info = pick_year(items, area)
    info["photos"] = [i["id"] for i in chosen]
    info["source_gsd_m"] = sorted({i["properties"].get("gsd") for i in chosen})
    info["photo_dates"] = sorted({i["properties"]["datetime"][:10] for i in chosen})
    log(f"imagery: NAIP {info['years']} ({len(chosen)} photos, gsd {info['source_gsd_m']} m)")

    mosaic_path = mosaic(folder, extent, zmax, chosen)
    prune(folder, [mosaic_path])
    src = gdal.Open(str(mosaic_path))

    def render(z, x, y):
        arr = warp_tile([src], z, x, y, TILE_PX, 4, "bilinear" if z >= zmax else "average")
        alpha = arr[3]
        if not alpha.any():
            return None
        if alpha.min() == 255:
            return encode(arr[:3], "WEBP", [f"QUALITY={quality}"])
        return encode(arr, "WEBP", [f"QUALITY={quality}"])

    w, s, e, n = extent
    years = "/".join(str(y) for y in info["years"])
    meta = {
        "name": "imagery", "format": "webp", "type": "baselayer",
        "minzoom": zmin, "maxzoom": zmax,
        "bounds": f"{w:.6f},{s:.6f},{e:.6f},{n:.6f}",
        "center": f"{(w + e) / 2:.6f},{(s + n) / 2:.6f},{zmax - 2}",
        "tile_size": TILE_PX,
        "attribution": f"USDA Farm Production and Conservation Business Center, NAIP {years}",
        "description": "NAIP aerial photos, WebP, 512 px tiles",
    }
    log(f"imagery: tiling z{zmin}-z{zmax} (512 px, ~{ground_res(zmax, TILE_PX, lat):.2f} m/px at max zoom)")
    per_zoom = build_pmtiles(out, work, meta, range(zmin, zmax + 1), bbox_to_merc(extent), render)
    info["manifest"] = {"tile_size": TILE_PX, "minzoom": zmin, "maxzoom": zmax}
    info.update({"min_zoom": zmin, "max_zoom": zmax, "tile_px": TILE_PX, "webp_quality": quality,
                 "ground_res_m_at_max_zoom": round(ground_res(zmax, TILE_PX, lat), 2),
                 "per_zoom": per_zoom})
    return info
