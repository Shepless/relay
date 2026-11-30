#!/bin/sh
# Putting a new Relay.app in place of the installed one: the one way both the updater ("Update to x.y.z",
# src/app/main/updater.ts) and `npm run app:install` (scripts/install-app.mjs) do it.
#
#   swap-app.sh lock   <lock> <pid>              take the install lock for <pid>; exit 3 if another install holds it
#   swap-app.sh unlock <lock> <pid>              let it go (only when <pid> holds it)
#   swap-app.sh swap   <new> <app>               put <new> in place of <app>, whole (see swap below)
#   swap-app.sh update <new> <app> <lock> <pid>  the updater's: lock, wait for Relay (<pid>) to quit, swap, unlock, open
#
# One install at a time: the lock (<home>/updates/installing.lock) holds the pid that has it and when it was taken.
# A second install gives up with one plain line; a lock whose pid is gone is stale and taken over.

# Takes the lock for pid $2. 0: taken (or already this pid's); 3: another live install has it.
take() {
  lock=$1 pid=$2
  mkdir -p "$(dirname "$lock")" || return 3
  for try in 1 2 3; do
    # (noclobber: the file is made only when there is none, so two at once cannot both take it)
    if ( set -C; printf '%s %s\n' "$pid" "$(date +%s)" > "$lock" ) 2>/dev/null; then
      return 0
    fi
    holder=$(cut -d' ' -f1 < "$lock" 2>/dev/null)
    if [ "$holder" = "$pid" ]; then
      return 0
    fi
    if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
      echo "Relay is already being installed (process $holder), so this install gave up." >&2
      return 3
    fi
    # (stale: the install that took it is gone)
    rm -f "$lock"
  done
  echo "Relay's install lock $lock could not be taken, so this install gave up." >&2
  return 3
}

# Lets the lock go when pid $2 holds it.
release() {
  lock=$1 pid=$2
  holder=$(cut -d' ' -f1 < "$lock" 2>/dev/null)
  if [ "$holder" = "$pid" ]; then
    rm -f "$lock"
  fi
}

# Puts $1 in place of $2, never deleting in place: copied beside it as .Relay.app.new, the old one renamed to
# .Relay.app.old, the new one renamed into place, then the old one removed. Any step that fails puts the old one back.
swap() {
  new=$1 app=$2
  dir=$(dirname "$app") name=$(basename "$app")
  next="$dir/.$name.new" old="$dir/.$name.old"
  # (an earlier swap cut off between its two renames: the old app back first)
  if [ ! -e "$app" ] && [ -e "$old" ]; then
    mv "$old" "$app" || return 1
  fi
  rm -rf "$next" "$old"
  # (ditto keeps the app's links, permissions and signature as they are)
  if ! ditto "$new" "$next"; then
    rm -rf "$next"
    echo "Copying the new Relay.app failed, so the installed one was left as it was." >&2
    return 1
  fi
  if [ -e "$app" ] && ! mv "$app" "$old"; then
    rm -rf "$next"
    echo "Moving the installed Relay.app aside failed, so it was left as it was." >&2
    return 1
  fi
  if ! mv "$next" "$app"; then
    rm -rf "$next"
    if [ -e "$old" ]; then
      mv "$old" "$app"
    fi
    echo "Putting the new Relay.app in place failed, so the old one was put back." >&2
    return 1
  fi
  # (the new one is in place: the old one going, or not, changes nothing)
  rm -rf "$old" 2>/dev/null
  return 0
}

case "$1" in
  lock) take "$2" "$3" ;;
  unlock) release "$2" "$3" ;;
  swap) swap "$2" "$3" ;;
  update)
    new=$2 app=$3 lock=$4 relay=$5
    take "$lock" $$ || exit 3
    while kill -0 "$relay" 2>/dev/null; do sleep 1; done
    if swap "$new" "$app"; then
      rm -rf "$new"
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) update.swapped"
    else
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) update.swap_failed"
    fi
    release "$lock" $$
    xattr -dr com.apple.quarantine "$app" 2>/dev/null
    open "$app"
    ;;
  *)
    echo "usage: swap-app.sh lock|unlock|swap|update ..." >&2
    exit 2
    ;;
esac
