# Contract requests from the web map

Changes the map would like in `schema/openapi.yaml`. None block phase 1.

## 1. `LastSeen.state_since` (nice to have)

**What:** `state_since` (TimeMs): when the rider entered the current `state`.

**Why:** the rider card wants "On a break for 12 min" and "Stopped at 2:40".
`LastSeen.t` is the last ping, which a paused rider sends again and again, so
it cannot say how long the break has been. The map could dig it out of the
day's `events`, but only after the day loads and only for today.
