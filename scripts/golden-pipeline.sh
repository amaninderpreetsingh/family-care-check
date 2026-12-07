#!/usr/bin/env bash
# Runs the whole ETL on frozen files into a fresh local database, then serves the pages it made.
#   bash scripts/golden-pipeline.sh PORT      # after npm run build
# e2e/pipeline/golden.spec.ts starts it. No seeds: every page here comes from the ETL.
set -euo pipefail
cd "$(dirname "$0")/.."

# Only ever the local config.
unset FCC_WRANGLER_CONFIG CLOUDFLARE_ENV CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID

port="$1"
state="$PWD/.wrangler/golden"

# CI's e2e job has no uv, but its image has pipx.
if command -v uv >/dev/null; then uv=(uv); else uv=(pipx run --spec uv==0.13.9 uv); fi

rm -rf "$state"
CI=1 node_modules/.bin/wrangler d1 migrations apply DB --local --persist-to "$state"
(cd etl && FCC_GOLDEN_D1="$state" "${uv[@]}" run --locked pytest -q tests/test_pipeline_golden.py)

exec node_modules/.bin/wrangler dev \
  --config dist/server/wrangler.json \
  --ip 127.0.0.1 --port "$port" --inspector-port 0 \
  --persist-to "$state" \
  --env-file "$PWD/.dev.vars.example" \
  --var ENVIRONMENT:test \
  --var "SITE_URL:http://127.0.0.1:$port" \
  --show-interactive-dev-session=false
