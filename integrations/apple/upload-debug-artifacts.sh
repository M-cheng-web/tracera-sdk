#!/bin/sh
set -eu

if [ -z "${TRACERA_ARTIFACTS_CLI:-}" ]; then
  script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
  case "$(uname -s)" in
    Darwin) host_os=darwin ;;
    Linux) host_os=linux ;;
    *) host_os= ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) host_arch=arm64 ;;
    x86_64|amd64) host_arch=amd64 ;;
    *) host_arch= ;;
  esac
  if [ -n "$host_os" ] && [ -n "$host_arch" ] && [ -x "$script_dir/tracera-artifacts-${host_os}-${host_arch}" ]; then
    TRACERA_ARTIFACTS_CLI="$script_dir/tracera-artifacts-${host_os}-${host_arch}"
  elif [ -x "$script_dir/tracera-artifacts" ]; then
    TRACERA_ARTIFACTS_CLI="$script_dir/tracera-artifacts"
  fi
fi

: "${TRACERA_ARTIFACTS_CLI:?set TRACERA_ARTIFACTS_CLI or place tracera-artifacts-<os>-<arch> next to upload-debug-artifacts.sh}"
: "${TRACERA_SERVER_URL:?set TRACERA_SERVER_URL}"
: "${TRACERA_SYMBOL_KEY:?set TRACERA_SYMBOL_KEY (sym_...)}"
: "${DWARF_DSYM_FOLDER_PATH:?Xcode must provide DWARF_DSYM_FOLDER_PATH}"
: "${DWARF_DSYM_FILE_NAME:?Xcode must provide DWARF_DSYM_FILE_NAME}"
: "${PRODUCT_BUNDLE_IDENTIFIER:?Xcode must provide PRODUCT_BUNDLE_IDENTIFIER}"
: "${MARKETING_VERSION:?Xcode must provide MARKETING_VERSION}"
: "${CURRENT_PROJECT_VERSION:?Xcode must provide CURRENT_PROJECT_VERSION}"
: "${DERIVED_FILE_DIR:?Xcode must provide DERIVED_FILE_DIR}"

case "$TRACERA_SYMBOL_KEY" in
  sym_*) ;;
  *)
    printf '%s\n' 'TRACERA_SYMBOL_KEY must start with sym_' >&2
    exit 2
    ;;
esac

manifest="$DERIVED_FILE_DIR/tracera-debug-manifest.json"
archive="$DERIVED_FILE_DIR/tracera-debug-artifact.zip"

"$TRACERA_ARTIFACTS_CLI" manifest \
  --type apple_dsym \
  --input "$DWARF_DSYM_FOLDER_PATH/$DWARF_DSYM_FILE_NAME" \
  --application-id "$PRODUCT_BUNDLE_IDENTIFIER" \
  --application-version "$MARKETING_VERSION" \
  --build-number "$CURRENT_PROJECT_VERSION" \
  --output "$manifest" \
  --archive "$archive"

TRACERA_SYMBOL_KEY="$TRACERA_SYMBOL_KEY" "$TRACERA_ARTIFACTS_CLI" upload \
  --manifest "$manifest" \
  --archive "$archive" \
  --server-url "$TRACERA_SERVER_URL"
