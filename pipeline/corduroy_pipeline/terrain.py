"""Terrain: USGS 3DEP elevation to Terrain-RGB PMTiles.

Sources are the USGS staged GeoTIFFs on prd-tnm.s3.amazonaws.com, found through
the TNM Access product catalog:
  * 1 m lidar DEM tiles ("Digital Elevation Model (DEM) 1 meter") where they exist,
  * the nationwide 1/3 arc-second (~10 m) DEM everywhere else.
The files are cloud-optimized, so GDAL range-reads only the window and overview
level a build needs; the clipped mosaics are cached.

Tiles use the Mapbox Terrain-RGB encoding MapLibre's raster-dem expects:
height_m = -10000 + (R * 65536 + G * 256 + B) * 0.1, lossless PNG, 512 px.
"""

from __future__ import annotations

import json
import re
import urllib.parse
from pathlib import Path

import numpy as np
from osgeo import gdal, ogr, osr

from . import geo
from .tiles import build_pmtiles, encode, warp_tile
from .util import (aligned_bounds, bbox_to_merc, cached_answer, env_threads, ground_res, http_json, log,
                   cache_file, merc_to_bbox, pixel_size, prune, short_hash)

gdal.UseExceptions()

TNM = "https://tnmaccess.nationalmap.gov/api/v1/products"
DS_1M = "Digital Elevation Model (DEM) 1 meter"
DS_13 = "National Elevation Dataset (NED) 1/3 arc-second"
NODATA = -9999.0
TILE_PX = 512
FEATHER_PX = 64  # blend width at the lidar and fine-mosaic edges, in max-zoom pixels


def tnm_products(dataset: str, bbox: list[float], cache: Path) -> list[dict]:
    bbox = [round(v, 6) for v in bbox]

    def fetch():
        items, offset = [], 0
        while True:
            q = urllib.parse.urlencode({
                "datasets": dataset, "bbox": ",".join(f"{v:.6f}" for v in bbox),
                "prodFormats": "GeoTIFF", "max": 200, "offset": offset})
            page = http_json(f"{TNM}?{q}")
            # An error page or a half answer must not pass for "no data here".
            if not isinstance(page.get("items"), list) or "total" not in page:
                raise RuntimeError(f"TNM answer without items/total: {str(page)[:200]}")
            batch = page["items"]
            items += batch
            offset += len(batch)
            if not batch or offset >= int(page["total"]):
                return items

    return cached_answer(cache, "tnm", {"d": dataset, "b": bbox}, fetch)


def latest_13_cells(bbox: list[float], cache: Path) -> list[dict]:
    """Newest 1/3 arc-second file per 1x1 degree cell."""
    best: dict[str, dict] = {}
    for it in tnm_products(DS_13, bbox, cache):
        m = re.search(r"/(n\d+[ew]\d+)/", it["downloadURL"])
        if not m:
            continue
        cell = m.group(1)
        if cell not in best or it["publicationDate"] > best[cell]["publicationDate"]:
            best[cell] = it
    return [best[c] for c in sorted(best)]


def _vsi(items: list[dict]) -> list[str]:
    return ["/vsicurl/" + it["downloadURL"] for it in items]


def _warp_to(path: Path, sources: list[str], bounds, res: float, resample: str) -> None:
    tmp = path.with_suffix(".part.tif")
    gdal.Warp(str(tmp), sources, format="GTiff", dstSRS="EPSG:3857",
              outputBounds=bounds, xRes=res, yRes=res, targetAlignedPixels=False,
              resampleAlg=resample, outputType=gdal.GDT_Float32, dstNodata=NODATA,
              multithread=True, warpOptions=[f"NUM_THREADS={env_threads()}"],
              creationOptions=["TILED=YES", "COMPRESS=DEFLATE", "PREDICTOR=3", "BIGTIFF=IF_SAFER"])
    tmp.replace(path)


def _overviews(path: Path) -> None:
    ds = gdal.Open(str(path), gdal.GA_Update)
    levels, n = [], 2
    while max(ds.RasterXSize, ds.RasterYSize) / n >= 256:
        levels.append(n)
        n *= 2
    if levels:
        ds.BuildOverviews("AVERAGE", levels)
    ds = None


