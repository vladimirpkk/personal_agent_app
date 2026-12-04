#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Optional local overrides (gitignored)
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

DATA_DIR="${DATA_DIR:-$SCRIPT_DIR/data}"
RUN_DIR="$DATA_DIR/run"
LOG_DIR="$DATA_DIR/logs"
GW_DATA_DIR="${LARK_GATEWAY_DATA_DIR:-$DATA_DIR/lark-gateway}"

CONSOLE_HOST="${CONSOLE_HOST:-0.0.0.0}"
CONSOLE_PORT="${CONSOLE_PORT:-8780}"
GW_HOST="127.0.0.1"
GW_PORT="${LARK_GATEWAY_PORT:-8781}"
GW_BIN="$SCRIPT_DIR/lark-gateway/.venv/bin/lark-gateway"

GW_PID_FILE="$RUN_DIR/lark-gateway.pid"
CORE_PID_FILE="$RUN_DIR/agent-core.pid"
GW_LOG="$LOG_DIR/lark-gateway.log"
CORE_LOG="$LOG_DIR/agent-core.log"
GW_TOKEN_FILE="$DATA_DIR/.gateway-token"

mkdir -p "$RUN_DIR" "$LOG_DIR" "$GW_DATA_DIR"

ensure_gw_token() {
  if [[ -n "${LARK_GATEWAY_TOKEN:-}" ]]; then
    return
  fi
  if [[ ! -f "$GW_TOKEN_FILE" ]]; then
    (umask 077 && node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))' > "$GW_TOKEN_FILE")
  fi
  LARK_GATEWAY_TOKEN="$(cat "$GW_TOKEN_FILE")"
  export LARK_GATEWAY_TOKEN
}

is_running() {
  local pid_file="$1"
  [[ -f "$pid_file" ]] || return 1
  local pid
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

wait_http_ok() {
  local url="$1"
  local tries="${2:-40}"
  for ((i = 0; i < tries; i++)); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
  done
  return 1
}

stop_one() {
  local name="$1"
  local pid_file="$2"
  if ! is_running "$pid_file"; then
    rm -f "$pid_file"
    echo "[$name] not running"
    return 0
  fi
  local pid
  pid="$(cat "$pid_file")"
  kill "$pid" 2>/dev/null || true
  for ((i = 0; i < 20; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$pid_file"
      echo "[$name] stopped (pid $pid)"
      return 0
    fi
    sleep 0.2
  done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$pid_file"
  echo "[$name] force stopped (pid $pid)"
}

cmd_start() {
  ensure_gw_token

  if [[ ! -x "$GW_BIN" ]]; then
    echo "ERROR: $GW_BIN not found. Install lark-gateway venv first (see lark-gateway/README.md)." >&2
    exit 1
  fi

  if [[ ! -f "$SCRIPT_DIR/dist/src/main.js" ]]; then
    echo "[build] compiling TypeScript..."
    npm run build >/dev/null
  fi

  # 1. Start lark-gateway (127.0.0.1 only)
  if is_running "$GW_PID_FILE"; then
    echo "[lark-gateway] already running (pid $(cat "$GW_PID_FILE"))"
  else
    nohup env LARK_GATEWAY_TOKEN="$LARK_GATEWAY_TOKEN" \
      "$GW_BIN" --data-dir "$GW_DATA_DIR" serve --host "$GW_HOST" --port "$GW_PORT" \
      >> "$GW_LOG" 2>&1 < /dev/null &
    echo $! > "$GW_PID_FILE"
    if wait_http_ok "http://$GW_HOST:$GW_PORT/health" 40; then
      echo "[lark-gateway] started on http://$GW_HOST:$GW_PORT (pid $(cat "$GW_PID_FILE"))"
    else
      echo "ERROR: lark-gateway failed to start. Recent log:" >&2
      tail -n 20 "$GW_LOG" >&2 || true
      exit 1
    fi
  fi

  # 2. Start personal_agent_app (agent-core + Audit Console)
  if is_running "$CORE_PID_FILE"; then
    echo "[agent-core] already running (pid $(cat "$CORE_PID_FILE"))"
  else
    nohup env \
      GATEWAY_MODE="http-ws" \
      LARK_GATEWAY_HTTP_URL="http://$GW_HOST:$GW_PORT" \
      LARK_GATEWAY_WS_URL="ws://$GW_HOST:$GW_PORT/ws/events" \
      LARK_GATEWAY_TOKEN="$LARK_GATEWAY_TOKEN" \
      DATA_DIR="$DATA_DIR" \
      CONSOLE_HOST="$CONSOLE_HOST" \
      CONSOLE_PORT="$CONSOLE_PORT" \
      ADMIN_TOKEN="${ADMIN_TOKEN:-}" \
      node "$SCRIPT_DIR/dist/src/main.js" \
      >> "$CORE_LOG" 2>&1 < /dev/null &
    echo $! > "$CORE_PID_FILE"
    if wait_http_ok "http://127.0.0.1:$CONSOLE_PORT/api/health" 40; then
      echo "[agent-core] started on http://$CONSOLE_HOST:$CONSOLE_PORT (pid $(cat "$CORE_PID_FILE"))"
    else
      echo "ERROR: agent-core failed to start (port $CONSOLE_PORT may be in use). Recent log:" >&2
      tail -n 20 "$CORE_LOG" >&2 || true
      exit 1
    fi
  fi

  local lan_ip
  lan_ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  echo ""
  echo "Ready! Open Audit Console in your browser:"
  if [[ -n "$lan_ip" && "$CONSOLE_HOST" == "0.0.0.0" ]]; then
    echo "  LAN URL  : http://$lan_ip:$CONSOLE_PORT"
  fi
  echo "  Local URL: http://127.0.0.1:$CONSOLE_PORT"
  echo "  Auth     : $([[ -n "${ADMIN_TOKEN:-}" ]] && echo "ADMIN_TOKEN enabled" || echo "disabled (set ADMIN_TOKEN in .env for LAN protection)")"
  echo "  Logs     : ./start.sh logs"
}

cmd_stop() {
  stop_one "agent-core" "$CORE_PID_FILE"
  stop_one "lark-gateway" "$GW_PID_FILE"
}

cmd_status() {
  if is_running "$GW_PID_FILE"; then
    echo "[lark-gateway] RUNNING (pid $(cat "$GW_PID_FILE"))"
    curl -fsS "http://$GW_HOST:$GW_PORT/health" 2>/dev/null && echo "" || true
  else
    echo "[lark-gateway] STOPPED"
  fi
  if is_running "$CORE_PID_FILE"; then
    echo "[agent-core]   RUNNING (pid $(cat "$CORE_PID_FILE"))"
    curl -fsS "http://127.0.0.1:$CONSOLE_PORT/api/health" 2>/dev/null && echo "" || true
  else
    echo "[agent-core]   STOPPED"
  fi
}

cmd_logs() {
  touch "$GW_LOG" "$CORE_LOG"
  tail -n 40 -f "$GW_LOG" "$CORE_LOG"
}

case "${1:-start}" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  *)
    echo "Usage: $0 [start|stop|restart|status|logs]" >&2
    exit 2
    ;;
esac
