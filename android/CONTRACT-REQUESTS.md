# Contract requests from the Android app

Contract 0.2.1 is unchanged. These are what the Android tracker would like
added, why, and how it works around each one today.

## 1. Three more tunables

The tracker reads these from `Tunables` when the server sends them, and uses
the defaults below until then. Nothing breaks if they never come.

| Name | Default | What it tunes |
| --- | --- | --- |
| `still_radius_m` | 25 | Moving less than this (or the two fixes' accuracy added up, if larger) counts as still. Decides when Riding becomes Paused. |
| `paused_probe_s` | 600 | While Paused, turn GPS on this often for a quick look, in case the motion sensor missed a start (a lift restarting after a long hold is smooth enough to miss). |
| `probe_window_s` | 45 | Longest one such look keeps GPS on. It ends sooner as soon as one clear fix arrives. |

Why: the rule is that no timing or threshold is compiled in, and these three
trade battery against missed track just like the existing ones. Suggested
change: add them to `Tunables` as optional integers/numbers with these
defaults (optional, so older servers and the iPhone tracker are unaffected).

## 2. A way to say "this phone can't record right now"

A day can be interrupted by things that are not one of the four
`StopReason`s: location permission taken away, location switched off, or
Android refusing to restart the tracker in the background. Today the app
keeps its local state, shows the rider a notification and a banner, and
resumes on its own once fixed; the server only sees the pings stop (the rider
goes `stale`).

Suggested change: an optional `fault` on `LivePing` and on `state` events,
one of `location_off`, `no_permission`, `restart_blocked`, sent once when it
happens (the phone is usually still online). The map could then say "Aaron's
phone can't record" instead of showing an old dot. Not needed for the trip.

## 3. Web map inside the app (not an OpenAPI change; matches web/README.md)

MAPS loads `<server>/#token=<rider token>` in a full-screen WebView with
DOM storage on, then calls `window.Corduroy.setToken(token)` once each page
has loaded. Save buttons go through Android's DownloadManager with the URL
exactly as the page gives it. Links to other sites open in the browser.

## How the Android tracker reads the rules (for the iPhone tracker to match)

- Outside: a fix counts only when `acc <= outside_min_accuracy_m`. A good fix
  outside boundary plus buffer starts the timer, a good fix inside clears it,
  rough fixes do neither. Stop when the timer reaches `outside_stop_s` (also
  while Paused, so parking outside stops it).
- Points and the live ping `fix` are only ever positions inside boundary plus
  buffer; while outside, a riding ping carries the last inside fix.
- Riding becomes Paused when GPS shows no movement past `still_radius_m` for
  `pause_after_still_s`, including when GPS finds nothing at all (indoors).
- Day over is lifts-close plus `day_over_after_min` on the resort-local date
  START was tapped, in the resort's timezone; START after that is refused.
- Battery rules ignore the thresholds while the phone is charging.
- A `state` event with the same state is sent when `low_power` turns on or
  off, so the map can show when a phone dropped to battery saver.
