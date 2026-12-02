# Corduroy map package builder.
# GDAL (warping, PNG/WebP encoding), osmium (OSM filtering), pyosmium
# (geometry assembly) and the pmtiles CLI, all at pinned versions.
FROM ghcr.io/osgeo/gdal:ubuntu-small-3.12.4

ARG PMTILES_VERSION=1.31.2
ARG TARGETARCH

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      osmium-tool=1.16.0-1build1 \
      python3-pyosmium=3.7.0-1build1 \
      ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

RUN case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      arm64) PM_ARCH=arm64 ;; \
      amd64) PM_ARCH=x86_64 ;; \
      *) echo "unsupported arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/pmtiles.tgz \
      "https://github.com/protomaps/go-pmtiles/releases/download/v${PMTILES_VERSION}/go-pmtiles_${PMTILES_VERSION}_Linux_${PM_ARCH}.tar.gz" \
 && tar -xzf /tmp/pmtiles.tgz -C /usr/local/bin pmtiles \
 && rm /tmp/pmtiles.tgz \
 && pmtiles version

ENV GDAL_NUM_THREADS=2 \
    GDAL_CACHEMAX=512 \
    GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR \
    GDAL_HTTP_MULTIRANGE=YES \
    GDAL_HTTP_MERGE_CONSECUTIVE_RANGES=YES \
    GDAL_HTTP_MAX_RETRY=5 \
    GDAL_HTTP_RETRY_DELAY=2 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /opt/corduroy
COPY corduroy_pipeline ./corduroy_pipeline
COPY resorts ./resorts
ENV PYTHONPATH=/opt/corduroy
# Scratch files (if any tool writes to the working directory) go to /tmp.
WORKDIR /tmp

# Low priority: the build often shares a laptop with its owner.
ENTRYPOINT ["nice", "-n", "10", "python3", "-m", "corduroy_pipeline"]
CMD ["--help"]
