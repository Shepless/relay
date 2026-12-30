#!/bin/sh
# Installs dependencies for this checkout, doing as little work as the lockfile allows.
# Optional: PROJECT_ROOT = another checkout of this repo whose node_modules may be reused.
set -eu

marker=node_modules/.setup-hash

# Lockfile content + Node major: native modules differ between majors, so both must match.
hash_of() {
  node -e '
    const { createHash } = require("node:crypto");
    const { readFileSync } = require("node:fs");
    const lock = readFileSync(process.argv[1] + "/package-lock.json");
    process.stdout.write(createHash("sha256").update(lock).update(process.versions.node.split(".")[0]).digest("hex"));
  ' "$1"
}

want=$(hash_of .)

if [ -f "$marker" ] && [ "$(cat "$marker")" = "$want" ]; then
  exit 0
fi

if [ -n "${PROJECT_ROOT:-}" ] && [ -f "$PROJECT_ROOT/package-lock.json" ] \
  && [ -d "$PROJECT_ROOT/node_modules" ] && [ "$(hash_of "$PROJECT_ROOT")" = "$want" ]; then
  rm -rf node_modules
  # Copy-on-write clone where the filesystem supports it (APFS, btrfs, xfs), plain copy otherwise.
  if [ "$(uname -s)" = "Darwin" ]; then
    cp -cR "$PROJECT_ROOT/node_modules" node_modules 2>/dev/null || cp -R "$PROJECT_ROOT/node_modules" node_modules
  else
    cp -R --reflink=auto "$PROJECT_ROOT/node_modules" node_modules 2>/dev/null || cp -R "$PROJECT_ROOT/node_modules" node_modules
  fi
else
  npm ci --no-audit --no-fund
fi

printf '%s' "$want" > "$marker"
