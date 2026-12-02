"""Imagery: USDA NAIP aerial photos to raster PMTiles (WebP, 512 px).

Source: Microsoft Planetary Computer's public NAIP collection (cloud-optimized
GeoTIFFs of the USDA quarter quads, found through its STAC catalog). No
account: the blob URLs need a short-lived read token that its open token
endpoint hands out. GDAL range-reads only the needed window and overview
level; the reprojected mosaic is cached.
"""

from __future__ import annotations

import json
import urllib.parse
from collections import defaultdict
from pathlib import Path

import numpy as np
from osgeo import gdal, ogr

from . import geo
from .tiles import build_pmtiles, encode, warp_tile
from .util import (aligned_bounds, bbox_to_merc, env_threads, ground_res, http_json,
                   log, pixel_size, short_hash)

gdal.UseExceptions()

STAC = "https://planetarycomputer.microsoft.com/api/stac/v1/search"
TOKEN = "https://planetarycomputer.microsoft.com/api/sas/v1/token/naip"
TILE_PX = 512


def naip_items(bbox: list[float]) -> list[dict]:
    items, body = [], {"collections": ["naip"], "bbox": bbox, "limit": 250}
    url = STAC
    while url:
        page = http_json(url, body)
        items += page.get("features", [])
        nxt = [l for l in page.get("links", []) if l.get("rel") == "next"]
        if not nxt:
            break
        url, body = nxt[0]["href"], nxt[0].get("body", body)
    return items


def pick_year(items: list[dict], area: ogr.Geometry) -> tuple[list[dict], dict]:
    """Newest year whose photos cover the area; else every year, newest on top."""
    by_year = defaultdict(list)
    for it in items:
        by_year[int(it["properties"].get("naip:year") or it["properties"]["datetime"][:4])].append(it)
    total = area.GetArea()
    cover = {}
    for year in sorted(by_year, reverse=True):
        u = None
        for it in by_year[year]:
            g = geo.from_geojson(it["geometry"])
            u = g if u is None else u.Union(g)
        frac = u.Intersection(area).GetArea() / total if total else 0
        cover[year] = round(frac, 4)
        if frac >= 0.999:
            chosen = sorted(by_year[year], key=lambda i: i["properties"]["datetime"])
            return chosen, {"years": [year], "coverage_by_year": cover}
    chosen = sorted(items, key=lambda i: i["properties"]["datetime"])
    return chosen, {"years": sorted(by_year), "coverage_by_year": cover,
                    "note": "no single year covers the area; years are mixed, newest on top"}


def mosaic(cache: Path, extent: list[float], zmax: int, items: list[dict]) -> Path:
    merc = aligned_bounds(zmax, bbox_to_merc(extent))
    res = pixel_size(zmax, TILE_PX)
    key = short_hash({"b": [round(v, 2) for v in merc], "r": res, "i": [i["id"] for i in items]})
    out = cache / "imagery" / f"naip_{key}.tif"
    if out.exists():
        log(f"cached: {out.name}")
        return out
    out.parent.mkdir(parents=True, exist_ok=True)
    token = http_json(TOKEN)["token"]
    srcs = [f"/vsicurl/{i['assets']['image']['href']}?{token}" for i in items]
    log(f"imagery: mosaicking {len(srcs)} NAIP photos at {res:.2f} m (EPSG:3857); this downloads the most")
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
    return out


def build(boundary: ogr.Geometry, extent: list[float], cache: Path, work: Path,
          out: Path, cfg: dict) -> dict:
    lat = (extent[1] + extent[3]) / 2
    zmax = int(cfg.get("max_zoom", 16))
    zmin = int(cfg.get("min_zoom", 10))
    quality = int(cfg.get("quality", 70))
    area = geo.bbox_polygon(extent)

    log("imagery: searching NAIP on Planetary Computer")
    items = naip_items(extent)
    if not items:
        raise SystemExit("no NAIP imagery for this area (NAIP is US-only)")
    chosen, info = pick_year(items, area)
    info["photos"] = [i["id"] for i in chosen]
    info["source_gsd_m"] = sorted({i["properties"].get("gsd") for i in chosen})
    info["photo_dates"] = sorted({i["properties"]["datetime"][:10] for i in chosen})
    log(f"imagery: NAIP {info['years']} ({len(chosen)} photos, gsd {info['source_gsd_m']} m)")

    src = gdal.Open(str(mosaic(cache, extent, zmax, chosen)))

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
    info.update({"min_zoom": zmin, "max_zoom": zmax, "tile_px": TILE_PX, "webp_quality": quality,
                 "ground_res_m_at_max_zoom": round(ground_res(zmax, TILE_PX, lat), 2),
                 "per_zoom": per_zoom})
    return info
