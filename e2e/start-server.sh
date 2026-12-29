#!/usr/bin/env bash
set -euo pipefail

PORT="${E2E_PORT:-8793}"
DATA_DIR="$(mktemp -d)"
SERVER_PID=""

collect_descendants() {
  local pid="$1" child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    echo "$child"
    collect_descendants "$child"
  done
}

cleanup() {
  trap - EXIT INT TERM
  if [ -n "$SERVER_PID" ]; then
    local children
    children="$(collect_descendants "$SERVER_PID" | tr '\n' ' ')"
    # 先杀子进程（workerd / esbuild），再杀 node 主进程，避免孤儿进程继续占用端口与已删除的 D1 文件。
    for pid in $children $SERVER_PID; do kill -TERM "$pid" 2>/dev/null || true; done
    sleep 1
    for pid in $children $SERVER_PID; do kill -KILL "$pid" 2>/dev/null || true; done
  fi
  rm -rf "$DATA_DIR"
}
trap cleanup EXIT INT TERM

if [ "${E2E_SKIP_BUILD:-0}" != "1" ]; then
  pnpm build
fi

# 直接调用 node 入口，不经过多层 pnpm exec 包装，确保退出时子进程能被完整回收。
WRANGLER=(node --import "$(pwd)/e2e/wrangler-loopback-guard.mjs" ./node_modules/wrangler/bin/wrangler.js)

"${WRANGLER[@]}" d1 execute trading-journal-db --local --persist-to "$DATA_DIR" --file=./schema.sql
"${WRANGLER[@]}" d1 migrations apply trading-journal-db --local --persist-to "$DATA_DIR"

"${WRANGLER[@]}" dev --port "$PORT" --persist-to "$DATA_DIR" --local \
  --show-interactive-dev-session=false \
  --var SETUP_TOKEN:e2e-setup-token \
  --var CONFIG_ENCRYPTION_KEY:0123456789abcdef0123456789abcdef &
SERVER_PID=$!
wait "$SERVER_PID"
