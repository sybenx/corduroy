"""Raster tiling: per-tile warps into encoded images, written to MBTiles, then
converted to a single PMTiles file with the pmtiles CLI."""

from __future__ import annotations

import sqlite3
import uuid
from pathlib import Path
from typing import Callable, Iterable

import numpy as np
from osgeo import gdal

from .util import log, run, tile_bounds, tile_range

gdal.UseExceptions()


def encode(arr: np.ndarray, driver: str, options: list[str]) -> bytes:
    """Encode a (bands, h, w) uint8 array as PNG or WEBP bytes via GDAL."""
    bands, h, w = arr.shape
    mem = gdal.GetDriverByName("MEM").Create("", w, h, bands, gdal.GDT_Byte)
    for i in range(bands):
        mem.GetRasterBand(i + 1).WriteArray(arr[i])
    path = f"/vsimem/{uuid.uuid4().hex}.{driver.lower()}"
    gdal.GetDriverByName(driver).CreateCopy(path, mem, options=options)
    mem = None
    f = gdal.VSIFOpenL(path, "rb")
    gdal.VSIFSeekL(f, 0, 2)
    size = gdal.VSIFTellL(f)
    gdal.VSIFSeekL(f, 0, 0)
    data = gdal.VSIFReadL(1, size, f)
    gdal.VSIFCloseL(f)
    gdal.Unlink(path)
    for aux in (path + ".aux.xml",):
        try:
            gdal.Unlink(aux)
        except RuntimeError:
            pass
    return bytes(data)


def warp_tile(sources: list, z: int, x: int, y: int, px: int, bands: int,
              resample: str, dtype=gdal.GDT_Byte, nodata=None, src_nodata=None,
              dst_alpha: bool = False) -> np.ndarray:
    """Warp sources into one EPSG:3857 tile; returns (bands, px, px)."""
    b = tile_bounds(z, x, y)
    opts = dict(format="MEM", outputBounds=b, width=px, height=px,
                dstSRS="EPSG:3857", resampleAlg=resample, outputType=dtype,
                multithread=False)
    if nodata is not None:
        opts["dstNodata"] = nodata
    if src_nodata is not None:
        opts["srcNodata"] = src_nodata
    if dst_alpha:
        opts["dstAlpha"] = True
    ds = gdal.Warp("", sources, **opts)
    arr = ds.ReadAsArray()
    if arr.ndim == 2:
        arr = arr[np.newaxis]
    return arr


class MBTiles:
    def __init__(self, path: Path, meta: dict):
        path.unlink(missing_ok=True)
        self.path = path
        self.db = sqlite3.connect(path)
        self.db.executescript("""
            CREATE TABLE metadata (name TEXT, value TEXT);
            CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER,
                                tile_row INTEGER, tile_data BLOB);
            CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row);
        """)
        self.db.executemany("INSERT INTO metadata VALUES (?, ?)",
                            [(k, str(v)) for k, v in meta.items()])
        self.count = 0
        self.bytes = 0

    def put(self, z: int, x: int, y: int, data: bytes) -> None:
        self.db.execute("INSERT OR REPLACE INTO tiles VALUES (?, ?, ?, ?)",
                        (z, x, (1 << z) - 1 - y, sqlite3.Binary(data)))
        self.count += 1
        self.bytes += len(data)
        if self.count % 200 == 0:
            self.db.commit()

    def close(self) -> None:
        self.db.commit()
        self.db.close()


def build_pmtiles(out: Path, work: Path, meta: dict, zooms: Iterable[int], merc_bounds,
                  render: Callable[[int, int, int], bytes | None]) -> dict:
    """Render every tile intersecting merc_bounds at each zoom and pack them."""
    mb_path = work / (out.stem + ".mbtiles")
    mb = MBTiles(mb_path, meta)
    per_zoom = {}
    for z in zooms:
        x0, y0, x1, y1 = tile_range(z, merc_bounds)
        n0, b0 = mb.count, mb.bytes
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                data = render(z, x, y)
                if data:
                    mb.put(z, x, y, data)
        per_zoom[z] = {"tiles": mb.count - n0, "bytes": mb.bytes - b0}
        log(f"  z{z}: {per_zoom[z]['tiles']} tiles, {per_zoom[z]['bytes'] / 1e6:.1f} MB")
    mb.close()
    out.unlink(missing_ok=True)
    run(["pmtiles", "convert", "--quiet", mb_path, out])
    mb_path.unlink()
    return per_zoom
