#!/usr/bin/env bash
set -euo pipefail

# Resolve symlinks so this script works when invoked via ~/.local/bin/gMine
SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
BOT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"

BACKEND_HOST=""
BACKEND_PORT=""
PROXY_PORT=25568
MODE="gui"
POSITIONAL=()

usage() {
  cat <<EOF
Uso: gMine [-s <servidor>] [-p <puerto>] [--gui|--tui]
     ./granny.sh [opciones] [servidor] [puerto]

Opciones:
  -s, --server <host>   IP o dominio del servidor Minecraft (opcional en GUI)
  -p, --port <puerto>   Puerto del servidor Minecraft (default: 25565)
      --gui             Abrir interfaz grafica (por defecto)
      --tui             Usar interfaz clasica en terminal
  -h, --help            Mostrar esta ayuda

Ejemplos:
  gMine                                   # Abre la GUI (puedes cambiar IP/Puerto o elegir Mundo LAN ahi)
  gMine -s mc.geits.info -p 225565        # Abre la GUI conectada a ese servidor
  gMine -s 127.0.0.1 -p 43659             # Conectar a mundo en solitario abierto en LAN
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -s|--server)
      BACKEND_HOST="${2:-}"
      shift 2
      ;;
    -p|--port)
      BACKEND_PORT="${2:-}"
      shift 2
      ;;
    --gui)
      MODE="gui"
      shift
      ;;
    --tui)
      MODE="tui"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Opcion desconocida: $1"
      usage
      exit 1
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

if [ -z "$BACKEND_HOST" ] && [ "${#POSITIONAL[@]}" -ge 1 ]; then
  BACKEND_HOST="${POSITIONAL[0]}"
fi
if [ -z "$BACKEND_PORT" ] && [ "${#POSITIONAL[@]}" -ge 2 ]; then
  BACKEND_PORT="${POSITIONAL[1]}"
fi

cd "$BOT_DIR"
export GMINE_PROXY_PORT="$PROXY_PORT"

# In GUI mode, granny-gui.js manages ViaProxy directly so you can switch IP/Port live inside the GUI!
if [ "$MODE" = "gui" ]; then
  [ -n "$BACKEND_HOST" ] && export GMINE_SERVER_HOST="$BACKEND_HOST"
  [ -n "$BACKEND_PORT" ] && export GMINE_SERVER_PORT="$BACKEND_PORT"
  export GMINE_MANAGE_PROXY="1"
  echo "Iniciando GrannyMinner (modo GUI)..."
  exec node granny-gui.js
fi

# Classic TUI mode: prompt in terminal if missing and manage ViaProxy here
if [ -z "$BACKEND_HOST" ]; then
  read -r -p "IP del servidor (127.0.0.1 para mundo LAN): " BACKEND_HOST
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
node granny-swarm.js
