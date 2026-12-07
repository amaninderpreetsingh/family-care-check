#!/usr/bin/env bash
# Proves every gate can fail: plants one error per gate on a throwaway branch,
# checks the gate fails because of it, cleans up, then checks all gates pass.
# Needs a clean tree, `npm ci`, `npx playwright install chromium` and `cd etl && uv sync`.
set -uo pipefail
cd "$(dirname "$0")/.."
PATH="$PWD/etl/.venv/bin:$PATH"

if [ -n "$(git status --porcelain)" ]; then
  echo "Commit your changes first: this script needs a clean tree." >&2
  exit 2
fi

start="$(git symbolic-ref --quiet --short HEAD || git rev-parse HEAD)"
branch="verify-gates-$$"
log="$(mktemp)"
planted=""
bad=0

cleanup() {
  [ -n "$planted" ] && rm -f "$planted"
  git switch --quiet "$start" 2>/dev/null || git switch --quiet --detach "$start"
  git branch --quiet -D "$branch"
  rm -f "$log"
}
git switch --quiet -c "$branch" || exit 2
trap cleanup EXIT
trap 'exit 130' INT TERM

# must_fail <label> <gate> <file to plant> <its content> <text the gate must print>
must_fail() {
  planted="$3"
  if [ -e "$planted" ]; then
    echo "$planted already exists" >&2
    planted=""
    exit 2
  fi
  printf '%s\n' "$4" >"$planted"
  if bash -c "$2" >"$log" 2>&1; then
    echo "BAD   $1: the gate passed with a planted error"
    bad=1
  elif ! grep -q -- "$5" "$log"; then
    echo "BAD   $1: the gate failed, but not because of the planted error"
    tail -30 "$log"
    bad=1
  else
    echo "ok    $1: fails on a planted error"
  fi
  rm -f "$planted"
  planted=""
}

must_pass() {
  if bash -c "$1" >"$log" 2>&1; then
    echo "ok    $1: passes"
  else
    echo "BAD   $1: fails on clean code"
    tail -40 "$log"
    bad=1
  fi
}

must_fail 'typecheck (ts)' 'npm run typecheck' src/lib/planted.ts \
  "export const planted: number = 'text';" 'planted.ts'
must_fail 'typecheck (astro)' 'npm run typecheck' src/components/Planted.astro \
  $'---\nconst planted: number = "text";\n---\n<p>{planted}</p>' 'Planted.astro'
must_fail 'lint (eslint)' 'npm run lint' src/lib/planted.ts \
  'const planted = 1;' 'no-unused-vars'
must_fail 'lint (env rule)' 'npm run lint' src/lib/planted.ts \
  "export { env } from 'cloudflare:workers';" 'no-restricted-imports'
must_fail 'lint (hex colour)' 'npm run lint' src/styles/planted.css \
  '.planted { color: #ff0000; }' 'color-no-hex'
must_fail 'lint (gradient)' 'npm run lint' src/styles/planted.css \
  '.planted { background: linear-gradient(red, blue); }' 'function-disallowed-list'
must_fail 'test (unit)' 'npm test' tests/unit/planted.test.ts \
  "import { expect, test } from 'vitest'; test('planted unit', () => { expect(1).toBe(2); });" 'planted unit'
must_fail 'test (worker)' 'npm test' tests/worker/planted.test.ts \
  "import { expect, test } from 'vitest'; test('planted worker', () => { expect(1).toBe(2); });" 'planted worker'
must_fail 'build' 'npm run build' src/pages/planted.ts \
  "import './planted-missing-module'; export const GET = () => new Response('x');" 'planted-missing-module'
must_fail 'playwright' 'npx playwright test e2e/planted.spec.ts' e2e/planted.spec.ts \
  "import { expect, test } from '@playwright/test'; test('planted e2e', () => { expect(1).toBe(2); });" 'planted e2e'
must_fail 'pytest' 'cd etl && pytest' etl/tests/test_planted.py \
  'def test_planted(): assert 1 == 2' 'test_planted'

for gate in 'npm run typecheck' 'npm run lint' 'npm test' 'npm run build' 'npx playwright test' 'cd etl && pytest'; do
  must_pass "$gate"
done

[ "$bad" -eq 0 ] && echo 'All gates work.'
exit "$bad"
