#!/bin/bash
# Installs the ETL's launchd jobs for this user. Safe to run again: only new or changed jobs are touched.
#
#   etl/launchd/install.sh              every job; also removes ones that are no longer in this folder
#   etl/launchd/install.sh JOB...       only these
#   etl/launchd/install.sh --uninstall  removes them all
#
# The plists here are templates. __REPO__ and __LOGS__ are filled in on the way to ~/Library/LaunchAgents.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd -P)
repo=$(cd "$here/../.." && pwd -P)
agents=${HOME:?}/Library/LaunchAgents
logs=$HOME/Library/Logs/familycarecheck
prefix=com.familycarecheck
domain=gui/$(id -u)

fail() {
  echo "$1" >&2
  exit 1
}

loaded() {
  launchctl print "$domain/$1" >/dev/null 2>&1
}

# Waits until the job is really gone: launchd refuses to load a label that is still stopping.
unload() {
  loaded "$1" || return 0
  launchctl bootout "$domain/$1" || true
  for _ in {1..30}; do
    loaded "$1" || return 0
    sleep 1
  done
  fail "$1 didn't stop. Run this again."
}

remove() {
  local label=$1
  unload "$label"
  rm -f "${agents:?}/${label:?}.plist"
  echo "Removed $label"
}

if [[ ${1:-} == --uninstall ]]; then
  for file in "$agents/$prefix".*.plist; do
    [[ ! -e $file ]] || remove "$(basename "$file" .plist)"
  done
  exit 0
fi

# A worktree gets deleted, and the jobs and their database would go with it.
[[ ! -f $repo/.git ]] || fail "This is a git worktree. Run install.sh from the live clone (docs/runbooks/etl.md)."
# These go into XML and through sed.
[[ $repo$logs =~ ^[A-Za-z0-9/._\ -]+$ ]] || fail "The path has a character launchd files can't take: $repo"

if (($#)); then
  templates=()
  for job in "$@"; do
    [[ -f $here/$prefix.$job.plist ]] || fail "No such scheduled job: $job"
    templates+=("$here/$prefix.$job.plist")
  done
else
  templates=("$here/$prefix".*.plist)
fi

known=$(cd "$repo/etl" && .venv/bin/python -m fcc_etl list) || fail "The ETL doesn't start. Run: cd $repo/etl && uv sync"
for template in "${templates[@]}"; do
  label=$(basename "$template" .plist)
  grep -qx "${label#"$prefix".}" <<<"$known" || fail "The ETL has no job ${label#"$prefix".}"
done

mkdir -p "$agents" "$logs"
for template in "${templates[@]}"; do
  label=$(basename "$template" .plist)
  new=$(sed -e "s|__REPO__|$repo|g" -e "s|__LOGS__|$logs|g" "$template")
  plutil -lint -s - <<<"$new"
  if cmp -s - "$agents/$label.plist" <<<"$new" && loaded "$label"; then
    continue
  fi
  unload "$label"
  cat >"$agents/$label.plist" <<<"$new"
  launchctl bootstrap "$domain" "$agents/$label.plist"
  echo "Installed $label"
done

if ! (($#)); then
  for file in "$agents/$prefix".*.plist; do
    [[ -f $here/$(basename "$file") ]] || remove "$(basename "$file" .plist)"
  done
fi
echo "Done. Logs: $logs"
