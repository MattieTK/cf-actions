#!/usr/bin/env bash
# Baseline for the synthetic suites: plain `vitest run` in a container pinned to N cores, which
# is what a CI job on an N-vCPU runner does. Usage: bench/baseline.sh <cpu|io> <cores>
set -euo pipefail
suite="$1"
cores="$2"
here="$(cd "$(dirname "$0")" && pwd)"
docker run --rm -e VITEST_ARGS="${VITEST_ARGS:-}" --cpuset-cpus="0-$((cores - 1))" \
  -v farm-bench-work:/work -v "$here/suites/$suite:/suite:ro" node:22-slim sh -c '
    cd /work
    [ -d node_modules/vitest ] || npm install --silent --no-audit --no-fund vitest@4.1.11 >/dev/null 2>&1
    rm -rf tests && mkdir tests && cp /suite/*.test.ts tests/
    echo "cores visible: $(nproc)"
    start=$(date +%s%N)
    npx vitest run --root tests ${VITEST_ARGS:-} 2>&1 | tail -6
    echo "wall ms: $(( ($(date +%s%N) - start) / 1000000 ))"
  '
