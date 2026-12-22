#!/usr/bin/env sh
set -eu

mode=${1:-connected}
case "$mode" in connected|--offline) ;; *) echo 'usage: verify.sh [--offline]' >&2; exit 2 ;; esac

fail() { printf '%s\n' "$*" >&2; exit 1; }
[ "$(uname -s)" = Linux ] || fail 'systemd verification requires Linux; see README for the matching host installer'
[ "$(id -u)" -eq 0 ] || fail 'run as root'

script_dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
candidate="$script_dir/tracera-agent"
installed=/usr/local/bin/tracera-agent
unit=/etc/systemd/system/tracera-agent.service
[ -x "$candidate" ] || fail 'release candidate binary is missing'
[ -x "$installed" ] || fail 'installed Agent binary is missing'
[ -f "$unit" ] && [ ! -L "$unit" ] || fail 'installed systemd unit is missing or unsafe'

expected_version=$("$candidate" --version)
actual_version=$("$installed" --version)
[ "$actual_version" = "$expected_version" ] || fail "installed version mismatch: expected $expected_version, got $actual_version"
if command -v systemd-analyze >/dev/null 2>&1; then
  systemd-analyze verify "$unit"
fi

if [ "$mode" = --offline ]; then
  printf '%s\n' "PASS $actual_version binary and systemd unit (offline; connection health not asserted)"
  exit 0
fi

profile=/etc/tracera-agent/profile.json
[ -f "$profile" ] && [ ! -L "$profile" ] || fail "required connection profile is missing or unsafe: $profile"
[ "$(stat -c %a "$profile")" = 600 ] || fail 'profile.json must have mode 0600'
"$installed" profile validate "$profile" >/dev/null || fail 'profile.json is invalid'
systemctl is-enabled --quiet tracera-agent || fail 'tracera-agent service is not enabled'
systemctl is-active --quiet tracera-agent || fail 'tracera-agent service is not active'

data_dir=${TRACERA_AGENT_DATA_DIR:-/var/lib/tracera-agent}
case "$data_dir" in /*) ;; *) fail 'TRACERA_AGENT_DATA_DIR must be absolute' ;; esac
TRACERA_AGENT_DATA_DIR="$data_dir" "$installed" fingerprint view >/dev/null || fail 'persisted fingerprint is unavailable'
TRACERA_AGENT_DATA_DIR="$data_dir" "$installed" health >/dev/null || fail 'authenticated Hub traffic is not fresh'
printf '%s\n' "PASS $actual_version, enabled/active systemd service, persisted fingerprint, and fresh authenticated Hub traffic"
