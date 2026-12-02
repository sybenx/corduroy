# Corduroy web map

The one map: live riders, today's tracks, the resort's runs and lifts. Runs in
a browser, inside the Android app's WebView, and as an iPhone home-screen app.

Vite + TypeScript + Preact for the floating UI, MapLibre GL JS for the map,
`pmtiles` for terrain and imagery. Everything is bundled: no CDNs, no
third-party tile or font servers at run time.

## Build

```bash
cd web
npm install
npm run build        # type-checks, then writes dist/
```

The server serves `web/dist/` at `/` with SPA fallback. The map reads the
contract's endpoints on the same origin (`/api/...`) and the resort package
files from the URLs in `/api/resorts/{id}/package`.

## Develop without the server

```bash
npm run mock         # mock server on :8787, also serves dist/
npm run dev          # Vite on :5173, proxies /api, /packages to the mock
```

`dev/mock-server.mjs` answers with contract-shaped data for a made-up resort
("Juniper Ridge") and streams five simulated riders: three riding, one on a
break, one whose phone went quiet 26 minutes ago. Options:

| Env | Effect |
| --- | --- |
| `PORT=9000` | Different port. |
| `MOCK_SCENARIO=boundary-only` | Package with an empty runs and lifts list, like a quick test area. |
| `MOCK_SCENARIO=3d` | Adds made-up terrain and imagery PMTiles, built in memory at start (a few seconds). |
| `MOCK_PROXY=http://xumbrel:7490` | Serve `dist/` but pass `/api` and `/packages` to a real server. |
| `MOCK_PING_MS=45000` | Real ping rate (default 2 s so things move). |

Point the dev server at a real server instead: `CORDUROY_API=https://host npm run dev`.

## Screenshots

```bash
npm run build && npm run shots
```

Starts the mock, drives headless Chromium (Playwright, no visible window) at
phone (390x844) and desktop (1440x900) width, and writes
`docs/screenshots/*.png`. It also checks the token handover, the day top-up
after `day_updated`, that dots move with live pings, and that the map shows
Reconnecting when the server goes away and recovers when it returns (PASS/FAIL
lines). It closes the browser and the mock on exit, also on failure.

`node dev/probe.mjs <scenario> <width> <height> [rider | js:<code>]` opens one
headless page, runs one step and prints the camera state; handy for map bugs.

## How the page gets the token

Watching needs no token. A token only adds private photos and videos (and,
in phase 2, posting chat). The page looks for it in this order:

1. **URL fragment (Android WebView, links).** Load the map as
   `https://<host>/#token=<rider token>`. The page reads it once, stores it in
   `localStorage` (`corduroy.token`), and removes it from the address bar. The
   fragment never reaches the server or its logs. Other fragment parameters
   are kept.
2. **JavaScript call.** `window.Corduroy.setToken('<token>')` stores it and
   reconnects the live stream with it. `window.Corduroy.clearToken()` forgets
   it; `window.Corduroy.hasToken()` says whether one is stored. Handy from
   `WebView.evaluateJavascript` when the app gets a new token later.
3. **Web join (phase 2).** Typing the group code on the website stores the
   token the same way.

With a token the live stream is opened with `fetch` and an
`Authorization: Bearer` header; without one, plain `EventSource`. Reads send
the header too. If the server answers `401`, the page carries on without the
token.

The Android WebView needs `settings.domStorageEnabled = true` so the token
survives restarts; without it the page keeps it for that visit only.

## Resort packages

Read from `/api/resorts/{id}/package` (contract 0.2.2). Runs may be lines or
areas; color comes from `piste:difficulty` (falling back to `difficulty`), and
pistes whose `piste:type` is not `downhill` get a quiet dashed line. Terrain
and imagery use the manifest's `tile_size` (512 when absent), `minzoom`,
`maxzoom` and `encoding`. 3D switches on only after the first heights have
loaded, then the map tilts in.

## Optional URL parameters

- `?group=<uuid>` passes a group id to group-scoped reads (`/api/trips`,
  `/api/stream`). Omit it for the server's default group.

## Layout

| Path | What |
| --- | --- |
| `src/main.tsx` | Boot: token, map, UI, live data. |
| `src/live.ts` | Picks the trip, loads the resort and today, follows the stream, tops up on `day_updated`. |
| `src/stream.ts` | Live stream with reconnect and backoff. |
| `src/store.ts` | App state and track merging. |
| `src/map/` | Map style, resort layers, tracks, rider dots. |
| `src/ui/` | Floating UI (Preact). |
| `src/generated/api.ts` | Types from `schema/openapi.yaml` (`npm run gen`). |
| `public/glyphs/` | Map label font (Inter, OFL), prebuilt by `npm run glyphs`. |
| `dev/` | Mock server, screenshot script, glyph builder. |
