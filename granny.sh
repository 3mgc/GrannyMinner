#!/usr/bin/env bash
set -euo pipefail

BOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_HOST="${1:-}"
BACKEND_PORT="${2:-}"
PROXY_PORT=25568

if [ -z "$BACKEND_HOST" ]; then
  read -r -p "IP del servidor: " BACKEND_HOST
fi
if [ -z "$BACKEND_HOST" ]; then
  echo "Error: debes ingresar una IP o dominio de servidor."
  exit 1
fi
if [ -z "$BACKEND_PORT" ]; then
  read -r -p "Puerto (Enter = 25565): " BACKEND_PORT
  BACKEND_PORT="${BACKEND_PORT:-25565}"
fi

echo "Iniciando ViaProxy (26.1 <-> ${BACKEND_HOST}:${BACKEND_PORT})..."
(
  cd "$BOT_DIR/viaproxy"
  exec java -jar ViaProxy-3.5.0.jar cli \
    --bind-address "127.0.0.1:${PROXY_PORT}" \
    --backend-address "${BACKEND_HOST}:${BACKEND_PORT}" \
    --auth-method NONE \
    --chat-signing false
) >/tmp/viaproxy-mc-bot.log 2>&1 &
PROXY_PID=$!

cleanup() {
  echo ""
  echo "Cerrando ViaProxy..."
  kill "$PROXY_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

for _ in $(seq 1 30); do
  if ss -tln 2>/dev/null | grep -q ":${PROXY_PORT} "; then
    break
  fi
  sleep 0.5
done

echo "Iniciando GrannyMinner (modo solo terminal)..."
cd "$BOT_DIR"
node granny-swarm.js
