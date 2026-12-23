#!/bin/sh
set -eu

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

invoked_as=$(basename "$0")
case "$invoked_as" in
  install.sh) action=install ;;
  uninstall.sh) action=uninstall ;;
  verify.sh) action=verify ;;
  start.sh) action=start ;;
  stop.sh) action=stop ;;
  status.sh) action=status ;;
  logs.sh) action=logs ;;
  lifecycle.sh)
    action=${1:-}
    [ -n "$action" ] || fail 'usage: lifecycle.sh <start|stop|restart|status|logs|verify|uninstall>'
    shift
    ;;
  *) fail "unsupported lifecycle entrypoint: $invoked_as" ;;
esac

[ "$(uname -s)" = Darwin ] || fail 'macOS lifecycle requires Darwin'
[ "$(uname -m)" = arm64 ] || fail 'macOS lifecycle requires Apple Silicon arm64'
[ "$(id -u)" -ne 0 ] || fail 'install as the target macOS user, not root'

script_dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
if [ "$invoked_as" = lifecycle.sh ]; then
  install_root=$script_dir
else
  install_root=${TRACERA_AGENT_DARWIN_INSTALL_ROOT:-"${HOME:?}/Library/Application Support/tracera-agent"}
fi
case "$install_root" in
  /*) ;;
  *) fail 'TRACERA_AGENT_DARWIN_INSTALL_ROOT must be absolute' ;;
esac
case "$install_root" in
  /|"$HOME"|"$HOME/Library"|"$HOME/Library/Application Support")
    fail 'refusing an unsafe macOS installation root'
    ;;
esac

assert_no_symlink_path() {
  checked=$1
  while [ "$checked" != / ]; do
    [ ! -L "$checked" ] || fail "symlink path is not allowed: $checked"
    checked=$(dirname "$checked")
  done
}
assert_no_symlink_path "$install_root"

label=${TRACERA_AGENT_DARWIN_LABEL:-}
if [ -z "$label" ] && [ -f "$install_root/launch-label" ] && [ ! -L "$install_root/launch-label" ]; then
  label=$(sed -n '1p' "$install_root/launch-label")
fi
label=${label:-com.tracera.agent}
printf '%s\n' "$label" | LC_ALL=C grep -Eq '^[A-Za-z0-9][A-Za-z0-9.-]{2,127}$' || fail 'TRACERA_AGENT_DARWIN_LABEL is invalid'

launch_agents_dir="${HOME:?}/Library/LaunchAgents"
plist="$launch_agents_dir/$label.plist"
domain="gui/$(id -u)"
service="$domain/$label"
binary="$install_root/bin/tracera-agent"
runner="$install_root/run.sh"
config_dir="$install_root/config"
data_dir="$install_root/data"
logs_dir="$install_root/logs"

mode_of() {
  stat -f '%Lp' "$1"
}

require_config() {
  target="$config_dir/profile.json"
  [ -f "$target" ] && [ ! -L "$target" ] || fail "configure $target first"
  [ "$(stat -f '%u' "$target")" = "$(id -u)" ] || fail 'profile.json must be owned by the target user'
  [ "$(mode_of "$target")" = 600 ] || fail 'profile.json must have mode 0600'
  "$binary" profile validate "$target" >/dev/null
}

service_loaded() {
  launchctl print "$service" >/dev/null 2>&1
}

stop_service() {
  if service_loaded; then
    launchctl bootout "$service"
  fi
}

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
}

write_plist() {
  mkdir -p "$launch_agents_dir" "$logs_dir"
  assert_no_symlink_path "$launch_agents_dir"
  [ ! -L "$plist" ] || fail "launch plist is a symlink: $plist"
  escaped_label=$(xml_escape "$label")
  escaped_runner=$(xml_escape "$runner")
  escaped_stdout=$(xml_escape "$logs_dir/stdout.log")
  escaped_stderr=$(xml_escape "$logs_dir/stderr.log")
  temporary_plist="$plist.$$.tmp"
  {
    printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>'
    printf '%s\n' '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    printf '%s\n' '<plist version="1.0"><dict>'
    printf '%s\n' "<key>Label</key><string>$escaped_label</string>"
    printf '%s\n' '<key>ProgramArguments</key><array>'
    printf '%s\n' '<string>/bin/sh</string>'
    printf '%s\n' "<string>$escaped_runner</string>"
    printf '%s\n' '</array>'
    printf '%s\n' '<key>RunAtLoad</key><true/>'
    printf '%s\n' '<key>KeepAlive</key><true/>'
    printf '%s\n' '<key>ProcessType</key><string>Background</string>'
    printf '%s\n' '<key>ThrottleInterval</key><integer>5</integer>'
    printf '%s\n' "<key>StandardOutPath</key><string>$escaped_stdout</string>"
    printf '%s\n' "<key>StandardErrorPath</key><string>$escaped_stderr</string>"
    printf '%s\n' '</dict></plist>'
  } > "$temporary_plist"
  chmod 0600 "$temporary_plist"
  plutil -lint "$temporary_plist" >/dev/null
  mv "$temporary_plist" "$plist"
}

validate_start() {
  require_config
  [ -x "$binary" ] || fail 'tracera-agent is not installed'
  [ -x "$runner" ] || fail 'macOS Agent runner is not installed'
  [ -f "$plist" ] && [ ! -L "$plist" ] || fail 'LaunchAgent plist is not installed'
  if service_loaded; then
    fail 'tracera-agent is already running'
  fi
}

bootstrap_service() {
  launchctl enable "$service"
  launchctl bootstrap "$domain" "$plist"
}

start_service() {
  validate_start
  bootstrap_service || fail 'failed to start tracera-agent LaunchAgent'
}

load_agent_environment() {
  require_config
  TRACERA_AGENT_DATA_DIR=$data_dir
  export TRACERA_AGENT_DATA_DIR
}

verify_archive() {
  archive=${1:?usage: "$invoked_as" <release-archive.tar.gz> [--no-start]}
  [ -f "$archive" ] && [ ! -L "$archive" ] || fail 'release archive does not exist or is unsafe'
  task_tmp=$(mktemp -d "${TMPDIR:-/tmp}/tracera-agent.XXXXXXXX")
  trap 'rm -rf -- "$task_tmp"' EXIT HUP INT TERM
  tar -tzf "$archive" > "$task_tmp/files"
  awk '($0 !~ /^[A-Za-z0-9@+_.\/-]+$/) || ($0 ~ /(^|\/)\.\.(\/|$)/) || ($0 ~ /^\//) { exit 1 }' "$task_tmp/files" || fail 'unsafe archive paths'
  tar -tvzf "$archive" | awk 'substr($1,1,1) != "-" && substr($1,1,1) != "d" { exit 1 }' || fail 'archive links and special files are forbidden'
  roots=$(cut -d/ -f1 "$task_tmp/files" | sort -u)
  case "$roots" in tracera-agent-*-darwin-arm64) ;; *) fail 'archive must contain one Darwin arm64 release directory' ;; esac
  [ "$(printf '%s\n' "$roots" | wc -l | tr -d ' ')" = 1 ] || fail 'multiple archive roots'
  tar -xzf "$archive" -C "$task_tmp"
  release="$task_tmp/$roots"
  [ -f "$release/SHA256SUMS" ] || fail 'archive is missing SHA256SUMS'
  awk 'length($1) != 64 || $1 !~ /^[a-f0-9]+$/ || $2 !~ /^[A-Za-z0-9@+_.\/-]+$/ || $2 ~ /(^|\/)\.\.(\/|$)/ || $2 ~ /^\// { exit 1 }' "$release/SHA256SUMS" || fail 'invalid manifest paths'
  (cd "$release" && find . -type f ! -name SHA256SUMS | sed 's#^./##' | sort) > "$task_tmp/actual-files"
  awk '{ print $2 }' "$release/SHA256SUMS" | sort > "$task_tmp/manifest-files"
  cmp "$task_tmp/actual-files" "$task_tmp/manifest-files" >/dev/null || fail 'manifest must cover every payload file exactly once'
  (cd "$release" && shasum -a 256 -c SHA256SUMS) >/dev/null || fail 'release verification failed'
  expected_version=${roots#tracera-agent-}
  expected_version=${expected_version%-darwin-arm64}
  [ "$("$release/tracera-agent" --version)" = "tracera-agent $expected_version" ] || fail 'binary release version mismatch'
}

install_payload() {
  mkdir -p "$install_root/bin" "$config_dir" "$data_dir" "$logs_dir" "$launch_agents_dir"
  chmod 0700 "$install_root" "$config_dir" "$data_dir" "$logs_dir"
  install -m 0755 "$release/tracera-agent" "$install_root/bin/.tracera-agent-new"
  mv "$install_root/bin/.tracera-agent-new" "$binary"
  install -m 0700 "$release/darwin-run.sh" "$runner"
  install -m 0700 "$release/lifecycle.sh" "$install_root/lifecycle.sh"
  printf '%s\n' "$label" > "$install_root/launch-label"
  chmod 0600 "$install_root/launch-label"
  write_plist
}

case "$action" in
  install)
    usage='usage: install.sh <release-archive.tar.gz> [--server-url <url> (--access-key-stdin|--access-key-file <0600-file>)] [--allow-insecure-http] [--ca-cert <abs-path>] [--proxy-url <url>] [--no-start]'
    archive=${1:?$usage}
    shift
    server_url=
    access_key_stdin=false
    access_key_file=
    allow_insecure_http=false
    ca_cert=
    proxy_url=
    mode=start
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --server-url) [ "$#" -ge 2 ] || fail '--server-url requires a value'; server_url=$2; shift 2 ;;
        --access-key-stdin) access_key_stdin=true; shift ;;
        --access-key-file) [ "$#" -ge 2 ] || fail '--access-key-file requires a value'; access_key_file=$2; shift 2 ;;
        --allow-insecure-http) allow_insecure_http=true; shift ;;
        --ca-cert) [ "$#" -ge 2 ] || fail '--ca-cert requires a value'; ca_cert=$2; shift 2 ;;
        --proxy-url) [ "$#" -ge 2 ] || fail '--proxy-url requires a value'; proxy_url=$2; shift 2 ;;
        --no-start) mode=--no-start; shift ;;
        *) fail "$usage" ;;
      esac
    done
    verify_archive "$archive"
    reuse_existing_profile=false
    if [ -z "$server_url" ] && [ "$access_key_stdin" = false ] && [ -z "$access_key_file" ]; then
      if [ "$allow_insecure_http" = true ] || [ -n "$ca_cert" ] || [ -n "$proxy_url" ]; then
        fail '--allow-insecure-http, --ca-cert and --proxy-url only apply to a new profile; also provide --server-url and the enrollment key'
      fi
      if [ -f "$config_dir/profile.json" ] && [ ! -L "$config_dir/profile.json" ]; then
        "$release/tracera-agent" profile validate "$config_dir/profile.json" >/dev/null
        reuse_existing_profile=true
      else
        fail '--server-url and (--access-key-stdin or --access-key-file) are required for initial installation'
      fi
    else
      [ -n "$server_url" ] || fail '--server-url is required when bootstrapping a new profile'
      if [ "$access_key_stdin" = true ] && [ -n "$access_key_file" ]; then
        fail 'use only one of --access-key-stdin or --access-key-file'
      fi
      if [ "$access_key_stdin" = false ] && [ -z "$access_key_file" ]; then
        fail 'provide --access-key-stdin or --access-key-file (never pass enrollment keys in CLI argv)'
      fi
      set -- profile create --server-url "$server_url" --output "$task_tmp/profile.json"
      if [ "$allow_insecure_http" = true ]; then set -- "$@" --allow-insecure-http; fi
      if [ -n "$ca_cert" ]; then set -- "$@" --ca-cert "$ca_cert"; fi
      if [ -n "$proxy_url" ]; then set -- "$@" --proxy-url "$proxy_url"; fi
      if [ "$access_key_stdin" = true ]; then
        "$release/tracera-agent" "$@" --access-key-stdin >/dev/null
      else
        "$release/tracera-agent" "$@" --access-key-file "$access_key_file" >/dev/null
      fi
    fi
    installed=false
    if [ -e "$binary" ] || [ -e "$plist" ]; then
      [ -x "$binary" ] && [ -f "$plist" ] || fail 'Agent installation is incomplete; repair or uninstall it explicitly'
      installed=true
      service_loaded && stop_service
      cp -p "$binary" "$task_tmp/previous-binary"
      cp -p "$runner" "$task_tmp/previous-runner"
      cp -p "$install_root/lifecycle.sh" "$task_tmp/previous-lifecycle"
      cp -p "$plist" "$task_tmp/previous-plist"
      [ ! -f "$config_dir/profile.json" ] || cp -p "$config_dir/profile.json" "$task_tmp/previous-profile"
    fi
    install_payload
    if [ "$reuse_existing_profile" = false ]; then
      install -m 0600 "$task_tmp/profile.json" "$config_dir/profile.json"
    fi
    if [ "$mode" = start ]; then
      validate_start
      if ! bootstrap_service; then
        stop_service
        if [ "$installed" = true ]; then
          install -m 0755 "$task_tmp/previous-binary" "$binary"
          install -m 0700 "$task_tmp/previous-runner" "$runner"
          install -m 0700 "$task_tmp/previous-lifecycle" "$install_root/lifecycle.sh"
          install -m 0600 "$task_tmp/previous-plist" "$plist"
          [ ! -f "$task_tmp/previous-profile" ] || install -m 0600 "$task_tmp/previous-profile" "$config_dir/profile.json"
          bootstrap_service || true
        fi
        fail 'installation failed to start; the previous installation was restored when available'
      fi
    fi
    printf '%s\n' "Installed tracera-agent $expected_version at $install_root. Re-run this command with a newer release to upgrade (existing profile.json is reused automatically)."
    ;;
  start)
    start_service
    ;;
  stop)
    stop_service
    ;;
  restart)
    stop_service
    start_service
    ;;
  status)
    "$binary" --version
    if service_loaded; then
      launchctl print "$service" | sed -n '1,35p'
      load_agent_environment
      if "$binary" health >/dev/null 2>&1; then
        printf '%s\n' 'connection-health=healthy'
      else
        printf '%s\n' 'connection-health=unhealthy'
        exit 1
      fi
    else
      printf '%s\n' 'service=stopped'
      exit 1
    fi
    ;;
  logs)
    lines=${TRACERA_AGENT_LOG_LINES:-100}
    printf '%s\n' "$lines" | LC_ALL=C grep -Eq '^[1-9][0-9]{0,3}$' || fail 'TRACERA_AGENT_LOG_LINES must be 1..9999'
    tail -n "$lines" "$logs_dir/stdout.log" "$logs_dir/stderr.log"
    ;;
  verify)
    mode=${1:-connected}
    case "$mode" in connected|--offline) ;; *) fail 'usage: verify.sh [--offline]' ;; esac
    [ -x "$binary" ] && [ ! -L "$binary" ] || fail 'installed Agent binary is missing or unsafe'
    [ -x "$runner" ] && [ ! -L "$runner" ] || fail 'installed Agent runner is missing or unsafe'
    [ -f "$plist" ] && [ ! -L "$plist" ] || fail 'LaunchAgent plist is missing or unsafe'
    plutil -lint "$plist" >/dev/null
    actual_version=$("$binary" --version)
    if [ "$mode" = --offline ]; then
      printf '%s\n' "PASS $actual_version and LaunchAgent plist (offline; connection health not asserted)"
      exit 0
    fi
    service_loaded || fail 'tracera-agent LaunchAgent is not loaded'
    load_agent_environment
    "$binary" fingerprint view >/dev/null || fail 'persisted fingerprint is unavailable'
    "$binary" health >/dev/null || fail 'authenticated Hub traffic is not fresh'
    printf '%s\n' "PASS $actual_version, loaded LaunchAgent, persisted fingerprint, and fresh authenticated Hub traffic"
    ;;
  uninstall)
    purge=false
    [ "${1:-}" != --purge ] || purge=true
    [ "$#" -le 1 ] || fail 'usage: uninstall.sh [--purge]'
    [ "$#" -eq 0 ] || [ "${1:-}" = --purge ] || fail 'usage: uninstall.sh [--purge]'
    stop_service
    rm -f -- "$plist" "$binary" "$runner" "$install_root/lifecycle.sh" "$install_root/launch-label"
    if [ "$purge" = true ]; then
      rm -rf -- "$config_dir" "$data_dir" "$logs_dir"
      printf '%s\n' 'tracera-agent and its local identity were permanently removed. Delete the host in Tracera Admin separately if its history and slot should also be removed.'
    else
      printf '%s\n' "tracera-agent removed; local identity was preserved for reinstall. The host and history remain in Tracera Admin until deleted there separately."
    fi
    ;;
  *) fail 'unknown lifecycle action' ;;
esac
