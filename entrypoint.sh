#!/bin/bash
# Start the PO-token server on localhost, then the analyzer. Render sends SIGTERM to pid 1.
set -u
pot_pid=""
app_pid=""

stop_children() {
  if [ -n "${app_pid}" ] && kill -0 "$app_pid" 2>/dev/null; then
    kill -TERM "$app_pid" 2>/dev/null || true
  fi
  if [ -n "${pot_pid}" ] && kill -0 "$pot_pid" 2>/dev/null; then
    kill -TERM "$pot_pid" 2>/dev/null || true
  fi
}

trap 'stop_children; wait; exit 0' TERM INT

cd /home/user
node /opt/bgutil/server/build/main.js --host 127.0.0.1 --port 4416 &
pot_pid=$!

ready=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
  if ! kill -0 "$pot_pid" 2>/dev/null; then
    echo "bgutil token server exited before it was ready" >&2
    pot_pid=""
    break
  fi
  if node -e 'fetch("http://127.0.0.1:4416/ping").then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ "$ready" -ne 1 ]; then
  echo "bgutil token server is not answering on 127.0.0.1:4416; continuing without PO tokens" >&2
fi

cd /app
node /app/server.mjs &
app_pid=$!

# If the token server dies, keep serving charts. If the analyzer dies, shut the token server down.
while kill -0 "$app_pid" 2>/dev/null; do
  if [ -n "$pot_pid" ] && ! kill -0 "$pot_pid" 2>/dev/null; then
    echo "bgutil token server stopped" >&2
    pot_pid=""
  fi
  sleep 1
done
wait "$app_pid" 2>/dev/null
code=$?
stop_children
wait 2>/dev/null || true
exit "$code"
