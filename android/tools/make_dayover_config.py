"""Write a fake-server config whose day ends a few minutes from now.

    python3 android/tools/make_dayover_config.py android/tools/fake-config.json /tmp/dayover.json
    python3 android/tools/fake_server.py --config /tmp/dayover.json

Lifts close in 7 minutes (resort time), day over one minute later, and a
Paused tracker checks with GPS every 30 s, for emulator_faults_test.py dayover.
"""
import json, datetime, zoneinfo, sys
src, dst = sys.argv[1], sys.argv[2]
c = json.load(open(src))
now = datetime.datetime.now(zoneinfo.ZoneInfo(c["resort"]["timezone"]))
close = now + datetime.timedelta(minutes=7)
c["resort"]["lifts_close"] = close.strftime("%H:%M")
c["tunables"]["day_over_after_min"] = 1
c["tunables"]["paused_check_min_s"] = 30
c["tunables"]["paused_check_max_s"] = 30
c["tunables"]["gps_window_s"] = 20
json.dump(c, open(dst, "w"), indent=1)
print("lifts close", c["resort"]["lifts_close"], "day over +1 min")
