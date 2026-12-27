#!/usr/bin/env bash
# Runs check.mjs with the driver-lib of main and then with the one of the PR
set -uo pipefail
lib=$(find "$HOME/.appium" -type d -path '*/node_modules/appium-android-driver' | head -1)
echo "appium-android-driver $(node -p "require('$lib/package.json').version") at $lib"
adb shell locksettings set-pin 1234
rc=0
for state in before after; do
  rm -rf "$lib/build" && cp -r "build-$state" "$lib/build"
  appium server --address 127.0.0.1 --port 4723 --relaxed-security --log-no-colors > "appium-$state.log" 2>&1 &
  server=$!
  for _ in $(seq 60); do curl -sf http://127.0.0.1:4723/status > /dev/null && break; sleep 1; done
  node check/check.mjs "$state" "appium-$state.log" || rc=1
  kill $server; wait $server 2> /dev/null
done
adb shell locksettings clear --old 1234
exit $rc
