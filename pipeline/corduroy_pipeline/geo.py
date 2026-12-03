"""Geometry helpers on top of OGR (no extra geometry libraries needed)."""

from __future__ import annotations

import json
from pathlib import Path

from osgeo import ogr, osr

ogr.UseExceptions()
osr.UseExceptions()


def wgs84() -> osr.SpatialReference:
    s = osr.SpatialReference()
    s.ImportFromEPSG(4326)
    s.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return s


def local_meters(lon: float, lat: float) -> osr.SpatialReference:
    s = osr.SpatialReference()
    s.ImportFromProj4(f"+proj=aeqd +lat_0={lat} +lon_0={lon} +datum=WGS84 +units=m +no_defs")
    s.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return s


def from_geojson(obj: dict) -> ogr.Geometry:
    return ogr.CreateGeometryFromJson(json.dumps(obj))


def polygons_from_geojson_file(path: Path) -> ogr.Geometry:
    """Union of every Polygon/MultiPolygon in a GeoJSON file (FeatureCollection,
    Feature or bare geometry)."""
    data = json.loads(Path(path).read_text())
    geoms = []
    if data.get("type") == "FeatureCollection":
        geoms = [f.get("geometry") for f in data.get("features", [])]
    elif data.get("type") == "Feature":
        geoms = [data.get("geometry")]
    else:
        geoms = [data]
    out = None
    for g in geoms:
        if not g or g.get("type") not in ("Polygon", "MultiPolygon"):
            continue
        geom = from_geojson(g)
        if not geom.IsValid():
            geom = geom.MakeValid()
        out = geom if out is None else out.Union(geom)
    if out is None or out.IsEmpty():
        raise SystemExit(f"{path}: no Polygon or MultiPolygon found")
    return out


def to_geojson(geom: ogr.Geometry, precision: int = 7) -> dict:
    return json.loads(geom.ExportToJson([f"COORDINATE_PRECISION={precision}"]))


def bbox(geom: ogr.Geometry) -> list[float]:
    minx, maxx, miny, maxy = geom.GetEnvelope()
    return [minx, miny, maxx, maxy]


def centroid_lonlat(geom: ogr.Geometry) -> tuple[float, float]:
    b = bbox(geom)
    return (b[0] + b[2]) / 2, (b[1] + b[3]) / 2


def buffer_m(geom: ogr.Geometry, meters: float) -> ogr.Geometry:
    """Buffer a lon/lat geometry by a distance in meters."""
    if meters <= 0:
        return geom.Clone()
    lon, lat = centroid_lonlat(geom)
    src, dst = wgs84(), local_meters(lon, lat)
    g = geom.Clone()
    g.Transform(osr.CoordinateTransformation(src, dst))
    g = g.Buffer(meters, 16)
    g.Transform(osr.CoordinateTransformation(dst, src))
    return g


def area_km2(geom: ogr.Geometry) -> float:
    lon, lat = centroid_lonlat(geom)
    g = geom.Clone()
    g.Transform(osr.CoordinateTransformation(wgs84(), local_meters(lon, lat)))
    return g.GetArea() / 1e6


def bbox_polygon(b: list[float]) -> ogr.Geometry:
    ring = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in ((b[0], b[1]), (b[2], b[1]), (b[2], b[3]), (b[0], b[3]), (b[0], b[1])):
        ring.AddPoint_2D(x, y)
    poly = ogr.Geometry(ogr.wkbPolygon)
    poly.AddGeometry(ring)
    return poly


def simplify_m(geom: ogr.Geometry, meters: float) -> ogr.Geometry:
    """Simplify a lon/lat geometry with a tolerance in meters, keeping it valid."""
    lon, lat = centroid_lonlat(geom)
    src, dst = wgs84(), local_meters(lon, lat)
    g = geom.Clone()
    g.Transform(osr.CoordinateTransformation(src, dst))
    g = g.SimplifyPreserveTopology(meters)
    if not g.IsValid():
        g = g.MakeValid()
    g.Transform(osr.CoordinateTransformation(dst, src))
    return g


def polygons_only(geom: ogr.Geometry) -> ogr.Geometry:
    """The polygon parts of a geometry as a MultiPolygon (clipping and
    MakeValid can leave stray lines or points)."""
    out = ogr.Geometry(ogr.wkbMultiPolygon)
    t = ogr.GT_Flatten(geom.GetGeometryType())
    if t == ogr.wkbPolygon:
        out.AddGeometry(geom)
    elif t in (ogr.wkbMultiPolygon, ogr.wkbGeometryCollection):
        for i in range(geom.GetGeometryCount()):
            sub = polygons_only(geom.GetGeometryRef(i))
            for j in range(sub.GetGeometryCount()):
                out.AddGeometry(sub.GetGeometryRef(j))
    return out
