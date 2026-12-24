#!/bin/bash
# Runs the E2E tests the way CI does: production build, a real Node-RED and the HTTP server.
# Needs a `node-red` command. Ports: NODERED_PORT (1880) and MCP_PORT (3000).
set -euo pipefail
cd "$(dirname "$0")/.."
y() { node .yarn/releases/yarn-stable-temp.cjs "$@"; }
nr="http://127.0.0.1:${NODERED_PORT:-1880}"
export MCP_PORT="${MCP_PORT:-3000}"
work=$(mktemp -d)
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT

wait_for() {
  for _ in $(seq 60); do curl -sf -o /dev/null "$1" && return 0; sleep 1; done
  echo "No answer from $1. Logs: $work"
  return 1
}

for url in "$nr" "http://localhost:$MCP_PORT"; do
  if curl -s -o /dev/null "$url"; then
    echo "Something already answers at $url. Stop it, or set NODERED_PORT and MCP_PORT."
    exit 1
  fi
done

y build:prod
node-red --userDir "$work/node-red" --port "${NODERED_PORT:-1880}" > "$work/node-red.log" 2>&1 &
pids+=($!)
wait_for "$nr"

NODE_ENV=test NODERED_SKIP_CREDENTIAL_VALIDATION=true MCP_TRANSPORT=http HTTP_ENABLED=true \
  NODERED_URL="$nr" PORT="$MCP_PORT" JWT_SECRET="$(openssl rand -hex 32)" \
  CORS_ORIGIN="http://localhost:3000,http://localhost:$MCP_PORT" \
  node dist/index.mjs > "$work/mcp-server.log" 2>&1 &
pids+=($!)
wait_for "http://localhost:$MCP_PORT/health"

NODERED_URL="$nr" BASE_URL="http://localhost:$MCP_PORT" y test:e2e
