#!/usr/bin/env sh
# Sourced by the idempotent installer. No machine changes occur before archive verification.
set -eu

fail() { printf '%s\n' "$*" >&2; exit 1; }
verify_release() {
  [ "$(uname -s)" = Linux ] || fail 'systemd installer requires Linux; see README for Darwin'
  [ "$(id -u)" -eq 0 ] || fail 'run as root'
  command -v sha256sum >/dev/null || fail 'sha256sum is required (coreutils)'
  [ -f "$archive" ] || fail 'release archive does not exist'
  task_tmp=$(mktemp -d)
  trap 'rm -rf -- "$task_tmp"' EXIT HUP INT TERM
  tar -tzf "$archive" > "$task_tmp/files"
  awk '($0 !~ /^[A-Za-z0-9@+_.\/-]+$/) || ($0 ~ /(^|\/)\.\.(\/|$)/) || ($0 ~ /^\//) { exit 1 }' "$task_tmp/files" || fail 'unsafe archive paths'
  tar -tvzf "$archive" | awk 'substr($1,1,1) != "-" && substr($1,1,1) != "d" { exit 1 }' || fail 'archive links and special files are forbidden'
  roots=$(cut -d/ -f1 "$task_tmp/files" | sort -u)
  case "$roots" in tracera-agent-*-linux-amd64|tracera-agent-*-linux-arm64) ;; *) fail 'archive must contain one Linux release directory' ;; esac
  [ "$(printf '%s\n' "$roots" | wc -l | tr -d ' ')" = 1 ] || fail 'multiple archive roots'
  case "$(uname -m)/$roots" in x86_64/*-linux-amd64|aarch64/*-linux-arm64) ;; *) fail 'release architecture does not match this host' ;; esac
  tar -xzf "$archive" -C "$task_tmp" --no-same-owner
  release="$task_tmp/$roots"
  [ -f "$release/SHA256SUMS" ] || fail 'archive is missing SHA256SUMS'
  awk 'length($1) != 64 || $1 !~ /^[a-f0-9]+$/ || $2 !~ /^[A-Za-z0-9@+_.\/-]+$/ || $2 ~ /(^|\/)\.\.(\/|$)/ || $2 ~ /^\// { exit 1 }' "$release/SHA256SUMS" || fail 'invalid manifest paths'
  (cd "$release" && find . -type f ! -name SHA256SUMS | sed 's#^./##' | sort) > "$task_tmp/actual-files"
  awk '{ print $2 }' "$release/SHA256SUMS" | sort > "$task_tmp/manifest-files"
  cmp "$task_tmp/actual-files" "$task_tmp/manifest-files" || fail 'manifest must cover every payload file exactly once'
  (cd "$release" && sha256sum --strict -c SHA256SUMS) || fail 'release verification failed'
  expected_version=${roots#tracera-agent-}
  expected_version=${expected_version%-linux-*}
  [ "$("$release/tracera-agent" --version)" = "tracera-agent $expected_version" ] || fail 'binary release version mismatch'
}

require_config() {
  profile=/etc/tracera-agent/profile.json
  [ -f "$profile" ] && [ ! -L "$profile" ] || fail "configure $profile first (see README)"
  [ "$(stat -c %a "$profile")" = 600 ] || fail "$profile must have mode 0600"
  /usr/local/bin/tracera-agent profile validate "$profile" >/dev/null
}

require_stopped_service() {
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet tracera-agent; then
    fail 'tracera-agent is running; omit --no-start/--no-stop or stop it explicitly first'
  fi
}
