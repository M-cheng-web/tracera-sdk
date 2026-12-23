#!/usr/bin/env sh
set -eu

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
    --server-url)
      [ "$#" -ge 2 ] || { echo '--server-url requires a value' >&2; exit 2; }
      server_url=$2
      shift 2
      ;;
    --access-key-stdin)
      access_key_stdin=true
      shift
      ;;
    --access-key-file)
      [ "$#" -ge 2 ] || { echo '--access-key-file requires a value' >&2; exit 2; }
      access_key_file=$2
      shift 2
      ;;
    --allow-insecure-http)
      allow_insecure_http=true
      shift
      ;;
    --ca-cert)
      [ "$#" -ge 2 ] || { echo '--ca-cert requires a value' >&2; exit 2; }
      ca_cert=$2
      shift 2
      ;;
    --proxy-url)
      [ "$#" -ge 2 ] || { echo '--proxy-url requires a value' >&2; exit 2; }
      proxy_url=$2
      shift 2
      ;;
    --no-start)
      mode=--no-start
      shift
      ;;
    *)
      echo "$usage" >&2
      exit 2
      ;;
  esac
done

. "$(CDPATH= cd -- "$(dirname "$0")" && pwd)/package-common.sh"
verify_release

reuse_existing_profile=false
if [ -z "$server_url" ] && [ "$access_key_stdin" = false ] && [ -z "$access_key_file" ]; then
  if [ "$allow_insecure_http" = true ] || [ -n "$ca_cert" ] || [ -n "$proxy_url" ]; then
    echo '--allow-insecure-http, --ca-cert and --proxy-url only apply to a new profile; also provide --server-url and the enrollment key' >&2
    exit 2
  fi
  if [ -f /etc/tracera-agent/profile.json ] && [ ! -L /etc/tracera-agent/profile.json ]; then
    "$release/tracera-agent" profile validate /etc/tracera-agent/profile.json >/dev/null
    reuse_existing_profile=true
  else
    echo '--server-url and (--access-key-stdin or --access-key-file) are required for initial installation' >&2
    exit 2
  fi
else
  [ -n "$server_url" ] || { echo '--server-url is required when bootstrapping a new profile' >&2; exit 2; }
  if [ "$access_key_stdin" = true ] && [ -n "$access_key_file" ]; then
    echo 'use only one of --access-key-stdin or --access-key-file' >&2
    exit 2
  fi
  if [ "$access_key_stdin" = false ] && [ -z "$access_key_file" ]; then
    echo 'provide --access-key-stdin or --access-key-file (never pass enrollment keys in CLI argv)' >&2
    exit 2
  fi
  set -- profile create --server-url "$server_url" --output "$task_tmp/profile.json"
  if [ "$allow_insecure_http" = true ]; then
    set -- "$@" --allow-insecure-http
  fi
  if [ -n "$ca_cert" ]; then
    set -- "$@" --ca-cert "$ca_cert"
  fi
  if [ -n "$proxy_url" ]; then
    set -- "$@" --proxy-url "$proxy_url"
  fi
  if [ "$access_key_stdin" = true ]; then
    "$release/tracera-agent" "$@" --access-key-stdin >/dev/null
  else
    "$release/tracera-agent" "$@" --access-key-file "$access_key_file" >/dev/null
  fi
fi

if ! getent group tracera-agent >/dev/null 2>&1; then
  groupadd --system tracera-agent
fi
if ! id tracera-agent >/dev/null 2>&1; then
  useradd --system --gid tracera-agent --home-dir /var/lib/tracera-agent --shell /usr/sbin/nologin tracera-agent
fi
install -d -m 0755 /usr/local/bin /etc/tracera-agent /etc/systemd/system
install -d -m 0700 -o tracera-agent -g tracera-agent /var/lib/tracera-agent
installed=false
if [ -x /usr/local/bin/tracera-agent ] || [ -f /etc/systemd/system/tracera-agent.service ]; then
  [ -x /usr/local/bin/tracera-agent ] && [ -f /etc/systemd/system/tracera-agent.service ] || fail 'Agent installation is incomplete; repair or uninstall it explicitly'
  installed=true
  cp -p /usr/local/bin/tracera-agent "$task_tmp/previous-binary"
  cp -p /etc/systemd/system/tracera-agent.service "$task_tmp/previous-service"
  [ ! -f /etc/tracera-agent/profile.json ] || cp -p /etc/tracera-agent/profile.json "$task_tmp/previous-profile"
  if systemctl is-active --quiet tracera-agent; then systemctl stop tracera-agent; fi
fi
install -m 0755 "$release/tracera-agent" /usr/local/bin/.tracera-agent-new
mv /usr/local/bin/.tracera-agent-new /usr/local/bin/tracera-agent
if [ "$reuse_existing_profile" = false ]; then
  install -m 0600 "$task_tmp/profile.json" /etc/tracera-agent/.profile-new.json
  mv /etc/tracera-agent/.profile-new.json /etc/tracera-agent/profile.json
  chown tracera-agent:tracera-agent /etc/tracera-agent/profile.json
fi
install -m 0644 "$release/tracera-agent.service" /etc/systemd/system/tracera-agent.service
# A simple service counts as started even when the process exits right away.
start_and_settle() {
  systemctl enable --now tracera-agent || return 1
  sleep 4
  systemctl is-active --quiet tracera-agent
}
if [ "$mode" = start ]; then
  systemctl daemon-reload
  if ! start_and_settle; then
    systemctl disable --now tracera-agent || true
    if [ "$installed" = true ]; then
      install -m 0755 "$task_tmp/previous-binary" /usr/local/bin/tracera-agent
      install -m 0644 "$task_tmp/previous-service" /etc/systemd/system/tracera-agent.service
      [ ! -f "$task_tmp/previous-profile" ] || install -m 0600 -o tracera-agent -g tracera-agent "$task_tmp/previous-profile" /etc/tracera-agent/profile.json
      systemctl daemon-reload
      systemctl enable --now tracera-agent || true
    fi
    fail 'installation failed to start; the previous installation was restored when available'
  fi
else
  printf '%s\n' 'Installed without starting; enable the systemd service when intended.'
fi
printf '%s\n' "Installed tracera-agent $expected_version. Re-run this command with a newer release to upgrade (existing profile.json is reused automatically)."
