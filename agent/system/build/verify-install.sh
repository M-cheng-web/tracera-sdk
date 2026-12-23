#!/usr/bin/env sh
# Disposable Linux container acceptance. Never run on a customer/host machine.
set -eu
[ "${TRACERA_AGENT_DISPOSABLE_TEST:-}" = 1 ] || { echo 'disposable container opt-in required' >&2; exit 1; }
command -v go >/dev/null 2>&1 || { echo 'go is required for the disposable bootstrap fixture' >&2; exit 1; }
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
case "$(uname -m)" in aarch64) arch=arm64 ;; x86_64) arch=amd64 ;; *) exit 1 ;; esac
archive="$root/dist/tracera-agent-1.0.0-linux-$arch.tar.gz"
replacement="$root/dist/tracera-agent-1.0.1-linux-$arch.tar.gz"
task_tmp=$(mktemp -d)
bootstrap_port=18765
server_url="http://127.0.0.1:$bootstrap_port"
access_key='hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789'
cat > "$task_tmp/bootstrap.go" <<'EOF'
package main

import (
  "fmt"
  "net"
  "net/http"
  "os"
)

func main() {
  accessKey, port, ready := os.Args[1], os.Args[2], os.Args[3]
  listener, err := net.Listen("tcp", "127.0.0.1:"+port)
  if err != nil { panic(err) }
  if err := os.WriteFile(ready, []byte("ready"), 0600); err != nil { panic(err) }
  handler := http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
    if request.URL.Path != "/api/server-agent/bootstrap" || request.Header.Get("Authorization") != "Bearer "+accessKey {
      response.WriteHeader(http.StatusUnauthorized)
      return
    }
    response.Header().Set("Content-Type", "application/json")
    _, _ = fmt.Fprintf(response, `{"success":true,"message":"ok","code":"OK","result":{"schemaVersion":3,"systemId":"123e4567-e89b-42d3-a456-426614174000","hubUrl":"http://127.0.0.1:%s","hubPublicKey":"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE9Fx4qW8D+bBu+5WVz+LDHvDrZuB674dqPyK3OKVip2 tracera-hub"},"timestamp":1,"requestId":"verify-install"}`, port)
  })
  panic(http.Serve(listener, handler))
}
EOF
go run "$task_tmp/bootstrap.go" "$access_key" "$bootstrap_port" "$task_tmp/bootstrap-ready" &
bootstrap_pid=$!
trap 'kill "$bootstrap_pid" >/dev/null 2>&1 || true; rm -rf -- "$task_tmp"' EXIT HUP INT TERM

attempt=0
while [ ! -f "$task_tmp/bootstrap-ready" ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 300 ] || { echo 'bootstrap fixture did not start' >&2; exit 1; }
  sleep 0.1
done

printf '%s\n' "$access_key" > "$task_tmp/access.key"
chmod 0600 "$task_tmp/access.key"
sh "$root/build/install.sh" "$archive" --server-url "$server_url" --access-key-file "$task_tmp/access.key" --no-start >/dev/null
[ "$(tracera-agent --version)" = 'tracera-agent 1.0.0' ]
sh "$root/dist/tracera-agent-1.0.0-linux-$arch/verify.sh" --offline >/dev/null
if tracera-agent health; then echo 'health falsely succeeded before connection' >&2; exit 1; fi
if tracera-agent fingerprint view; then echo 'fingerprint view created identity' >&2; exit 1; fi
printf '%s' '0123456789abcdef0123456789abcdef0123456789abcdef' > /var/lib/tracera-agent/fingerprint
chmod 0600 /var/lib/tracera-agent/fingerprint
before_identity=$(sha256sum /var/lib/tracera-agent/fingerprint /etc/tracera-agent/profile.json)
before_binary=$(sha256sum /usr/local/bin/tracera-agent)
before_service=$(sha256sum /etc/systemd/system/tracera-agent.service)

tar -xzf "$replacement" -C "$task_tmp"
printf '\ncorrupted\n' >> "$task_tmp/tracera-agent-1.0.1-linux-$arch/README.md"
tar -C "$task_tmp" -czf "$task_tmp/corrupt.tar.gz" "tracera-agent-1.0.1-linux-$arch"
if sh "$root/build/install.sh" "$task_tmp/corrupt.tar.gz" --no-start >/dev/null 2>&1; then
  echo 'corrupt package accepted' >&2
  exit 1
fi
[ "$(sha256sum /usr/local/bin/tracera-agent)" = "$before_binary" ]

mkdir "$task_tmp/fake-bin"
cat > "$task_tmp/fake-bin/systemctl" <<'EOF'
#!/usr/bin/env sh
case "$1" in
  is-active|stop|disable|daemon-reload) exit 0 ;;
  enable)
    count_file=${TRACERA_AGENT_FAKE_SYSTEMCTL_COUNT:?}
    count=0
    [ ! -f "$count_file" ] || count=$(cat "$count_file")
    count=$((count + 1))
    printf '%s\n' "$count" > "$count_file"
    [ "$count" -gt 1 ]
    ;;
  start) exit 0 ;;
  *) exit 1 ;;
esac
EOF
chmod 0755 "$task_tmp/fake-bin/systemctl"
if PATH="$task_tmp/fake-bin:$PATH" TRACERA_AGENT_FAKE_SYSTEMCTL_COUNT="$task_tmp/start-count" sh "$root/build/install.sh" "$replacement" >/dev/null 2>&1; then
  echo 'failed service restart was accepted' >&2
  exit 1
fi
[ "$(sha256sum /usr/local/bin/tracera-agent)" = "$before_binary" ]
[ "$(sha256sum /etc/systemd/system/tracera-agent.service)" = "$before_service" ]

sh "$root/build/install.sh" "$replacement" --no-start >/dev/null
[ "$(tracera-agent --version)" = 'tracera-agent 1.0.1' ]
sh "$root/dist/tracera-agent-1.0.1-linux-$arch/verify.sh" --offline >/dev/null
[ "$(sha256sum /var/lib/tracera-agent/fingerprint /etc/tracera-agent/profile.json)" = "$before_identity" ]
[ "$(tracera-agent fingerprint view)" = '0123456789abcdef0123456789abcdef0123456789abcdef' ]
if command -v systemd-analyze >/dev/null 2>&1; then systemd-analyze verify /etc/systemd/system/tracera-agent.service; fi
sh "$root/build/uninstall.sh" --no-stop
[ ! -e /usr/local/bin/tracera-agent ]
[ ! -e /etc/systemd/system/tracera-agent.service ]
[ "$(sha256sum /var/lib/tracera-agent/fingerprint /etc/tracera-agent/profile.json)" = "$before_identity" ]
printf '%s\n' "PASS Linux $arch install, corrupt-payload rejection, failed-start restoration, manual replacement, identity preservation and independent uninstall"
