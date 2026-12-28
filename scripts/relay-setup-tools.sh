#!/bin/sh
# Installs the pinned Node.js toolchain into $RELAY_TOOLS/node without sudo.
set -eu

NODE_VERSION="22.24.0"
: "${RELAY_TOOLS:?RELAY_TOOLS must be set}"

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) echo "unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

# tar.gz (not xz) so no extra decompressor is required.
file="node-v${NODE_VERSION}-${os}-${arch}.tar.gz"
base="https://nodejs.org/dist/v${NODE_VERSION}"
dest="$RELAY_TOOLS/node"

if [ -x "$dest/bin/node" ] && [ "$("$dest/bin/node" --version)" = "v${NODE_VERSION}" ]; then
  exit 0
fi

mkdir -p "$RELAY_TOOLS"
tmp="$(mktemp -d "$RELAY_TOOLS/.node-setup.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

curl -fsSL "$base/$file" -o "$tmp/$file"
curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"

expected="$(grep "  $file\$" "$tmp/SHASUMS256.txt" | cut -d ' ' -f 1)"
[ -n "$expected" ] || { echo "no checksum listed for $file" >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$tmp/$file" | cut -d ' ' -f 1)"
else
  actual="$(shasum -a 256 "$tmp/$file" | cut -d ' ' -f 1)"
fi
[ "$expected" = "$actual" ] || { echo "checksum mismatch for $file" >&2; exit 1; }

rm -rf "$dest"
mkdir -p "$dest"
tar -xzf "$tmp/$file" -C "$dest" --strip-components=1
rm -rf "$tmp"

[ "$("$dest/bin/node" --version)" = "v${NODE_VERSION}" ] || { echo "installed node version mismatch" >&2; exit 1; }
