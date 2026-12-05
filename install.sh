#!/usr/bin/env bash
set -euo pipefail

REPO="jdjdu7478-bot/vpn-tool-cli"
TAG="v1.1.0"
INSTALL_DIR="${PREFIX:-/usr/local}/bin"
TARGET_BIN="${INSTALL_DIR}/vpn-tool"

case "$(uname -m)" in
  aarch64|arm64)
    TARBALL="vpn-tool-linux-arm64.tar.gz"
    BIN_NAME="vpn-tool-linux-arm64"
    ;;
  x86_64|amd64)
    TARBALL="vpn-tool-linux-x64.tar.gz"
    BIN_NAME="vpn-tool-linux-x64"
    ;;
  *)
    echo "✗ Unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

URL="https://github.com/${REPO}/releases/download/${TAG}/${TARBALL}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading ${URL}..."
wget -q -O "${TMP_DIR}/${TARBALL}" "$URL"

tar -xzf "${TMP_DIR}/${TARBALL}" -C "$TMP_DIR"

EXTRACTED_BIN="${TMP_DIR}/${BIN_NAME}"
if [ ! -f "$EXTRACTED_BIN" ]; then
  EXTRACTED_BIN="$(find "$TMP_DIR" -maxdepth 2 -type f ! -name '*.tar.gz' | head -n 1)"
fi

if [ -z "${EXTRACTED_BIN:-}" ] || [ ! -f "$EXTRACTED_BIN" ]; then
  echo "✗ Binary not found inside ${TARBALL}" >&2
  exit 1
fi

chmod +x "$EXTRACTED_BIN"

if [ -n "${TERMUX_VERSION:-}" ] || [ -w "$INSTALL_DIR" ]; then
  mkdir -p "$INSTALL_DIR"
  mv "$EXTRACTED_BIN" "$TARGET_BIN"
else
  sudo mkdir -p "$INSTALL_DIR"
  sudo mv "$EXTRACTED_BIN" "$TARGET_BIN"
fi

echo "✓ Installed to ${TARGET_BIN}"
