#!/bin/bash
# Repeats one command while apps are started and stopped, until it hangs or the time is up
MODE=$1; API=$2; LIMIT=${3:-300}
if [ "$MODE" = cao ]; then CMD='dumpsys activity cao'; else CMD='cat /proc/net/unix'; fi
adb root; sleep 3; adb wait-for-device
adb logcat -b all > logcat.log 2>/dev/null &
adb shell getprop ro.build.fingerprint
PID=$(adb shell pidof system_server | tr -d '\r'); echo "system_server pid: $PID"
( while :; do timeout 20 adb shell 'am start -n com.android.settings/.Settings; sleep 0.3; input keyevent HOME; sleep 0.3; am force-stop com.android.settings' >/dev/null 2>&1; done ) &
CHURN=$!
sleep 5
echo "Repeating: $CMD"
START=$SECONDS; N=0; HUNG=no
while (( SECONDS - START < LIMIT )); do
  timeout 10 adb shell "$CMD" > last-output.log 2>&1; RC=$?
  N=$((N + 1))
  if [ $RC = 124 ]; then HUNG=yes; break; fi
done
TOOK=$((SECONDS - START))
echo "calls=$N seconds=$TOOK hung=$HUNG"
if [ $HUNG = yes ]; then
  timeout 40 adb shell debuggerd -j "$PID" > threads.log 2>&1
  timeout 10 adb shell dumpsys activity lru > /dev/null 2>&1; echo "dumpsys activity lru after the hang: rc=$? (124 is a timeout)"
  for _ in $(seq 60); do grep -qa 'WATCHDOG KILLING SYSTEM PROCESS' logcat.log && break; sleep 2; done
  sleep 5
fi
kill $CHURN
NOW=$(timeout 10 adb shell pidof system_server | tr -d '\r')
grep -a 'WATCHDOG KILLING' logcat.log | cut -c1-400
echo "RESULT api=$API mode=$MODE calls=$N seconds=$TOOK hung=$HUNG watchdog=$(grep -ac 'WATCHDOG KILLING SYSTEM PROCESS' logcat.log) system_server=$PID->$NOW"
if [ -s threads.log ]; then
  echo '--- threads which hold or wait for the locks'
  awk 'BEGIN{RS=""} /mPhenotypeFlagLock|CachedAppOptimizer.dump|useFreezer|updateAppFreezeStateLSP/' threads.log | head -150
fi
exit 0
