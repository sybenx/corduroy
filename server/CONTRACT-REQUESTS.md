# Contract requests from the server

## 1. Let a day top-up drop track points (low priority)

**What:** a `removed_points` (or `replaced_riders`) field on `Day` when
`since` is used, or a rule that a `day_updated` after a Garmin import means
"refetch this rider's track in full".

**Why:** track processing can hide phone fixes once a Garmin file covers the
same time (Garmin is preferred). A top-up with `since` can add and re-value
points (same `t`, merge by `t`), but it has no way to say "these phone fixes
are no longer part of the track".

**What breaks without it:** a map that only tops up after a FIT import keeps
the old phone fixes next to the Garmin ones until it reloads the day. A full
fetch is always right. The server works around it for now by sending the
re-valued points again, and nothing is removed.
