#!/usr/bin/env bash
# Run the Corduroy map pipeline in Docker.
#
#   pipeline/run.sh build pipeline/resorts/vail.json
#   pipeline/run.sh build --boundary ~/somewhere/area.geojson --name "Test area" --timezone America/Denver
#
# Downloads are cached in $CORDUROY_CACHE (default ~/corduroy-data/pipeline-cache),
# packages land in $CORDUROY_OUT (default ~/corduroy-data/packages/<slug>/).
# Every file named on the command line (and a config's boundary file) is mounted
# read-only at its own path, so files outside the repo work as they are.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
image="${CORDUROY_PIPELINE_IMAGE:-corduroy-pipeline:dev}"
cache="${CORDUROY_CACHE:-$HOME/corduroy-data/pipeline-cache}"
out="${CORDUROY_OUT:-$HOME/corduroy-data/packages}"
mkdir -p "$cache" "$out"

# Build every time so code changes always reach the image; with nothing
# changed, the cached layers make this take about a second.
[[ "${1:-}" == "--rebuild-image" ]] && shift  # old flag, no longer needed
docker build -q -t "$image" "$here" >/dev/null

abspath() { (cd "$(dirname "$1")" && echo "$(pwd)/$(basename "$1")"); }

mounts=(-v "$cache:$cache" -v "$out:$out")
args=()
seen="|"
add_mount() {  # bash 3 compatible (macOS)
  local dir; dir="$(dirname "$1")"
  case "$seen" in *"|$dir|"*) ;; *) mounts+=(-v "$dir:$dir:ro"); seen="$seen$dir|" ;; esac
}
for a in "$@"; do
  if [[ -f "$a" ]]; then
    p="$(abspath "$a")"
    add_mount "$p"
    args+=("$p")
    if [[ "$p" == *.json ]]; then
      # A config's boundary file, relative to the config.
      bf="$(python3 -I -c 'import json,sys,os
c=json.load(open(sys.argv[1])); f=(c.get("boundary") or {}).get("file")
print(os.path.normpath(os.path.join(os.path.dirname(sys.argv[1]), f)) if f else "")' "$p" 2>/dev/null || true)"
      [[ -n "$bf" && -f "$bf" ]] && add_mount "$bf"
    fi
  else
    args+=("$a")
  fi
done

exec docker run --rm --cpus 2 \
  --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -e CORDUROY_CACHE="$cache" -e CORDUROY_OUT="$out" \
  "${mounts[@]}" "$image" ${args[@]+"${args[@]}"}  # bash 3.2: empty array under set -u
