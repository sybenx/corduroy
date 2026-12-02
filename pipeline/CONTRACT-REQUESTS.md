# Contract requests from the pipeline

The pipeline writes `manifest.json` to match `ResortPackage` in
`schema/openapi.yaml` v0.2.1 as it stands. These are changes it would like;
none are needed for the Vail build to work.

## 1. Tile size and zoom range on `PackageFile`

`terrain.pmtiles` and `imagery.pmtiles` use 512 px tiles (MapLibre's default
`tileSize` for both `raster` and `raster-dem`). A client that assumes 256 px
draws them at the wrong scale. The PMTiles header carries min and max zoom but
has no tile size field; the pipeline also writes `tile_size` into each
archive's JSON metadata, which clients can read but most will not look for.

Request: optional fields on `PackageFile`, set for tile archives only:

```yaml
tile_size: { type: integer, enum: [256, 512] }
minzoom: { type: integer }
maxzoom: { type: integer }
encoding: { type: string, enum: [mapbox], description: "raster-dem encoding, terrain only" }
```

## 2. Shape and properties of the GeoJSON files

`PackageFiles` describes the run properties as "osm_id, name, difficulty".
What the pipeline writes:

- `boundary.geojson`: a FeatureCollection with one Feature, properties
  `{name}`, geometry Polygon or MultiPolygon (the same geometry the server
  returns as `TrackerConfig.boundary`).
- `runs.geojson`: FeatureCollection of LineString, MultiLineString (OSM piste
  route relations), Polygon and MultiPolygon (piste areas). Properties:
  `osm_id`, `name`, `piste:type`, `piste:difficulty`, `difficulty` (copy of
  `piste:difficulty`, matching the contract's word), `piste:grooming`. Absent
  keys are omitted, not null.
- `lifts.geojson`: FeatureCollection of LineString. Properties: `osm_id`,
  `name`, `aerialway`. Pylons, stations and goods lifts are left out.
- `osm_id` is `way/<n>` or `relation/<n>`, the form OSM URLs use, so
  `Segment.osm_id` can be the same string.

Request: put this in the `PackageFiles` description, and pick one of
`difficulty` or `piste:difficulty` so the copy can go.

## 3. Who owns `resort.id`

`ResortPackage.resort.id` is required, but the resort's id belongs to the
server. The pipeline takes `id` from the resort config, else derives a stable
UUIDv5 from the slug. Request: say in the contract that the server fills
`resort` (id, package_version) from its own row when it serves the manifest,
and that `files[*].url` is relative to the manifest's own URL (the pipeline
writes bare file names such as `terrain.pmtiles`).
