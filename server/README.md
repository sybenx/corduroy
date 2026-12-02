# Corduroy server

One Node process with one SQLite file. It takes the riders' pings, tracks,
events and chat, works tracks into runs and lifts, and serves the web map,
the resort map packages and the Android app. The API is
`../schema/openapi.yaml`; requests are checked against that file itself.

## Run it locally

```bash
npm ci
npm run build
DATA_DIR=./data PORT=8080 node dist/server.js
```

Tests: `npm test` (vitest, no network, no Docker).

After the contract changes: `npm run gen` (copies `schema/openapi.yaml` into
`src/generated/openapi.json` and regenerates `src/generated/api.ts`), then
build and test.

### Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `8080` | Listen port. |
| `DATA_DIR` | `./data` (`/data` in the image) | Database, `secret.key`, `packages/`, `apk/`. |
| `WEB_DIR` | `./web` (`/app/web` in the image) | Built web map. Unknown paths fall back to its `index.html`. Without it a placeholder page shows. |
| `TRUST_PROXY` | loopback and private networks | Which peers may set `X-Forwarded-For`. A list of addresses or CIDRs, or `true`/`false`. |
| `DEFAULT_GROUP_ID` | first group created | Group served when a read has no `?group=`. |
| `LOG_LEVEL` | `info` | `silent` to turn logs off. |
| `PROCESS_DEBOUNCE_MS` | `20000` | Track processing runs this long after a rider's last write to a day (at most `PROCESS_MAX_WAIT_MS`, 120 s, after the first). |
| `SSE_KEEPALIVE_MS` | `20000` | Comment line on open streams so proxies keep them. |
| `CODE_ATTEMPTS` / `CODE_WINDOW_MS` | `10` / 10 min | Wrong group codes allowed per address before `429`. |

## Deploy on xumbrel (Dockge)

The stack builds from a checkout of this repo and keeps everything in one
data folder.

1. In the Dockge console, clone the repo next to the stack, for example into
   the stack folder `corduroy/` as `corduroy/src`.
2. New stack `corduroy`, paste `server/compose.yaml`, and set in its `.env`:
   ```
   CORDUROY_SRC=./src
   CORDUROY_DATA=./data
   ```
3. Deploy. The map answers on port 7490: `http://xumbrel:7490`.

From a plain shell with Docker instead: `cd server && docker compose up -d --build`.

To update: `git pull` in the checkout, then rebuild and redeploy the stack.
The database moves forward by itself on start.

## Seed a trip (admin CLI)

Inside the container (`docker exec corduroy node dist/cli.js help` lists
everything). Group and resort accept an id or the exact name.

```bash
# The family group. Codes ignore case and surrounding spaces.
docker exec corduroy node dist/cli.js group create --name "Family" --code "<the code>"

# A resort from just a boundary (GeoJSON Polygon, MultiPolygon, Feature or
# FeatureCollection). Copy the file into the data folder first so the
# container can read it.
docker exec corduroy node dist/cli.js resort create --name "<Resort>" \
  --boundary /data/<boundary>.geojson --timezone America/Denver --lifts-close 16:00 --buffer-m 200

# Or a full package from the pipeline (folder with manifest.json, boundary,
# runs, lifts, optional terrain/imagery PMTiles). --id updates an existing
# resort in place, keeping its trips.
docker exec corduroy node dist/cli.js resort import --dir /data/import/<folder> [--id <resort id>]

docker exec corduroy node dist/cli.js trip create --group "Family" --resort "<Resort>" --start 2026-12-07 --end 2026-12-12

# Retune the trackers for one group without a reinstall (contract defaults otherwise).
docker exec corduroy node dist/cli.js group tunables --group "Family" --set live_interval_s=30
```

Lists: `group list`, `resort list`, `trip list`, `rider list`. A wrong code
can be changed with `group set-code`; phones that already joined keep working.

The Android app goes in `<data>/apk/corduroy.apk` and downloads from `/corduroy.apk`.

## Fake riders for the map

```bash
npx tsx scripts/simulate-rider.ts --server http://localhost:8080 --code "<the code>" --name "Sim 1" --backfill-min 60
```

Joins (the same name is the same rider on every run), uploads an hour of laps
inside the current trip's boundary, then keeps riding live: pings every
`live_interval_s`, a batch every minute, jumps and pauses as events. `--once`
stops after the backfill. Ctrl-C sends the last batch and a stopped ping.

## How it fits together

- `src/app.ts`: routes. `src/ingest.ts`: points, events, live pings,
  OwnTracks, staleness. `src/day.ts`: the day read. `src/hub.ts`: the live
  stream. `src/store.ts`: groups, riders, devices, resorts, trips.
- Times are placed in the trip whose dates (in the resort's timezone) cover
  them; anything outside every trip is counted as `dropped`. OwnTracks points
  outside the boundary plus buffer are dropped too.
- Points are keyed by rider, source and time, so a live fix and the same fix
  in a later batch are stored once. Batch ids, event ids and device ids make
  retries safe.
- `src/processor.ts` calls `processRiderDay` from `src/processing/` for a
  rider's day after writes settle, stores segments and stats, and tells open
  maps with `day_updated`. If processing fails, ingest and the raw track
  keep working.
- Every stored row carries a change number; a day's `cursor` is the latest
  one, so `?since=` returns only what changed after it.