def _boundary_mask(boundary: ogr.Geometry, ds: gdal.Dataset) -> np.ndarray:
    g = boundary.Clone()
    merc = osr.SpatialReference()
    merc.ImportFromEPSG(3857)
    merc.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    g.Transform(osr.CoordinateTransformation(geo.wgs84(), merc))
    mem = gdal.GetDriverByName("MEM").Create("", ds.RasterXSize, ds.RasterYSize, 1, gdal.GDT_Byte)
    mem.SetGeoTransform(ds.GetGeoTransform())
    mem.SetProjection(ds.GetProjection())
    vds = (ogr.GetDriverByName("MEM") or ogr.GetDriverByName("Memory")).CreateDataSource("")
    lyr = vds.CreateLayer("b", srs=merc)
    feat = ogr.Feature(lyr.GetLayerDefn())
    feat.SetGeometry(g)
    lyr.CreateFeature(feat)
    gdal.RasterizeLayer(mem, [1], lyr, burn_values=[1])
    return mem.ReadAsArray().astype(bool)


def fine_mosaic(folder: Path, boundary: ogr.Geometry, extent: list[float], zmax: int,
                cells: list[dict], lidar: list[dict]) -> tuple[Path, dict]:
    """10 m DEM upsampled, with 1 m lidar averaged over it where it exists,
    on the max-zoom pixel grid. Band 2 is a blend weight that ramps from 0 at
    the mosaic's edge to 1 a short way in, so the tiles fade into the wider
    10 m model instead of stepping."""
    merc = aligned_bounds(zmax, bbox_to_merc(extent))
    res = pixel_size(zmax, TILE_PX)
    key = short_hash({"v": 2, "b": [round(v, 2) for v in merc], "r": res,
                      "c": [c["downloadURL"] for c in cells],
                      "l": [t["downloadURL"] for t in lidar]})
    out = cache_file(folder, f"fine_{key}.tif")
    info_path = cache_file(folder, f"fine_{key}.json")
    if out.exists() and info_path.exists():
        log(f"cached: {out.name}")
        return out, json.loads(info_path.read_text())
    out.parent.mkdir(parents=True, exist_ok=True)

    log(f"terrain: 10 m DEM onto {res:.2f} m grid ({len(cells)} cells)")
    base = out.with_name(f"base_{key}.tif")
    _warp_to(base, _vsi(cells), merc, res, "bilinear")
    dem = gdal.Open(str(base)).ReadAsArray().astype(np.float32)
    info = {"lidar_tiles": len(lidar), "lidar_projects": sorted({_project(t) for t in lidar})}
    if lidar:
        log(f"terrain: 1 m lidar, {len(lidar)} tiles")
        lid_path = out.with_name(f"lidar_{key}.tif")
        _warp_to(lid_path, _vsi(lidar), merc, res, "average")
        lid = gdal.Open(str(lid_path)).ReadAsArray().astype(np.float32)
        has = lid > NODATA / 2
        # Fade lidar in over FEATHER_PX where it starts, so its edge leaves no step.
        w = np.clip(2 * box_blur(has.astype(np.float32), FEATHER_PX // 2) - 1, 0, 1) * has
        both = has & (dem > NODATA / 2)
        dem = np.where(both, w * lid + (1 - w) * dem, np.where(has, lid, dem))
        mask = _boundary_mask(boundary, gdal.Open(str(base)))
        inside = mask.sum()
        info["lidar_boundary_coverage"] = round(float((has & mask).sum() / inside), 4) if inside else 0.0
        lid_path.unlink()
    else:
        info["lidar_boundary_coverage"] = 0.0

    src = gdal.Open(str(base))
    tmp = out.with_suffix(".part.tif")
    dst = gdal.GetDriverByName("GTiff").Create(
        str(tmp), src.RasterXSize, src.RasterYSize, 2, gdal.GDT_Float32,
        options=["TILED=YES", "COMPRESS=DEFLATE", "PREDICTOR=3", "INTERLEAVE=BAND"])
    dst.SetGeoTransform(src.GetGeoTransform())
    dst.SetProjection(src.GetProjection())
    band = dst.GetRasterBand(1)
    band.SetNoDataValue(NODATA)
    band.WriteArray(dem)
    rows, cols = dem.shape
    edge = np.minimum.outer(np.minimum(np.arange(rows), np.arange(rows)[::-1]),
                            np.minimum(np.arange(cols), np.arange(cols)[::-1]))
    weight = np.clip(edge / float(FEATHER_PX), 0, 1).astype(np.float32)
    weight[dem <= NODATA / 2] = 0
    dst.GetRasterBand(2).WriteArray(weight)
    valid = dem[dem > NODATA / 2]
    if valid.size:
        info["elevation_m"] = [round(float(valid.min()), 1), round(float(valid.max()), 1)]
    dst = src = None
    base.unlink()
    _overviews(tmp)
    tmp.replace(out)
    info_path.write_text(json.dumps(info))
    return out, info


def dem_mosaic(folder: Path, name: str, bounds, cells: list[dict], res: float, resample: str) -> Path:
    """The 1/3 arc-second DEM over 3857 bounds at res, cached."""
    key = short_hash({"b": [round(v) for v in bounds], "r": res, "s": resample,
                      "c": [c["downloadURL"] for c in cells]})
    out = cache_file(folder, f"{name}_{key}.tif")
    if out.exists():
        log(f"cached: {out.name}")
        return out
    out.parent.mkdir(parents=True, exist_ok=True)
    log(f"terrain: {name} 10 m DEM layer ({res:.0f} m, {len(cells)} cells)")
    _warp_to(out, _vsi(cells), bounds, res, resample)
    _overviews(out)
    return out


def box_blur(a: np.ndarray, r: int) -> np.ndarray:
    """Mean over a (2r+1) square, edges extended; numpy only."""
    if r <= 0:
        return a
    k = 2 * r + 1
    c = np.cumsum(np.pad(a, ((r + 1, r), (0, 0)), mode="edge"), axis=0)
    a = (c[k:] - c[:-k]) / k
    c = np.cumsum(np.pad(a, ((0, 0), (r + 1, r)), mode="edge"), axis=1)
    return (c[:, k:] - c[:, :-k]) / k


def _project(item: dict) -> str:
    m = re.search(r"/Projects/([^/]+)/", item["downloadURL"])
    return m.group(1) if m else "unknown"


def encode_terrain_rgb(h: np.ndarray) -> bytes:
    v = np.clip(np.round((h.astype(np.float64) + 10000.0) * 10.0), 0, 2 ** 24 - 1).astype(np.uint32)
    rgb = np.stack([(v >> 16) & 255, (v >> 8) & 255, v & 255]).astype(np.uint8)
    return encode(rgb, "PNG", ["ZLEVEL=9"])


def build(boundary: ogr.Geometry, extent: list[float], cache: Path, work: Path,
          out: Path, cfg: dict, slug: str) -> dict:
    folder = cache / "terrain" / slug
    lat = (extent[1] + extent[3]) / 2
    zmin = int(cfg.get("min_zoom", 8))
    # The low zooms' tiles reach far past the resort: cover all of them.
    wide_merc = aligned_bounds(zmin, bbox_to_merc(extent))
    wide_bbox = merc_to_bbox(wide_merc)
    wide_res = max(pixel_size(10, TILE_PX), pixel_size(zmin + 2, TILE_PX))

    log("terrain: looking up USGS 3DEP products")
    cells = latest_13_cells(wide_bbox, cache)
    if not cells:
        raise SystemExit("no USGS 1/3 arc-second DEM for this area (3DEP is US-only)")
    lidar = [] if cfg.get("lidar") is False else sorted(
        tnm_products(DS_1M, extent, cache), key=lambda t: t["publicationDate"])
    zmax = int(cfg.get("max_zoom") or (14 if lidar else 13))
    fine_cells = latest_13_cells(extent, cache)

    # Three layers, coarse to fine. Every tile from z(mid) up lies inside the
    # 10 m layer, so nothing coarser is ever stretched over a zoomed-in tile.
    zmid = max(zmin, min(11, zmax))
    mid_merc = aligned_bounds(zmid, bbox_to_merc(extent))
    mid_cells = latest_13_cells(merc_to_bbox(mid_merc), cache)
    mid_res = pixel_size(13, TILE_PX)  # ~10 m, the DEM's own detail
    fine, info = fine_mosaic(folder, boundary, extent, zmax, fine_cells, lidar)
    mid = dem_mosaic(folder, "mid", mid_merc, mid_cells, mid_res, "bilinear")
    coarse = dem_mosaic(folder, "coarse", wide_merc, cells, wide_res, "average")
    layers = [(gdal.Open(str(coarse)), wide_res), (gdal.Open(str(mid)), mid_res)]
    fine_ds, fine_res = gdal.Open(str(fine)), pixel_size(zmax, TILE_PX)

    def layer(ds, src_res, z, x, y, bands=1):
        # Stretching a coarser layer: interpolate. Shrinking a finer one: average.
        resample = "bilinear" if src_res >= pixel_size(z, TILE_PX) * 0.99 else "average"
        return warp_tile([ds], z, x, y, TILE_PX, bands, resample, gdal.GDT_Float32,
                         nodata=NODATA, src_nodata=NODATA)

    def render(z, x, y):
        arr = None
        for ds, src_res in reversed(layers):  # 10 m first; coarse only for what it misses
            a = layer(ds, src_res, z, x, y)[0]
            arr = a if arr is None else np.where(arr <= NODATA / 2, a, arr)
            if (arr > NODATA / 2).all():
                break
        f, wt = layer(fine_ds, fine_res, z, x, y, bands=2)
        has = f > NODATA / 2
        wt = np.where(has, np.clip(wt, 0, 1), 0)
        base_ok = arr > NODATA / 2
        arr = np.where(has & base_ok, wt * f + (1 - wt) * arr, np.where(has, f, arr))
        bad = arr <= NODATA / 2
        if bad.all():
            return None
        if bad.any():
            mem = gdal.GetDriverByName("MEM").Create("", TILE_PX, TILE_PX, 1, gdal.GDT_Float32)
            band = mem.GetRasterBand(1)
            band.SetNoDataValue(NODATA)
            band.WriteArray(arr)
            gdal.FillNodata(band, None, maxSearchDist=TILE_PX * 2, smoothingIterations=0,
                            options=["TEMP_FILE_DRIVER=MEM"])
            arr = band.ReadAsArray()
            arr[arr <= NODATA / 2] = float(np.median(arr[~bad]))
        return encode_terrain_rgb(arr)

    w, s, e, n = extent
    meta = {
        "name": "terrain", "format": "png", "type": "baselayer",
        "minzoom": zmin, "maxzoom": zmax,
        "bounds": f"{w:.6f},{s:.6f},{e:.6f},{n:.6f}",
        "center": f"{(w + e) / 2:.6f},{(s + n) / 2:.6f},{zmax - 2}",
        "encoding": "mapbox", "tile_size": TILE_PX,
        "attribution": "U.S. Geological Survey, 3D Elevation Program",
        "description": "Terrain-RGB (Mapbox encoding), 512 px tiles",
    }
    log(f"terrain: tiling z{zmin}-z{zmax} (512 px, ~{ground_res(zmax, TILE_PX, lat):.1f} m/px at max zoom)")
    per_zoom = build_pmtiles(out, work, meta, range(zmin, zmax + 1), bbox_to_merc(extent), render)
    prune(folder, [fine, fine.with_suffix(".json"), mid, coarse])
    info["manifest"] = {"tile_size": TILE_PX, "minzoom": zmin, "maxzoom": zmax, "encoding": "mapbox"}
    info.update({
        "min_zoom": zmin, "max_zoom": zmax, "tile_px": TILE_PX,
        "ground_res_m_at_max_zoom": round(ground_res(zmax, TILE_PX, lat), 2),
        "dem_10m_files": [c["downloadURL"] for c in fine_cells],
        "per_zoom": per_zoom,
    })
    return info
