#!/bin/sh
set -eu

install_root=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
profile="$install_root/config/profile.json"
[ -f "$profile" ] && [ ! -L "$profile" ] || {
  printf '%s\n' "required Agent connection profile is missing or unsafe: $profile" >&2
  exit 1
}
[ "$(stat -f '%Lp' "$profile")" = 600 ] || {
  printf '%s\n' 'profile.json must have mode 0600' >&2
  exit 1
}
export TRACERA_AGENT_DATA_DIR="$install_root/data"
exec "$install_root/bin/tracera-agent" --profile "$profile"
