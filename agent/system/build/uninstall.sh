#!/usr/bin/env sh
set -eu

[ "$(id -u)" -eq 0 ] || { echo 'run as root' >&2; exit 1; }
mode=${1:-stop}
stop_service() {
  # Already uninstalled: nothing to stop, but --purge still has data to remove.
  if [ -f /etc/systemd/system/tracera-agent.service ]; then systemctl disable --now tracera-agent; fi
}
case "$mode" in
  stop) stop_service ;;
  --no-stop)
    if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet tracera-agent; then
      echo 'tracera-agent is running; stop it explicitly before using --no-stop' >&2
      exit 1
    fi
    ;;
  --purge) stop_service ;;
  *) echo 'usage: uninstall.sh [--no-stop|--purge]' >&2; exit 2 ;;
esac
rm -f /etc/systemd/system/tracera-agent.service /usr/local/bin/tracera-agent
if [ "$mode" != --no-stop ]; then systemctl daemon-reload; fi
if [ "$mode" = --purge ]; then
  rm -rf -- /etc/tracera-agent /var/lib/tracera-agent
  printf '%s\n' 'tracera-agent and its local identity were permanently removed. Delete the host in Tracera Admin separately if its history and slot should also be removed.'
else
  printf '%s\n' 'tracera-agent removed; its local identity was preserved for reinstall. The host and history remain in Tracera Admin until deleted there separately.'
fi
