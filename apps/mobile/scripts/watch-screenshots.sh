#!/usr/bin/env bash
# Screenshots every screen of the watch app on temporary watchOS simulators.
#   watch-screenshots.sh <PolythWatch.app> <output dir>
# Space-separated overrides:
#   WATCH_SCREENS    demo screens (the app's -PolythDemo argument)
#   WATCH_LANGUAGES  languages of the app's own setting; the first one on every
#                    device, the others on the first device only
#   WATCH_DEVICES    device type identifiers, with or without the
#                    com.apple.CoreSimulator.SimDeviceType. prefix
set -euo pipefail

APP="${1:?usage: watch-screenshots.sh <PolythWatch.app> <output dir>}"
OUT="${2:?usage: watch-screenshots.sh <PolythWatch.app> <output dir>}"
BUNDLE_ID=com.polyth.mobile.watchkitapp
TYPE_PREFIX=com.apple.CoreSimulator.SimDeviceType.
SCREENS="${WATCH_SCREENS:-home home-end needs needs-end question form form-end risky risky-end chat reading agents agent agent-end coach coach-end voice newchat chats settings faces facesneeds faces-end connect code offline offline-end}"
LANGUAGES="${WATCH_LANGUAGES:-uk en ar}"

[ -d "$APP" ] || { echo "No app at $APP" >&2; exit 1; }
mkdir -p "$OUT"

# The newest available watchOS runtime.
RUNTIME="$(xcrun simctl list runtimes | grep '^watchOS' | grep -v unavailable \
  | sed -n 's/.* - \(com\.apple\.CoreSimulator\.SimRuntime\.watchOS-[0-9-]*\).*/\1/p' \
  | sort -t- -k2,2n -k3,3n | tail -n 1 || true)"
[ -n "$RUNTIME" ] || { echo "No watchOS simulator runtime is installed" >&2; exit 1; }

# The newest device type of one family: "<name pattern>" with the generation as \1.
newest() {
  xcrun simctl list devicetypes \
    | sed -nE "s/^$1 .*\((com\.apple\.CoreSimulator\.SimDeviceType\.[^)]*)\)$/\1 \2/p" \
    | sort -k1,1nr | head -n 1 | cut -d' ' -f2 || true
}

DEVICES="${WATCH_DEVICES:-}"
if [ -z "$DEVICES" ]; then
  large="$(newest 'Apple Watch Series ([0-9]+) \(4[56]mm\)')"
  small="$(newest 'Apple Watch Series ([0-9]+) \(4[12]mm\)')"
  ultra="$(newest 'Apple Watch Ultra ?([0-9]*) \([0-9]+mm\)')"
  [ -n "$large" ] && [ -n "$small" ] || { echo "No 45/46 mm and 41/42 mm Series simulator device types" >&2; exit 1; }
  DEVICES="$large $small $ultra"
fi

UDID=""
remove_simulator() {
  [ -n "$UDID" ] || return 0
  xcrun simctl shutdown "$UDID" >/dev/null 2>&1 || true
  xcrun simctl delete "$UDID" >/dev/null 2>&1 || true
  UDID=""
}
trap remove_simulator EXIT

failed=""
languages="$LANGUAGES"
for device in $DEVICES; do
  type="$TYPE_PREFIX${device#"$TYPE_PREFIX"}"
  name="${type#"$TYPE_PREFIX"}"
  if ! UDID="$(xcrun simctl create "polyth-shots-$name" "$type" "$RUNTIME")" \
    || ! xcrun simctl bootstatus "$UDID" -b >/dev/null \
    || ! xcrun simctl install "$UDID" "$APP"; then
    echo "FAILED: could not prepare $name" >&2
    failed="$failed $name"
    remove_simulator
    continue
  fi
  wait_seconds=12
  for language in $languages; do
    for screen in $SCREENS; do
      shot="$name-$language-$screen"
      # A simulator app is a host process: a dead pid means it crashed.
      if launched="$(xcrun simctl launch --terminate-running-process "$UDID" "$BUNDLE_ID" \
          -PolythDemo "$screen" -language.own "$language")" \
        && sleep "$wait_seconds" \
        && kill -0 "${launched##* }" 2>/dev/null \
        && xcrun simctl io "$UDID" screenshot --type=png --mask=black "$OUT/$shot.png"; then
        echo "captured $shot"
      else
        echo "FAILED: $shot" >&2
        failed="$failed $shot"
      fi
      wait_seconds=4
    done
  done
  languages="${LANGUAGES%% *}"
  remove_simulator
done

if [ -n "$failed" ]; then
  echo "Screenshots failed:$failed" >&2
  exit 1
fi
