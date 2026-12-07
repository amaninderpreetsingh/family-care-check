#!/usr/bin/env bash
# Builds the Worker and serves it on $ORCH_PORT with a fresh, seeded local database.
set -euo pipefail
cd "$(dirname "$0")/.."

# Only ever the local config.
unset FCC_WRANGLER_CONFIG CLOUDFLARE_ENV CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID

port="${ORCH_PORT:-4321}"
state=.wrangler/e2e

npm run build
rm -rf "$state"
node scripts/seed-local.mjs --persist-to "$state" --env-file .dev.vars.example

# A throwaway key pair for admin tests. Sign test Access tokens with the private
# JWK in .wrangler/e2e/access-key.json (RS256); the Worker gets the public half.
jwks="$(node scripts/e2e-access-key.mjs "$state/access-key.json")"

exec node_modules/.bin/wrangler dev \
  --config dist/server/wrangler.json \
  --ip 127.0.0.1 --port "$port" --inspector-port 0 \
  --persist-to "$state" \
  --env-file "$PWD/.dev.vars.example" \
  --var ENVIRONMENT:test \
  --var "SITE_URL:http://127.0.0.1:$port" \
  --var "ACCESS_TEST_JWKS:$jwks" \
  --show-interactive-dev-session=false
