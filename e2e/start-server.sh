#!/usr/bin/env bash
set -euo pipefail

PORT="${E2E_PORT:-8793}"
DATA_DIR="$(mktemp -d)"
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; fi
  rm -rf "$DATA_DIR"
}
trap cleanup EXIT INT TERM

if [ "${E2E_SKIP_BUILD:-0}" != "1" ]; then
  pnpm build >/dev/null
fi

pnpm exec wrangler d1 execute trading-journal-db --local --persist-to "$DATA_DIR" --file=./schema.sql >/dev/null
pnpm exec wrangler d1 migrations apply trading-journal-db --local --persist-to "$DATA_DIR" >/dev/null

pnpm exec wrangler dev --port "$PORT" --persist-to "$DATA_DIR" --local \
  --show-interactive-dev-session=false \
  --var SETUP_TOKEN:e2e-setup-token \
  --var CONFIG_ENCRYPTION_KEY:0123456789abcdef0123456789abcdef &
SERVER_PID=$!
wait "$SERVER_PID"
