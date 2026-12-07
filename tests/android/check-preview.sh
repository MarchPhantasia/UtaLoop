#!/usr/bin/env bash
set -euo pipefail

tools="$ANDROID_HOME/build-tools/36.0.0"
apk="android-preview/$ANDROID_APK"
instrumentation="android-preview/$ANDROID_TEST_APK"
"$tools/apksigner" verify "$apk"
"$tools/apksigner" verify "$instrumentation"
badging="$("$tools/aapt2" dump badging "$apk")"
grep -F "package: name='app.linguatrack.mobile' versionCode='12' versionName='1.1.0'" <<< "$badging"

adb install "$apk"
adb install -t "$instrumentation"
adb shell am start -W -n app.linguatrack.mobile/.MainActivity | tee "$RUNNER_TEMP/utaloop-android-startup.log"
grep -F 'Status: ok' "$RUNNER_TEMP/utaloop-android-startup.log"

result="$RUNNER_TEMP/utaloop-android-test.log"
if ! adb shell am instrument -w -r \
  -e class app.linguatrack.mobile.PlaybackServiceTest \
  app.linguatrack.mobile.test/androidx.test.runner.AndroidJUnitRunner | tee "$result" ||
  ! grep -Fq 'OK (1 test)' "$result"; then
  detail="$(tail -35 "$result")"
  detail="${detail//%/%25}"
  detail="${detail//$'\r'/%0D}"
  detail="${detail//$'\n'/%0A}"
  printf '::error title=Android playback verification::%s\n' "$detail"
  exit 1
fi
printf '::notice title=Android preview verified::Installed Android 1.1.0 and passed the native playback and pitch test.\n'
