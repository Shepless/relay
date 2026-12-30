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

# Whether $1/node_modules really is an install of $1/package-lock.json. A merge can change the lockfile there without
# reinstalling, so a matching lockfile proves nothing: trust this script's marker when present, otherwise npm's own
# record of what is installed (every locked package at the same version and source; an optional one may be absent).
modules_match() {
  if [ -f "$1/$marker" ]; then
    [ "$(cat "$1/$marker")" = "$2" ]
    return
  fi
  node -e '
    const { readFileSync } = require("node:fs");
    const read = (path) => { try { return JSON.parse(readFileSync(path, "utf8")).packages ?? {}; } catch { return undefined; } };
    const locked = read(process.argv[1] + "/package-lock.json");
    const installed = read(process.argv[1] + "/node_modules/.package-lock.json");
    if (!locked || !installed) process.exit(1);
    const ok = Object.entries(locked).every(([path, pkg]) => {
      if (path === "") return true;
      const got = installed[path];
      if (!got) return pkg.optional === true;
      return got.version === pkg.version && got.resolved === pkg.resolved;
    });
    process.exit(ok ? 0 : 1);
  ' "$1"
}

want=$(hash_of .)

if [ -f "$marker" ] && [ "$(cat "$marker")" = "$want" ]; then
  exit 0
fi

if [ -n "${PROJECT_ROOT:-}" ] && [ -f "$PROJECT_ROOT/package-lock.json" ] && [ -d "$PROJECT_ROOT/node_modules" ] \
  && [ "$(hash_of "$PROJECT_ROOT")" = "$want" ] && modules_match "$PROJECT_ROOT" "$want"; then
  # Copy beside node_modules and swap it in only once complete, so a failed or interrupted copy never leaves a partial
  # node_modules behind (a failed clone may already have created the target, which would nest a plain copy inside it).
  tmp="node_modules.setup-tmp.$$"
  trap 'rm -rf "$tmp"' EXIT
  rm -rf "$tmp"
  # Copy-on-write clone where the filesystem supports it (APFS, btrfs, xfs), plain copy otherwise.
  if [ "$(uname -s)" = "Darwin" ]; then
    cp -cR "$PROJECT_ROOT/node_modules" "$tmp" 2>/dev/null || { rm -rf "$tmp"; cp -R "$PROJECT_ROOT/node_modules" "$tmp"; }
  else
    cp -R --reflink=auto "$PROJECT_ROOT/node_modules" "$tmp" 2>/dev/null || { rm -rf "$tmp"; cp -R "$PROJECT_ROOT/node_modules" "$tmp"; }
  fi
  rm -f "$tmp/.setup-hash"
  rm -rf node_modules
  mv "$tmp" node_modules
else
  npm ci --no-audit --no-fund
fi

printf '%s' "$want" > "$marker"
