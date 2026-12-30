# Sourced by openarc.sh and real-ext.sh after selecting their fixture and ports.
REPO="$(cd "$HERE/../../../../.." && pwd)"
cd "$REPO"
if [ -n "${NORESTART:-}" ]; then
  PROFILE=$(node "$HERE/fixture.mjs" reuse "$EXT" "${OA_PROFILE:?Set OA_PROFILE to the profile printed by OA_KEEP_OPEN=1}")
  : "${PROFILE:?Missing OpenArc fixture profile}"
  node "$HERE/../bg-instance.mjs" status "$CDP" "$INSPECT" "$PROFILE" >/dev/null
else
  PROFILE=$(node "$HERE/fixture.mjs" create "$EXT" "${OA_PROFILE:-}")
  : "${PROFILE:?Missing OpenArc fixture profile}"
  echo "OpenArc fixture $PROFILE"
  if [ -z "${NOBUILD:-}" ]; then
    npx electron-vite build > "$PROFILE/build.log" 2>&1 || { tail -30 "$PROFILE/build.log"; exit 1; }
  fi
  # This server is shared by the conformance fixtures. Never connect the tests to an unrelated listener.
  server_ready() {
    curl -fsS --max-time 2 --noproxy '*' http://127.0.0.1:9479/plain 2>/dev/null | grep -q '<title>conf plain</title>'
  }
  cleanup_fixture() {
    result=$?
    node "$HERE/../bg-instance.mjs" stop "$PROFILE" || result=1
    if [ -n "${server_pid:-}" ] && jobs -p | grep -qx "$server_pid"; then kill "$server_pid" 2>/dev/null || true; fi
    exit "$result"
  }
  trap cleanup_fixture EXIT
  if ! server_ready; then
    nohup node "$HERE/server.mjs" > "$PROFILE/server.log" 2>&1 &
    server_pid=$!
    remaining=40
    while ! server_ready; do
      if [ "$remaining" -eq 0 ] || ! kill -0 "$server_pid" 2>/dev/null; then
        echo "Could not start the conformance server. Check ports 9477 and 9479." >&2
        exit 1
      fi
      sleep 0.1
      remaining=$((remaining - 1))
    done
    echo "Fixture server PID $server_pid"
  fi
  sh "$HERE/install.sh" "$PROFILE" "$EXT"
  node "$HERE/../bg-instance.mjs" start "$CDP" "$INSPECT" "$PROFILE"
  sleep 5
  if ! OA_PROFILE="$PROFILE" OA_PORT="$CDP" node "$HERE/../cdp-eval.mjs" view=shell 'window.openarc.invoke("state.get").then(s => s.settings.onboarded === true)' | grep -qx true; then
    echo 'Invalid or uninitialized extension test session' >&2
    exit 1
  fi
  node "$HERE/../bg-instance.mjs" status "$CDP" "$INSPECT" "$PROFILE" >/dev/null
  if [ "${OA_KEEP_OPEN:-}" = 1 ]; then trap - EXIT; fi
fi
export OA_PROFILE="$PROFILE"
RESULTS=$(mktemp -d "$PROFILE/results.XXXXXXXX")
: "${RESULTS:?Missing results directory}"
echo "Extension results $RESULTS"
