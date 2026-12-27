#!/bin/sh
# Relay installer: curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/main/install.sh | sh
# Flags: --no-service (skip `relay service install`), --no-open (do not open the browser). Env: RELAY_REPO (owner/repo), RELAY_INSTALL_DIR (default ~/.relay), RELAY_VERSION.
set -eu

REPO="${RELAY_REPO:-Shepless/relay}"
HOME_DIR="${RELAY_INSTALL_DIR:-$HOME/.relay}"
INSTALL_SERVICE=1
OPEN_ARG=""
for arg in "$@"; do
  case "$arg" in
    --no-service) INSTALL_SERVICE=0 ;;
    --no-open) OPEN_ARG="--no-open" ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

die() { echo "relay install: $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "Node.js >= 22.20 is required (https://nodejs.org)."
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=20)?0:1)' \
  || die "Node.js >= 22.20 is required (found $(node -v))."
command -v curl >/dev/null 2>&1 || die "curl is required."
command -v tar >/dev/null 2>&1 || die "tar is required."

if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | cut -d ' ' -f 1; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else
  die "sha256sum or shasum is required."
fi

if [ -n "${RELAY_VERSION:-}" ]; then
  VERSION="${RELAY_VERSION#v}"
else
  # github.com's /releases/latest redirect is not rate limited per IP like api.github.com (a shared office NAT exhausts that 60/hour quota)
  VERSION="$(curl -fsSL --connect-timeout 10 --max-time 30 -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest" 2>/dev/null \
    | sed -n 's|.*/releases/tag/v\{0,1\}\([^/?#]*\)$|\1|p' | head -n 1)" || VERSION=""
  if [ -z "$VERSION" ]; then
    VERSION="$(curl -fsSL --connect-timeout 10 --max-time 30 "https://api.github.com/repos/$REPO/releases/latest" \
      | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\{0,1\}\([^"]*\)".*/\1/p' | head -n 1)" || VERSION=""
  fi
  [ -n "$VERSION" ] || die "could not find the latest release of $REPO."
fi

TARBALL="relay-v$VERSION.tar.gz"
BASE="https://github.com/$REPO/releases/download/v$VERSION"
mkdir -p "$HOME_DIR/versions" "$HOME_DIR/bin"
TARGET="$HOME_DIR/versions/$VERSION"

# `update.lock` is the self-updater's lock (cli/self-update.ts): created exclusively (noclobber is O_EXCL, as its `wx`), holding
# the owner's pid, and stale once that pid is gone. flock or a lock directory would not exclude it. An empty lock may be one
# whose creator has not written its pid yet, so it is stale only when still empty after a grace period.
LOCK="$HOME_DIR/update.lock"
STAGING=""
LOCKED=0
cleanup() {
  [ -z "$STAGING" ] || rm -rf "$STAGING"
  [ "$LOCKED" = 0 ] || rm -f "$LOCK"
  LOCKED=0
}
# A signal must end the run, not just clean up: carrying on would mutate versions/ without the lock.
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

take_lock() { (set -C; printf '%s' "$$" > "$LOCK") 2>/dev/null; }
read_holder() {
  HOLDER="$(cat "$LOCK" 2>/dev/null)" || HOLDER=""
  case "$HOLDER" in *[!0-9]*) HOLDER="" ;; esac
}
if ! take_lock; then
  read_holder
  for _ in 1 2; do # one second each
    [ -z "$HOLDER" ] || break
    sleep 1
    read_holder
  done
  if [ -n "$HOLDER" ] && kill -0 "$HOLDER" 2>/dev/null; then die "another Relay install or update is already running (pid $HOLDER)."; fi
  rm -f "$LOCK" # its owner is gone: a stale lock
  take_lock || die "could not take the update lock at $LOCK."
fi
LOCKED=1

# v3.92.0 is the first release with the remote worker's program; an older one, picked with RELAY_VERSION, is complete without it.
case "$VERSION" in
  [0-2].* | 3.[0-9].* | 3.[1-8][0-9].* | 3.9[01].*) SHIPS_WORKER=0 ;;
  *) SHIPS_WORKER=1 ;;
esac

# Everything a release needs to boot and serve its UI (REQUIRED_RELEASE_FILES in scripts/pack-release.mjs), and its worker.
complete_release() {
  for f in relay-cli.mjs relay-server.mjs relay-engine.mjs relay-mcp.mjs web/index.html; do
    [ -f "$1/dist/$f" ] || return 1
  done
  [ "$SHIPS_WORKER" = 0 ] || [ -f "$1/dist/relay-worker.mjs" ]
}

# A running Relay executes from the active version's directory, so a complete one is kept rather than replaced under it.
if [ "$HOME_DIR/current" -ef "$TARGET" ] && complete_release "$TARGET"; then
  echo "Relay v$VERSION is already the active version; keeping its files."
else
  STAGING="$(mktemp -d "$HOME_DIR/versions/.staging-$VERSION-XXXXXX")"

  echo "Downloading Relay v$VERSION..."
  curl -fsSL --connect-timeout 10 --max-time 300 -o "$STAGING/$TARBALL" "$BASE/$TARBALL" || die "download of $TARBALL failed."
  curl -fsSL --connect-timeout 10 --max-time 60 -o "$STAGING/SHA256SUMS.txt" "$BASE/SHA256SUMS.txt" || die "download of SHA256SUMS.txt failed."

  EXPECTED="$(awk -v f="$TARBALL" '{ n=$2; sub(/^\*/, "", n); if (n == f) print $1 }' "$STAGING/SHA256SUMS.txt")"
  [ -n "$EXPECTED" ] || die "SHA256SUMS.txt has no entry for $TARBALL."
  [ "$(sha256 "$STAGING/$TARBALL")" = "$EXPECTED" ] || die "SHA-256 mismatch for $TARBALL; refusing to install."

  mkdir "$STAGING/unpacked"
  tar -xzf "$STAGING/$TARBALL" -C "$STAGING/unpacked"
  complete_release "$STAGING/unpacked" || die "the release is missing its dist files."

  chmod +x "$STAGING/unpacked/dist/relay-cli.mjs"
  rm -rf "$TARGET"
  mv "$STAGING/unpacked" "$TARGET"
fi

# Symlinks are swapped by rename(2) so a running Relay never sees `current` missing; `mv -T` is GNU-only, so Node does the rename portably.
ln -sfn "$TARGET" "$HOME_DIR/current.next"
node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$HOME_DIR/current.next" "$HOME_DIR/current"
ln -sfn "$HOME_DIR/current/dist/relay-cli.mjs" "$HOME_DIR/bin/relay"
# Released here, not at exit: the service install starts Relay, which would see the lock as an update still running.
cleanup

echo "Installed Relay v$VERSION to $HOME_DIR. Add $HOME_DIR/bin to your PATH to run \`relay\`."
if [ "$INSTALL_SERVICE" = 1 ]; then
  RELAY_INSTALL_DIR="$HOME_DIR" "$HOME_DIR/bin/relay" service install $OPEN_ARG \
    || die "service install failed; Relay v$VERSION is installed, so run \`relay service install\` again or start it with \`relay\`."
fi
