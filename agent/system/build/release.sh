#!/usr/bin/env sh
set -eu

version=${1:?usage: release.sh <version> <os> <arch>}
target_os=${2:?usage: release.sh <version> <os> <arch>}
target_arch=${3:?usage: release.sh <version> <os> <arch>}
case "$version" in
  *[!0-9A-Za-z._-]*|'') echo 'invalid version' >&2; exit 2 ;;
esac
printf '%s\n' "$version" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || { echo 'version must be a semantic release version' >&2; exit 2; }
case "$target_os/$target_arch" in
  linux/amd64|linux/arm64|darwin/arm64|windows/amd64) ;;
  *) echo 'unsupported release platform' >&2; exit 2 ;;
esac

root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
revision=${TRACERA_BUILD_REVISION:-$(git -C "$root" rev-parse HEAD)}
dirty=${TRACERA_BUILD_DIRTY:-false}
if [ -z "${TRACERA_BUILD_DIRTY:-}" ] && [ -n "$(git -C "$root" status --porcelain)" ]; then
  dirty=true
fi
source_date_epoch=${SOURCE_DATE_EPOCH:-$(git -C "$root" show -s --format=%ct "$revision")}
case "$revision" in
  *[!0-9a-f]*|'') echo 'invalid build revision' >&2; exit 1 ;;
esac
case "$dirty" in
  true|false) ;;
  *) echo 'invalid dirty worktree state' >&2; exit 1 ;;
esac
case "$source_date_epoch" in
  *[!0-9]*|'') echo 'invalid source date epoch' >&2; exit 1 ;;
esac
export TRACERA_BUILD_REVISION="$revision" TRACERA_BUILD_DIRTY="$dirty" SOURCE_DATE_EPOCH="$source_date_epoch"
if [ "${TRACERA_AGENT_NATIVE_BUILD:-0}" != 1 ]; then
  image='golang:1.27.5-alpine3.25@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d'
  exec docker run --rm -e TRACERA_AGENT_NATIVE_BUILD=1 \
    -e TRACERA_BUILD_REVISION="$revision" -e TRACERA_BUILD_DIRTY="$dirty" \
    -e SOURCE_DATE_EPOCH="$source_date_epoch" \
    -v tracera-agent-go-mod:/go/pkg/mod -v tracera-agent-go-build:/root/.cache/go-build \
    -v "$root:$root" -w "$root" "$image" ./build/release.sh "$version" "$target_os" "$target_arch"
fi
[ "$(go env GOVERSION)" = go1.27.5 ] || { echo 'Go 1.27.5 is required' >&2; exit 1; }
cd "$root"
mkdir -p dist
stage=$(mktemp -d "$root/dist/.stage-XXXXXXXX")
name="tracera-agent-$version-$target_os-$target_arch"
dist="$root/dist/$name"
archive="$root/dist/$name.tar.gz"
published=false
publishing=false
had_dist=false
had_archive=false
cleanup() {
  if [ "$publishing" = true ] && [ "$published" != true ]; then
    if [ -d "$stage/previous/dist" ]; then
      rm -rf -- "$dist"
      mv "$stage/previous/dist" "$dist"
    elif [ "$had_dist" != true ]; then
      rm -rf -- "$dist"
    fi
    if [ -f "$stage/previous/archive" ]; then
      rm -f -- "$archive"
      mv "$stage/previous/archive" "$archive"
    elif [ "$had_archive" != true ]; then
      rm -f -- "$archive"
    fi
  fi
  rm -rf -- "$stage"
}
trap cleanup EXIT HUP INT TERM
mkdir "$stage/$name"
go mod download all
binary=tracera-agent
[ "$target_os" != windows ] || binary=tracera-agent.exe
CGO_ENABLED=0 GOOS="$target_os" GOARCH="$target_arch" go build -trimpath \
  -ldflags="-s -w -X github.com/M-cheng-web/tracera-sdk/agent/system.Version=$version" \
  -o "$stage/$name/$binary" ./cmd/tracera-agent
go run ./build/package "$stage/$name" "$version" "$target_os" "$target_arch"
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$stage/$name" && sha256sum -c SHA256SUMS >/dev/null)
elif command -v shasum >/dev/null 2>&1; then
  (cd "$stage/$name" && shasum -a 256 -c SHA256SUMS >/dev/null)
else
  echo 'sha256sum or shasum is required' >&2
  exit 1
fi
[ -f "$stage/$name.tar.gz" ] || { echo 'deterministic release archive was not created' >&2; exit 1; }
tar -tzf "$stage/$name.tar.gz" >/dev/null
# No published artifact is touched until the complete new archive has verified.
mkdir "$stage/previous"
publishing=true
if [ -e "$dist" ]; then
  had_dist=true
  mv "$dist" "$stage/previous/dist"
fi
if [ -e "$archive" ]; then
  had_archive=true
  mv "$archive" "$stage/previous/archive"
fi
mv "$stage/$name" "$dist"
mv "$stage/$name.tar.gz" "$archive"
rm -f -- "$archive.sha256"
published=true
printf '%s\n' "$archive"
