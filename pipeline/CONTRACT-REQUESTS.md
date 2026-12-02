# Contract requests from the pipeline

None open. The pipeline writes `manifest.json` to match `ResortPackage` in
`schema/openapi.yaml` v0.2.2.

Applied in 0.2.2 (asked for here first):

1. `PackageFile.tile_size`, `minzoom`, `maxzoom` on tile archives and
   `encoding: mapbox` on terrain. The pipeline sets them on `terrain` and
   `imagery` (512 px tiles, MapLibre's default).
2. The shape and properties of `boundary.geojson`, `runs.geojson` and
   `lifts.geojson`, and `osm_id` as `way/<n>` or `relation/<n>`. Runs carry
   both `piste:difficulty` and `difficulty` with the same value.
3. The server owns `resort` (it fills id, name and package_version from its
   own records) and rewrites each bare-file-name `url` to
   `/packages/<id>/<file>`. The pipeline's own `resort.id` is the config's
   `id`, else a stable UUIDv5 of the slug.
