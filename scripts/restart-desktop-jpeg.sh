#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Kill only real python workers (never match this script's argv).
while read -r pid args; do
  [[ "$args" == *zsh* || "$args" == *sandbox* ]] && continue
  if [[ "$args" == *"/.venv/bin/python -m uvicorn server.main:app"* ]]; then
    echo "stop uvicorn pid=$pid"
    kill "$pid" 2>/dev/null || true
  fi
  if [[ "$args" == *"/.venv/bin/python -m server.desktop"* ]]; then
    echo "stop desktop pid=$pid"
    kill "$pid" 2>/dev/null || true
  fi
done < <(ps -eo pid=,args=)

sleep 1
adb start-server >/dev/null
adb devices -l

export WEBKIT_DISABLE_COMPOSITING_MODE="${WEBKIT_DISABLE_COMPOSITING_MODE:-0}"

nohup .venv/bin/python -m uvicorn server.main:app --host 127.0.0.1 --port 9470 --log-level info \
  > /tmp/qa-uvicorn.log 2>&1 &
echo "uvicorn pid=$!"
for _ in $(seq 1 30); do
  if curl -sf http://127.0.0.1:9470/api/health >/dev/null; then
    break
  fi
  sleep 0.2
done
curl -sf http://127.0.0.1:9470/api/health
echo
curl -sf http://127.0.0.1:9470/api/devices | python3 -c 'import sys,json; d=json.load(sys.stdin); print("devices:", [x["name"] for x in d["devices"]])'

# Smoke JPEG for first android device
SERIAL="$(curl -sf http://127.0.0.1:9470/api/devices | python3 -c 'import sys,json; ds=json.load(sys.stdin)["devices"]; print(next(d["id"] for d in ds if d["platform"]=="android"))')"
echo "jpeg probe serial=$SERIAL"
.venv/bin/python - "$SERIAL" <<'PY'
import asyncio, sys, websockets
serial = sys.argv[1]
async def main():
    uri = f"ws://127.0.0.1:9470/ws/stream/{serial}?display=jpeg"
    async with websockets.connect(uri, max_size=None, open_timeout=30) as ws:
        for _ in range(4):
            msg = await asyncio.wait_for(ws.recv(), timeout=20)
            if isinstance(msg, str):
                print("json", msg[:240])
                continue
            print("pkt", msg[0], len(msg))
asyncio.run(main())
PY

nohup .venv/bin/python -m server.desktop > /tmp/qa-dashboard-desktop.log 2>&1 &
echo "desktop pid=$!"
sleep 2
pgrep -a -f '/.venv/bin/python -m (uvicorn server.main|server.desktop)' || true
echo "bundle:" "$(curl -sf http://127.0.0.1:9470/ | sed -n 's/.*\(assets\/index-[^\"]*\.js\).*/\1/p' | head -1)"
echo OK
